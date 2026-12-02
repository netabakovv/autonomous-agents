import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { daemonRpc } from './daemon-rpc.mjs';

test('RPC rejects a non-HTTPS origin', () => {
  assert.throws(()=>daemonRpc(1000,{PASEO_DAEMON_SOCKET:'/tmp/paseo.sock',PASEO_DAEMON_ORIGIN:'http://localhost'}));
});

test('Unix transport negotiates hello and correlates the response', {skip:process.platform==='win32'}, async () => {
  const dir=await mkdtemp(join(tmpdir(),'paseo-rpc-'));
  const socket=join(dir,'daemon.sock');
  const httpServer=http.createServer();
  const server=new WebSocketServer({server:httpServer});
  server.on('connection',(peer,request)=>{
    assert.equal(request.headers.origin,'https://example.invalid');
    peer.on('message',raw=>{
      const frame=JSON.parse(raw);
      if(frame.type==='hello'){
        assert.equal(frame.protocolVersion,1);
        peer.send(JSON.stringify({type:'session',message:{type:'status',payload:{status:'server_info'}}}));
      }else{
        assert.equal(frame.message.type,'fetch_agent_request');
        peer.send(JSON.stringify({type:'session',message:{type:'fetch_agent_response',
          payload:{requestId:frame.message.requestId,agent:{id:frame.message.agentId}}}}));
      }
    });
  });
  try {
    httpServer.listen(socket); await once(httpServer,'listening');
    const rpc=daemonRpc(2000,{PASEO_DAEMON_SOCKET:socket,PASEO_DAEMON_ORIGIN:'https://example.invalid'});
    assert.equal((await rpc({type:'fetch_agent_request',agentId:'test'},'fetch_agent_response')).agent.id,'test');
  } finally {
    for(const peer of server.clients) peer.terminate();
    await new Promise(resolve=>server.close(resolve));
    await new Promise(resolve=>httpServer.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});
