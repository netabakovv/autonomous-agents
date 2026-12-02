import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { daemonRpc } from './daemon-rpc.mjs';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const digest = value => createHash('sha256').update(value).digest();
const fail = (status,code) => Object.assign(new Error(code),{status,code});

export function gateway(rpc, {token, chats}) {
  if (!token || token.length<32 || !chats.size || [...chats].some(id=>!uuid.test(id))) {
    throw new Error('Configure a strong PASEO_CHAT_TOKEN and an explicit nonempty allowlist');
  }
  const expected=digest('Bearer '+token);
  return http.createServer(async(req,res)=>{
    const finish=(status,value)=>{
      res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
      res.end(JSON.stringify(value));
    };
    try {
      if (req.headers.origin || !timingSafeEqual(digest(req.headers.authorization??''),expected)) throw fail(403,'denied');
      const url=new URL(req.url,'http://localhost');
      const match=/^\/api\/chat\/chats\/([\da-f-]{36})(?:\/(messages|wait))?$/.exec(url.pathname);
      if (!match || !chats.has(match[1])) throw fail(404,'not_found');
      const [,id,operation]=match;
      const data=await rpc({type:'fetch_agent_request',agentId:id},'fetch_agent_response');
      const agent=data.agent;
      if(data.error || agent?.id!==id || agent.internal) throw fail(404,'not_found');
      const model=agent.runtimeInfo?.model ?? agent.model;
      const status=agent.archivedAt?'closed':agent.status;
      if(req.method==='GET' && !operation) {
        return finish(200,{chat:{id,status,provider:agent.provider,model,workspaceId:agent.workspaceId,
          archivedAt:agent.archivedAt??null,active:Boolean(agent.activeTurn)||status==='running'}});
      }
      if(req.method==='GET' && operation==='messages'){
        const limit=Number(url.searchParams.get('limit')??30);
        if(!Number.isInteger(limit)||limit<1||limit>50) throw fail(400,'bad_limit');
        let cursor;
        if(url.searchParams.has('cursor')){
          const raw=url.searchParams.get('cursor');
          if(!/^[a-zA-Z0-9_-]{1,512}$/.test(raw)) throw fail(400,'bad_cursor');
          try{cursor=JSON.parse(Buffer.from(raw,'base64url').toString());}catch{throw fail(400,'bad_cursor');}
          if(typeof cursor?.epoch!=='string'||!cursor.epoch||!Number.isSafeInteger(cursor.seq)||cursor.seq<0)throw fail(400,'bad_cursor');
        }
        const page=await rpc({type:'fetch_agent_timeline_request',agentId:id,projection:'projected',
          direction:cursor?'before':'tail',limit,...(cursor?{cursor}:{})},'fetch_agent_timeline_response');
        if(page.error||page.agentId!==id||page.staleCursor)throw fail(409,'timeline_changed');
        const messages=page.entries.flatMap(({item,seqEnd,turnId})=>{
          const role={assistant_message:'assistant',user_message:'user'}[item?.type];
          return role&&typeof item.text==='string'?[{role,text:item.text,sequence:seqEnd,turnId:turnId??null}]:[];
        });
        return finish(200,{messages,nextCursor:page.hasOlder&&page.startCursor?Buffer.from(JSON.stringify(page.startCursor)).toString('base64url'):null});
      }
      if(req.method==='GET' && operation==='wait'){
        const seconds=Number(url.searchParams.get('timeout')??20);
        if(!Number.isInteger(seconds)||seconds<1||seconds>45)throw fail(400,'bad_timeout');
        const wait=await rpc({type:'wait_for_finish_request',agentId:id,timeoutMs:seconds*1000},'wait_for_finish_response');
        return finish(200,{status:wait.status,reply:wait.lastMessage??null,error:wait.error?'upstream':null});
      }
      if(req.method==='POST' && operation==='messages'){
        if(agent.provider!=='antigravity'||model!=='gemini-pro-orchestrator-neon')throw fail(403,'wrong_model');
        if(agent.archivedAt||status==='closed')throw fail(409,'archived');
        if(agent.activeTurn||['running','initializing'].includes(status)||agent.pendingPermissions?.length)throw fail(409,'busy');
        const key=req.headers['idempotency-key'];
        if(!uuid.test(key??'') || !/^application\/json(?:;|$)/i.test(req.headers['content-type']??''))throw fail(400,'bad_request');
        const chunks=[];let length=0;
        for await(const chunk of req){length+=chunk.length;if(length>65536)throw fail(413,'too_large');chunks.push(chunk);}
        let body;try{body=JSON.parse(Buffer.concat(chunks).toString());}catch{throw fail(400,'bad_json');}
        if(typeof body?.message!=='string'||!body.message.trim()||body.message.length>16000)throw fail(400,'bad_message');
        const messageId='paseo-dot:'+digest(JSON.stringify([id,key])).toString('hex');
        const sent=await rpc({type:'send_agent_message_request',agentId:id,text:body.message,messageId,idleOnly:true},'send_agent_message_response');
        if(sent.error||!sent.accepted||sent.agentId!==id)throw fail(409,sent.error==='agent_busy'?'busy':'rejected');
        return finish(202,{status:'accepted',chatId:id,messageId});
      }
      throw fail(405,'method_not_allowed');
    } catch(error) {
      finish(error.status??502,{error:{code:error.status?error.code:'upstream'}});
    }
  });
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const server=gateway(daemonRpc(55000),{token:process.env.PASEO_CHAT_TOKEN,
    chats:new Set((process.env.PASEO_ALLOWED_CHATS??'').split(',').map(s=>s.trim()).filter(Boolean))});
  server.requestTimeout=65000;
  server.listen(Number(process.env.PASEO_GATEWAY_PORT??8170),'127.0.0.1');
}
