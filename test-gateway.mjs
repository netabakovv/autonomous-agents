import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { gateway } from './gateway.mjs';

test('private API: auth, allowlist, exact model, cursor, wait and send',async()=>{
  const id='00000000-0000-4000-8000-000000000001';
  const key='00000000-0000-4000-8000-000000000002';
  const token='example-only'.repeat(4);
  let model='gemini-4-neon'; const sends=[];
  const rpc=async q=>{
    assert.equal(q.agentId,id);
    if(q.type==='fetch_agent_request')return {agent:{id,provider:'antigravity',model,status:'idle'}};
    if(q.type==='send_agent_message_request'){sends.push(q.messageId);return {accepted:true,agentId:id};}
    if(q.type==='wait_for_finish_request')return {status:'idle',lastMessage:'hello'};
    if(q.type==='fetch_agent_timeline_request')return {agentId:id,hasOlder:!q.cursor,startCursor:{epoch:'one',seq:2},
      entries:[{seqEnd:4,item:{type:'assistant_message',text:'hello'}}]};
    assert.fail('unexpected RPC');
  };
  const server=gateway(rpc,{token,chats:new Set([id])});
  try {
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const base='http://127.0.0.1:'+server.address().port+'/api/chat/chats/';
    const headers={Authorization:'Bearer '+token,'Content-Type':'application/json','Idempotency-Key':key};
    const send=()=>fetch(base+id+'/messages',{method:'POST',headers,body:JSON.stringify({message:'hello'})});
    assert.equal((await fetch(base+id)).status,403);
    assert.equal((await fetch(base+key,{headers})).status,404);
    assert.equal((await send()).status,403);
    model='gemini-pro-orchestrator-neon';
    assert.equal((await (await fetch(base+id,{headers})).json()).chat.model,model);
    const page=await (await fetch(base+id+'/messages',{headers})).json();
    assert.equal(page.messages[0].sequence,4);
    assert.equal((await (await fetch(base+id+'/messages?cursor='+page.nextCursor,{headers})).json()).nextCursor,null);
    assert.equal((await (await fetch(base+id+'/wait?timeout=1',{headers})).json()).reply,'hello');
    assert.equal((await send()).status,202);assert.equal((await send()).status,202);
    assert.equal(sends.length,2);assert.equal(sends[0],sends[1]);
  } finally {await new Promise(resolve=>server.close(resolve));}
});
