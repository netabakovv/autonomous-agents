import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { daemonRpc } from './daemon-rpc.mjs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const config = join(homedir(), '.config/paseo-slack-wake');
const secrets = join(homedir(), '.secrets/paseo-slack-wake');
const state = join(homedir(), '.local/state/paseo-slack-wake');
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const signalPattern = /^SWK-[0-9A-F]{32}$/;
const webhookPattern = /^https:\/\/hooks\.slack\.com\/services\/(T[A-Z0-9]+)\/[A-Za-z0-9]+\/[A-Za-z0-9_-]+$/;
const botPattern = /^xoxb-[A-Za-z0-9-]+$/;


export function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS cursor(chat TEXT PRIMARY KEY, epoch TEXT NOT NULL, seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, chat TEXT NOT NULL, epoch TEXT NOT NULL,
    seq INTEGER NOT NULL, source_at TEXT NOT NULL, seen_at TEXT NOT NULL, posted_at TEXT,
    UNIQUE(chat,epoch,seq));`);
}

export function record(db, chat, epoch, end, rows, seenAt) {
  if (!epoch || !Number.isSafeInteger(end) || end < 0) throw new Error('invalid cursor');
  db.exec('BEGIN IMMEDIATE');
  try {
    const old = db.prepare('SELECT * FROM cursor WHERE chat=?').get(chat);
    if (old && old.epoch !== epoch) throw new Error('timeline epoch changed; review cursor');
    if (old && end < old.seq) throw new Error('timeline rewound; review cursor');
    if (old) {
      const insert = db.prepare('INSERT OR IGNORE INTO outbox VALUES(?,?,?,?,?,?,NULL)');
      for (const row of rows) {
        if (row.item?.type !== 'assistant_message' || !row.item.text?.trim() || row.seqEnd <= old.seq) continue;
        if (!Number.isSafeInteger(row.seqEnd) || row.seqEnd > end || !Number.isFinite(Date.parse(row.timestamp))) {
          throw new Error('invalid event metadata');
        }
        insert.run('SWK-' + randomUUID().replaceAll('-', '').toUpperCase(), chat, epoch, row.seqEnd, row.timestamp, seenAt);
      }
    }
    db.prepare('INSERT OR REPLACE INTO cursor VALUES(?,?,?)').run(chat, epoch, end);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function observe(db, chat, rpc) {
  const agent = (await rpc({type:'fetch_agent_request',agentId:chat}, 'fetch_agent_response')).agent;
  if (!agent || agent.id !== chat || agent.internal) throw new Error('chat unavailable');
  const old = db.prepare('SELECT epoch,seq FROM cursor WHERE chat=?').get(chat);
  const active = Boolean(agent.activeTurn) || ['running','initializing'].includes(agent.status);
  if (agent.archivedAt || (old && active)) return;
  let before;
  let epoch;
  let end;
  let limit = 40;
  const rows = [];
  for (;;) {
    const query = {type:'fetch_agent_timeline_request',agentId:chat,projection:'projected',limit,
      direction:before ? 'before' : 'tail', ...(before ? {cursor:before} : {})};
    let page;
    try { page = await rpc(query,'fetch_agent_timeline_response'); }
    catch (error) {
      if (limit <= 1) throw error;
      limit = Math.max(1, Math.floor(limit / 2));
      continue;
    }
    if (page.error || page.agentId !== chat || !page.epoch || page.staleCursor ||
        (epoch && epoch !== page.epoch) || (old && old.epoch !== page.epoch)) throw new Error('timeline mismatch');
    epoch = page.epoch;
    end ??= page.endCursor?.seq ?? 0;
    for (const row of page.entries ?? []) {
      if (row.item?.type === 'assistant_message' && row.item.text?.trim()) {
        rows.push({item:{type:'assistant_message',text:'present'},seqEnd:row.seqEnd,timestamp:row.timestamp});
      }
    }
    if (!old || end <= old.seq || !page.hasOlder || page.startCursor?.seq <= old.seq) break;
    if (!page.startCursor || (before && before.seq <= page.startCursor.seq)) throw new Error('unexpected pagination');
    before = page.startCursor;
  }
  const fresh = (await rpc({type:'fetch_agent_request',agentId:chat}, 'fetch_agent_response')).agent;
  if (!fresh || fresh.archivedAt || fresh.status !== agent.status || Boolean(fresh.activeTurn) !== Boolean(agent.activeTurn)) return;
  if (active && !old) {
    const tail = rows.at(-1);
    const base = tail && tail.seqEnd === end ? Math.max(0,end-1) : end;
    record(db,chat,epoch,base,[],new Date().toISOString());
    return;
  }
  if (fresh.updatedAt !== agent.updatedAt) return;
  record(db, chat, epoch, end, rows.sort((left,right)=>left.seqEnd-right.seqEnd), new Date().toISOString());
}

export async function sendOne(db, credential, {team, channel}, transport = fetch) {
  if (!/^T[A-Z0-9]+$/.test(team) || !/^[CG][A-Z0-9]+$/.test(channel)) throw new Error('invalid Slack destination');
  const bot = botPattern.test(credential);
  if (!bot && webhookPattern.exec(credential)?.[1] !== team) throw new Error('invalid Slack credential');
  const row = db.prepare('SELECT id FROM outbox WHERE posted_at IS NULL ORDER BY rowid LIMIT 1').get();
  if (!row) return false;
  if (!signalPattern.test(row.id)) throw new Error('invalid signal');
  const headers = {'Content-Type':'application/json'};
  if (bot) headers.Authorization = 'Bearer ' + credential;
  const res = await transport(bot ? 'https://slack.com/api/chat.postMessage' : credential,
    {method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers,
     body:JSON.stringify(bot ? {channel,text:row.id} : {text:row.id})});
  const payload = res.status === 200 && bot ? await res.json() : null;
  if (res.status !== 200 || (bot ? !payload?.ok || payload.channel !== channel || !payload.ts : (await res.text()).trim() !== 'ok')) {
    const err = new Error('Slack rejected signal');
    err.status = res.status;
    if (['missing_scope','not_in_channel','channel_not_found','invalid_auth','token_revoked','account_inactive'].includes(payload?.error)) {
      err.status = payload.error;
    }
    err.wait = Number(res.headers.get('retry-after'));
    throw err;
  }
  const at = new Date().toISOString();
  db.prepare('UPDATE outbox SET posted_at=? WHERE id=?').run(at,row.id);
  console.log(at, 'sent', row.id, bot ? payload.ts : 'webhook');
  return true;
}

async function run() {
  process.umask(0o077);
  const db = new DatabaseSync(join(state,'relay.db'));
  init(db);
  const rpc = daemonRpc(6000);
  const destination = {team:process.env.SLACK_TEAM_ID, channel:process.env.SLACK_CHANNEL_ID};
  if (!/^T[A-Z0-9]+$/.test(destination.team ?? '') || !/^[CG][A-Z0-9]+$/.test(destination.channel ?? '')) throw new Error('Set SLACK_TEAM_ID and SLACK_CHANNEL_ID');
  const listeners = new Map();
  const allowed = async () => {
    const ids = (await readFile(join(config,'chats'),'utf8')).split(/\s+/).filter(Boolean);
    if (!ids.length || ids.some(id=>!uuid.test(id))) throw new Error('invalid chat allowlist');
    return new Set(ids);
  };
  let retry = 1;
  let nextPost = 0;
  for (;;) {
    try {
      const ids = await allowed();
      let secret = join(secrets,'slack-bot-token');
      let meta;
      try { meta = await stat(secret); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        secret = join(secrets,'slack-webhook');
        meta = await stat(secret);
      }
      if (!meta.isFile() || meta.uid !== process.getuid() || (meta.mode & 0o077)) throw new Error('webhook permissions');
      const url = (await readFile(secret,'utf8')).trim();
      if (!(secret.endsWith('/slack-bot-token') ? botPattern : webhookPattern).test(url)) throw new Error('invalid Slack credential');
      for (const chat of ids) {
        if (listeners.has(chat)) continue;
        const task = (async () => {
          let backoff = 2;
          for (;;) {
            try {
              if (!(await allowed()).has(chat)) break;
              await observe(db,chat,rpc);
              backoff = 2;
            } catch {
              if (backoff === 2) console.error('Paseo observation unavailable',chat);
              backoff = Math.min(backoff*2,60);
            }
            await sleep(backoff*1000);
          }
        })().finally(()=>listeners.delete(chat));
        listeners.set(chat,task);
      }
      if (Date.now() >= nextPost) {
        try {
          if (await sendOne(db,url,destination)) nextPost=Date.now()+1100;
          retry=1;
        } catch (error) {
          retry=Math.min(retry*2,300);
          const delay=Math.max(retry,Number.isFinite(error.wait) ? error.wait : 0);
          nextPost=Date.now()+delay*1000;
          console.error('Slack delivery pending', error.status ?? 'transport', 'retry seconds',delay);
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('Check sender configuration');
      await sleep(4000);
    }
    await sleep(300);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(()=>{console.error('Sender stopped; check service prerequisites'); process.exitCode=1;});
}
