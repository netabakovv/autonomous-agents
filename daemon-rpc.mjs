import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { isAbsolute } from 'node:path';
import WebSocket from 'ws';

export function daemonRpc(timeout, env = process.env) {
  const socket = env.PASEO_DAEMON_SOCKET;
  const origin = new URL(env.PASEO_DAEMON_ORIGIN);
  if (!socket || !isAbsolute(socket) || origin.protocol !== 'https:' || origin.href !== origin.origin + '/') {
    throw new Error('Set an absolute PASEO_DAEMON_SOCKET and an HTTPS PASEO_DAEMON_ORIGIN');
  }
  return (query, expected) => new Promise((resolve, reject) => {
    const requestId = randomUUID();
    const ws = new WebSocket('ws://' + origin.host + '/ws', {
      origin: origin.origin, createConnection: () => net.connect({path:socket}),
      handshakeTimeout:timeout, maxPayload:2*1024*1024
    });
    let requested = false;
    const finish = (error, payload) => {
      clearTimeout(timer);
      if (error) reject(error); else resolve(payload);
      ws.terminate();
    };
    const timer = setTimeout(() => finish(new Error('Paseo RPC timeout')), timeout);
    ws.once('open', () => ws.send(JSON.stringify({type:'hello',clientType:'cli',
      clientId:'cid_'+requestId.replaceAll('-',''),protocolVersion:1,capabilities:{all_providers:true}})));
    ws.on('message', raw => {
      try {
        const frame = JSON.parse(raw);
        const message = frame.type === 'session' && frame.message;
        if (!requested && message?.type === 'status' && message.payload?.status === 'server_info') {
          requested = true;
          ws.send(JSON.stringify({type:'session',message:{...query,requestId}}));
        }
        if (message?.payload?.requestId !== requestId) return;
        if (message.type === expected) finish(null,message.payload);
        else if (message.type === 'rpc_error') finish(new Error('Paseo RPC denied'));
      } catch { finish(new Error('Invalid Paseo response')); }
    });
    ws.once('error', () => finish(new Error('Cannot connect to Paseo socket')));
    ws.once('close', () => {clearTimeout(timer); reject(new Error('Paseo disconnected'));});
  });
}
