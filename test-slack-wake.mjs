import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { init, observe, record, sendOne } from './slack-wake.mjs';

const chat = '00000000-0000-4000-8000-000000000001';
const stamp = '2026-12-02T00:00:00.000Z';
const makeRow = (seq, type='assistant_message') => ({
  seqEnd:seq, item:{type, text:'PRIVATE TEST CONTENT'}, timestamp:stamp
});
const destination = {team:'TEXAMPLE',channel:'CEXAMPLE'};
const fakeHook = 'https://hooks.slack.com/services/TEXAMPLE/TEST/EXAMPLE';

test('skips baseline and user text, delivers only opaque signals; retry reuses ID',async()=>{
  const db = new DatabaseSync(':memory:'); init(db);
  record(db,chat,'epoch',3,[makeRow(3)],stamp);
  assert.equal(await sendOne(db,fakeHook,destination,()=>assert.fail()),false);
  record(db,chat,'epoch',5,[makeRow(4,'user_message'),makeRow(5)],stamp);
  record(db,chat,'epoch',5,[makeRow(5)],stamp);
  assert.throws(()=>record(db,chat,'other',10,[makeRow(10)],stamp));
  const attempts=[];
  const transport=async(url,options)=>{
    assert.equal(options.redirect,'error');
    const body=JSON.parse(options.body); assert.deepEqual(Object.keys(body),['text']);
    assert.match(body.text,/^SWK-[0-9A-F]{32}$/);
    attempts.push(body.text);
    return attempts.length===1 ? new Response('',{status:429,headers:{'retry-after':'4'}}) : new Response('ok');
  };
  await assert.rejects(sendOne(db,fakeHook,destination,transport),error=>error.status===429 && error.wait===4);
  assert.equal(await sendOne(db,fakeHook,destination,transport),true);
  assert.equal(attempts[0],attempts[1]);
  assert.equal(await sendOne(db,fakeHook,destination,transport),false);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM outbox').all()).includes('PRIVATE'));
  db.close();
});

test('only advances on stable quiescent turns and recovers older pages',async()=>{
  const db=new DatabaseSync(':memory:'); init(db);
  record(db,chat,'epoch',3,[],stamp);
  let active=true;
  const rpc=async query=>{
    if(query.type==='fetch_agent_request') return {agent:{id:chat,status:active?'running':'idle',updatedAt:stamp}};
    return {agentId:chat, epoch:'epoch', entries:query.cursor?[makeRow(4)]:[makeRow(8)],
      startCursor:{epoch:'epoch',seq:query.cursor?4:8},endCursor:{epoch:'epoch',seq:query.cursor?4:8},hasOlder:!query.cursor};
  };
  await observe(db,chat,rpc);
  assert.equal(db.prepare('SELECT seq FROM cursor').get().seq,3);
  active=false;
  await observe(db,chat,rpc);
  assert.deepEqual(db.prepare('SELECT seq FROM outbox ORDER BY seq').all().map(row=>row.seq),[4,8]);
  db.close();
});

test('bot posts only the signal to all-bots and distinguishes HTTP 200 errors from delivery',async()=>{
  const db=new DatabaseSync(':memory:'); init(db);
  record(db,chat,'epoch',0,[],stamp);
  record(db,chat,'epoch',2,[makeRow(2)],stamp);
  const token='xoxb-test-placeholder';
  const denied = async (url, options) => {
    assert.equal(url,'https://slack.com/api/chat.postMessage');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.Authorization,'Bearer '+token);
    const body=JSON.parse(options.body);
    assert.deepEqual(Object.keys(body),['channel','text']);
    assert.equal(body.channel,'CEXAMPLE');
    assert.match(body.text,/^SWK-[0-9A-F]{32}$/);
    return Response.json({ok:false,error:'not_in_channel'});
  };
  await assert.rejects(sendOne(db,token,destination,denied),error=>error.status==='not_in_channel');
  assert.equal(db.prepare('SELECT posted_at FROM outbox').get().posted_at,null);
  assert.equal(await sendOne(db,token,destination,async()=>Response.json({ok:true,channel:'CEXAMPLE',ts:'123.456'})),true);
  assert.ok(db.prepare('SELECT posted_at FROM outbox').get().posted_at);
  db.close();
});
