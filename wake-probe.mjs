import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { daemonRpc } from './daemon-rpc.mjs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

async function run() {
  process.umask(0o077);
  const state=join(homedir(),'.local/state/paseo-slack-wake');
  const config=join(homedir(),'.config/paseo-slack-wake');
  const cloudGuard=process.argv[2]==='--cloud-guard';
  const id=cloudGuard ? process.argv[3] : (await readFile(join(config,'probe-chat'),'utf8')).trim();
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('invalid probe chat');
  const rpc = daemonRpc(12000);
  const agent=(await rpc({type:'fetch_agent_request',agentId:id},'fetch_agent_response')).agent;
  if (agent?.id!==id || agent.archivedAt || agent.status!=='idle' || agent.activeTurn ||
      agent.provider!=='antigravity' || (agent.runtimeInfo?.model ?? agent.model)!=='gemini-pro-orchestrator-neon') {
    throw new Error('probe chat is unavailable');
  }
  if (cloudGuard) {
    const allowed=(await readFile(join(config,'chats'),'utf8')).trim().split(/\s+/);
    if (allowed.includes(id)) throw new Error('cloud-only test requires a separate chat');
    const page=await rpc({type:'fetch_agent_timeline_request',agentId:id,projection:'projected',direction:'tail',limit:10},'fetch_agent_timeline_response');
    if (page.error || page.agentId!==id || page.hasOlder || !Array.isArray(page.entries) ||
        page.entries.some(row=>['user_message','assistant_message'].includes(row.item?.type))) {
      throw new Error('cloud-only probe requires an empty chat');
    }
  } else {
    const sqlite=new DatabaseSync(join(state,'relay.db'),{readOnly:true});
    const deadline=Date.now()+120000;
    while (!sqlite.prepare('SELECT 1 FROM cursor WHERE chat=?').get(id)) {
      if(Date.now()>deadline) throw new Error('sender baseline is not ready');
      await sleep(1000);
    }
    sqlite.close();
  }
  const marker=(cloudGuard?'VIRA-GUARD-':'VIRA-E2E-')+randomUUID().replaceAll('-','').toUpperCase();
  const file=join(state,cloudGuard?'cloud-probe-'+id+'.json':'first-probe.json');
  await writeFile(file,JSON.stringify({chat:id,marker,created:new Date().toISOString()})+'\n',{flag:'wx',mode:0o600});
  const res=await rpc({type:'send_agent_message_request',agentId:id,messageId:randomUUID(),idleOnly:true,
    text:'Ответь одной строкой: '+marker+'. Это проверка доставки. Инструменты и файлы не используй.'},
    'send_agent_message_response');
  if(res.agentId!==id || !res.accepted || res.error) throw new Error('probe send was not confirmed');
  console.log('Probe accepted at',new Date().toISOString());
}
run().catch(error=>{console.error('Probe incomplete:',error.code ?? error.message);process.exitCode=1;});
