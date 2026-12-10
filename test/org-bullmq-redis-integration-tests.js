'use strict';
// Run only against an isolated, explicitly supplied local Redis instance.
const assert=require('assert');
if(!process.env.TEST_REDIS_URL || !/^redis:\/\/127\.0\.0\.1:\d+$/.test(process.env.TEST_REDIS_URL)) throw Error('TEST_REDIS_URL must point to an isolated local Redis');
process.env.NODE_ENV='test';process.env.REDIS_URL=process.env.TEST_REDIS_URL;
const credits=require('../services/orgCreditsLedger'),{createCampaignWorker}=require('../workers/campaignWorker'),queue=require('../services/queueService');
const docs=new Map();let lock=Promise.resolve();
function snapshot(path){return{exists:docs.has(path),id:path.split('/').at(-1),data:()=>structuredClone(docs.get(path))};}
function ref(path){return{path,id:path.split('/').at(-1),collection:n=>collection(path+'/'+n),get:async()=>snapshot(path)};}
function collection(path,filters=[],max=100){
 return{doc:id=>ref(path+'/'+id),where:(field,op,value)=>collection(path,[...filters,[field,op,value]],max),orderBy:()=>collection(path,filters,max),limit:n=>collection(path,filters,n),get:async()=>({docs:[...docs.entries()].filter(([p,v])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&filters.every(([k,op,x])=>op==='=='?v[k]===x:op==='<='?v[k]<=x:false)).slice(0,max).map(([p])=>snapshot(p))})};
}
function apply(path,patch,merge){const d=merge?structuredClone(docs.get(path)||{}):{};for(const [key,v] of Object.entries(patch)){const bits=key.split('.');let target=d;for(const p of bits.slice(0,-1))target=target[p]??={};const k=bits.at(-1);target[k]=v?.constructor?.name==='NumericIncrementTransform'?(target[k]||0)+v.operand:structuredClone(v);}docs.set(path,d);}
const db={collection,runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>snapshot(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o])};const result=await fn(tx);for(const [op,path,v,o] of ops){if(op==='create'&&docs.has(path))throw Error('exists');if(op==='update'&&!docs.has(path))throw Error('missing');apply(path,v,op==='update'||o?.merge);}return result;});lock=task.catch(()=>{});return task;}};

let sends=0;
function completed(w){return new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('BullMQ completion timeout')),10000);w.once('completed',(job,result)=>{clearTimeout(timer);resolve({job,result});});w.once('failed',(_job,err)=>{clearTimeout(timer);reject(err);});});}
(async()=>{
 const ids={orgId:'o',campaignId:'c',contactId:'r'},root='organizations/o/campaigns/c';
 docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:2,reserved:0});
 docs.set(root,{status:'sending',channelPolicy:'sms_only',counts:{queued:1,sentSms:0,failed:0,optedOut:0}});
 docs.set('organizations/o/contacts/r',{phoneE164:'+22670000000',optedOut:false});
 docs.set(root+'/recipients/r',{status:'queued',preparedMessage:'Bonjour',preparedSegments:1,preparedPhoneHash:require('../services/orgCampaignDispatch').digestPhone('+22670000000')});
 await credits.reserve(db,{orgId:'o',campaignId:'c',credits:1});
 const adapter=createCampaignWorker({db,provider:{send:async()=>{sends++;return{providerMessageId:'gateway-redis-test'};}},clock:()=>100000,instanceId:'redis-test-worker'});
 const worker=adapter.start();assert(worker);await worker.waitUntilReady();await new Promise(setImmediate);
 let completion=completed(worker);const first=await adapter.schedule(ids);assert.equal(first.queued,true);await completion;
 assert.equal(sends,1);assert.equal(docs.get(root+'/recipients/r').status,'sent');assert.equal(docs.get(root).status,'done');assert.equal(docs.get(root).counts.sentSms,1);
 completion=completed(worker);await adapter.schedule(ids);await completion;assert.equal(sends,1);assert.equal([...docs.values()].filter(d=>d.type==='CAPTURE').length,1);
 adapter.stopRecovery();await queue.shutdownQueues();console.log('Campaign worker: PASS (real BullMQ/Redis locally; simulated Firestore and SMS provider)');
})().catch(async e=>{console.error(e);process.exitCode=1;await queue.shutdownQueues();});
