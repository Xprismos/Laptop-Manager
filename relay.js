const WebSocket = require('ws');
const http = require('http');
const crypto = require('crypto');
// Preserve legacy deployment settings for this transitional release.
const secret = process.env.RELAY_SECRET || 'changeme_secret';
if (secret === 'changeme_secret') console.warn('WARNING: legacy relay secret in use; rotate with agents during secure rollout');
const agents = new Map(), pending = new Map();
const server = http.createServer((req,res)=>res.end('Relay running'));
const wss = new WebSocket.Server({server,maxPayload:16384});
const notify = (fn,...args)=>Promise.resolve().then(()=>fn?.(...args)).catch(e=>console.error('Relay callback failed',e.message));
function fail(id,error){const p=pending.get(id);if(!p)return;clearTimeout(p.timer);pending.delete(id);p.reject(error);}
function disconnect(ws){for(const [id,p] of pending)if(p.ws===ws)fail(id,new Error('Agent disconnected'));const a=agents.get(ws.agentId);if(a?.ws===ws){agents.delete(ws.agentId);notify(relay.onAgentDisconnect,ws.agentId);}}
function touch(ws){ws.lastSeen=Date.now();}
wss.on('connection',ws=>{
 touch(ws); const authTimer=setTimeout(()=>{if(!ws.agentId)ws.terminate()},10000);
 ws.on('pong',()=>touch(ws));
 ws.on('message',raw=>{let m;try{m=JSON.parse(raw)}catch{return} if(!m||typeof m!=='object')return;
 if(!ws.agentId){if(m.type!=='INTRODUCE'||m.secret!==secret||typeof m.rustdesk_id!=='string'||!/^[A-Za-z0-9_-]{1,48}$/.test(m.rustdesk_id)||typeof m.password!=='string'||m.password.length>256){ws.close(1008);return;}
 const old=agents.get(m.rustdesk_id);if(old){ws.close(1008,'Already connected');return;}
 clearTimeout(authTimer);ws.agentId=m.rustdesk_id;touch(ws);agents.set(ws.agentId,{ws,rustdesk_id:ws.agentId,password:m.password});notify(relay.onAgentConnect,ws.agentId,m.password);ws.send(JSON.stringify({type:'INTRODUCE_ACK',status:'ok'}));return;}
 touch(ws);if(m.type==='PING'){ws.send(JSON.stringify({type:'PONG'}));return;}
 if(m.type==='COMMAND_RESPONSE'){const p=pending.get(m.commandId);if(!p||p.ws!==ws)return;if(m.success!==true){fail(m.commandId,new Error('Agent command failed'));return;}clearTimeout(p.timer);pending.delete(m.commandId);p.resolve(m);}
 });ws.on('close',()=>{clearTimeout(authTimer);disconnect(ws)});ws.on('error',()=>{disconnect(ws);ws.terminate()});
});
setInterval(()=>{for(const ws of wss.clients){if(Date.now()-ws.lastSeen>60000){disconnect(ws);ws.terminate();}else if(ws.readyState===WebSocket.OPEN)ws.ping();}},15000).unref();
const relay={onAgentConnect:null,onAgentDisconnect:null,
 isConnected(id){const a=agents.get(String(id));return !!a&&a.ws.readyState===WebSocket.OPEN&&Date.now()-a.ws.lastSeen<=60000;},
 getConnectedAgents(){return [...agents.values()].filter(a=>relay.isConnected(a.rustdesk_id)).map(a=>({rustdesk_id:a.rustdesk_id,password:a.password,lastSeen:new Date(a.ws.lastSeen).toISOString()}));},
 sendCommand(id,command,payload={},timeoutMs=10000){return new Promise((resolve,reject)=>{const a=agents.get(String(id));if(!relay.isConnected(id))return reject(new Error('Agent not connected'));const commandId=crypto.randomUUID();const timer=setTimeout(()=>fail(commandId,new Error('Command timed out')),timeoutMs);pending.set(commandId,{resolve,reject,timer,ws:a.ws});try{a.ws.send(JSON.stringify({...payload,type:command,commandId}),e=>{if(e)fail(commandId,e)});}catch(e){fail(commandId,e)}});},
 handshake(id){return relay.sendCommand(id,'HANDSHAKE',{},8000)},
 async setPassword(id,password){const a=agents.get(String(id));const result=await relay.sendCommand(id,'SET_PASSWORD',{password},15000);if(agents.get(String(id))!==a)throw new Error('Agent connection changed');a.password=password;return result;}
};
server.listen(Number(process.env.RELAY_PORT||8081),process.env.RELAY_HOST||'0.0.0.0',()=>console.log('Relay listening on configured port'));
module.exports=relay;
