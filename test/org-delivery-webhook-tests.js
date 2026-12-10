'use strict';
const assert=require('assert'),crypto=require('crypto'),express=require('express'),http=require('http');
process.env.NODE_ENV='test';process.env.SMS_GATEWAY_WEBHOOK_SECRET='test-shared-secret-not-production';
const docs=new Map();let lock=Promise.resolve();
function snapshot(path){return{exists:docs.has(path),id:path.split('/').at(-1),data:()=>structuredClone(docs.get(path))};}
function ref(path){return{path,id:path.split('/').at(-1),collection:n=>collection(path+'/'+n),get:async()=>snapshot(path)};}
function collection(path,filters=[],max=100){
 return{doc:id=>ref(path+'/'+id),where:(field,op,value)=>collection(path,[...filters,[field,op,value]],max),orderBy:()=>collection(path,filters,max),limit:n=>collection(path,filters,n),get:async()=>({docs:[...docs.entries()].filter(([p,v])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&filters.every(([k,op,x])=>op==='=='?v[k]===x:op==='<='?v[k]<=x:false)).slice(0,max).map(([p])=>snapshot(p))})};
}
function apply(path,patch,merge){const d=merge?structuredClone(docs.get(path)||{}):{};for(const [key,v] of Object.entries(patch)){const bits=key.split('.');let target=d;for(const p of bits.slice(0,-1))target=target[p]??={};const k=bits.at(-1);target[k]=v?.constructor?.name==='NumericIncrementTransform'?(target[k]||0)+v.operand:structuredClone(v);}docs.set(path,d);}
const db={collection,runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>snapshot(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o])};const result=await fn(tx);for(const [op,path,v,o] of ops){if(op==='create'&&docs.has(path))throw Error('exists');if(op==='update'&&!docs.has(path))throw Error('missing');apply(path,v,op==='update'||o?.merge);}return result;});lock=task.catch(()=>{});return task;}};

const fid=require.resolve('../config/firebase');require.cache[fid]={id:fid,filename:fid,loaded:true,exports:db};
const app=express();app.use(express.json({verify:(req,_res,buf)=>{req.rawBody=buf.toString('utf8');}}));app.use('/api/webhooks',require('../routes/orgSmsDeliveryWebhook'));const server=http.createServer(app);
(async()=>{
 const root='organizations/o/campaigns/c',id='gateway-1',mapId=crypto.createHash('sha256').update(id).digest('hex');
 docs.set(root,{status:'done',counts:{sentSms:1,delivered:0,failed:0}});docs.set(root+'/recipients/r',{status:'sent',dispatchState:'finished',countedOutcome:'sent',providerMessageId:id});docs.set('org_sms_delivery_map/'+mapId,{orgId:'o',campaignId:'c',contactId:'r',providerMessageId:id});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const url=`http://127.0.0.1:${server.address().port}/api/webhooks/sms-gateway/delivery`;
 const payload=JSON.stringify({event:'sms:delivered',messagePayload:{id}});const signature=crypto.createHmac('sha256',process.env.SMS_GATEWAY_WEBHOOK_SECRET).update(payload).digest('hex');
 async function call(sig){return fetch(url,{method:'POST',headers:{'content-type':'application/json',...(sig?{'x-signature':sig}:{})},body:payload});}
 assert.equal((await call()).status,401);assert.equal((await call('bad')).status,401);assert.equal(docs.get(root+'/recipients/r').status,'sent');
 const calls=await Promise.all(Array.from({length:5},()=>call(signature)));assert(calls.every(x=>x.status===200));assert.equal(docs.get(root+'/recipients/r').status,'delivered');assert.equal(docs.get(root).counts.delivered,1);
 const reversed=JSON.stringify({event:'sms:failed',messagePayload:{id}}),reversedSig=crypto.createHmac('sha256',process.env.SMS_GATEWAY_WEBHOOK_SECRET).update(reversed).digest('hex');
 assert.equal((await fetch(url,{method:'POST',headers:{'content-type':'application/json','x-signature':reversedSig},body:reversed})).status,409);assert.equal(docs.get(root).counts.failed,0);
 delete process.env.SMS_GATEWAY_WEBHOOK_SECRET;assert.equal((await call(signature)).status,503);
 console.log('Organization DLR webhook: PASS (HMAC, mapping, atomic counts, replay, conflict; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
