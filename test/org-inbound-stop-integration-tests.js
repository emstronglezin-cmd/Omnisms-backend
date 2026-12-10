'use strict';
const assert=require('assert'),crypto=require('crypto'),express=require('express'),http=require('http');
process.env.NODE_ENV='test';process.env.ORG_STOP_ENABLED='true';process.env.SMS_GATEWAY_WEBHOOK_SECRET='fake-test-secret';
let stops=0;
function stub(path,exports){const id=require.resolve(path);require.cache[id]={id,filename:id,loaded:true,exports};}
stub('../config/firebase',{_stub:false});stub('../services/orgStopInbound',{handleStop:async()=>{stops++;return{handled:true};}});stub('../services/sms',{createProvider:()=>({send:async()=>({providerMessageId:'fake'})})});stub('../services/orgSmsThrottle',{reserveSlot:async()=>({allowed:true})});stub('../services/redis',null);
const app=express();app.use(express.json({verify:(req,_res,buf)=>{req.rawBody=buf.toString('utf8');}}));app.use('/api/webhooks',require('../routes/sms.gateway.inbound'));const server=http.createServer(app);
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const url=`http://127.0.0.1:${server.address().port}/api/webhooks/sms-gateway/inbound`;
 async function request(text,sign=true){const payload=JSON.stringify({event:'sms:received',messagePayload:{id:'fake-'+Math.random(),phoneNumber:'+22670000000',message:text}});const sig=crypto.createHmac('sha256',process.env.SMS_GATEWAY_WEBHOOK_SECRET).update(payload).digest('hex');return fetch(url,{method:'POST',headers:{'content-type':'application/json',...(sign?{'x-signature':sig}:{})},body:payload});}
 assert.equal((await request('STOP',false)).status,401);assert.equal(stops,0);
 assert.equal((await request('ARRÊT')).status,200);assert.equal(stops,1);
 assert.equal((await request('#username bonjour')).status,200);assert.equal(stops,1);
 assert.equal((await request('#22670000001 bonjour')).status,200);assert.equal(stops,1);
 delete process.env.SMS_GATEWAY_WEBHOOK_SECRET;assert.equal((await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,503);
 console.log('Organization inbound integration: PASS (strict auth, STOP, # routing preserved; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
