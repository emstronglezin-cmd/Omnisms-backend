'use strict';
const assert=require('assert'),outbox=require('../services/orgCampaignOutbox'),credits=require('../services/orgCreditsLedger'),{createCampaignWorker,NAME}=require('../workers/campaignWorker');
const docs=new Map();let lock=Promise.resolve();
function snapshot(path){return{exists:docs.has(path),id:path.split('/').at(-1),data:()=>structuredClone(docs.get(path))};}
function ref(path){return{path,id:path.split('/').at(-1),collection:n=>collection(path+'/'+n),get:async()=>snapshot(path)};}
function collection(path,filters=[],max=100){
 return{doc:id=>ref(path+'/'+id),where:(field,op,value)=>collection(path,[...filters,[field,op,value]],max),orderBy:()=>collection(path,filters,max),limit:n=>collection(path,filters,n),get:async()=>({docs:[...docs.entries()].filter(([p,v])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&filters.every(([k,op,x])=>op==='=='?v[k]===x:op==='<='?v[k]<=x:false)).slice(0,max).map(([p])=>snapshot(p))})};
}
function apply(path,patch,merge){const d=merge?structuredClone(docs.get(path)||{}):{};for(const [key,v] of Object.entries(patch)){const bits=key.split('.');let target=d;for(const p of bits.slice(0,-1))target=target[p]??={};const k=bits.at(-1);target[k]=v?.constructor?.name==='NumericIncrementTransform'?(target[k]||0)+v.operand:structuredClone(v);}docs.set(path,d);}
const db={collection,runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>snapshot(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o])};const result=await fn(tx);for(const [op,path,v,o] of ops){if(op==='create'&&docs.has(path))throw Error('exists');if(op==='update'&&!docs.has(path))throw Error('missing');apply(path,v,op==='update'||o?.merge);}return result;});lock=task.catch(()=>{});return task;}};
let handler,sends=0;const queue={registerInlineHandler:(name,fn)=>{assert.equal(name,NAME);handler=fn;},createWorker:(name,fn)=>{assert.equal(name,NAME);handler=fn;return null;},addJob:async(name,data)=>{assert.equal(name,NAME);return {inline:true,result:await handler({data})};}};
(async()=>{
 process.env.SMS_GATEWAY_MAX_PER_MINUTE='1';let clockNow=100000;
 const ids={orgId:'o',campaignId:'c',contactId:'r'},root='organizations/o/campaigns/c';
 docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:2,reserved:0});
 docs.set(root,{status:'sending',channelPolicy:'sms_only',counts:{queued:1,sentSms:0,failed:0,optedOut:0}});
 docs.set('organizations/o/contacts/r',{phoneE164:'+22670000000',optedOut:false});
 docs.set(root+'/recipients/r',{status:'queued',preparedMessage:'Bonjour',preparedSegments:1,preparedPhoneHash:require('../services/orgCampaignDispatch').digestPhone('+22670000000')});
 await credits.reserve(db,{orgId:'o',campaignId:'c',credits:1});
 const worker=createCampaignWorker({db,queue,provider:{send:async()=>{sends++;return{providerMessageId:'gateway-'+sends};}},clock:()=>clockNow,instanceId:'worker'});worker.start();
 const first=await worker.schedule(ids);assert.equal(first.inline,true);assert.equal(sends,1);
 assert.equal(docs.get(root+'/recipients/r').status,'sent');assert.equal(docs.get(root).status,'done');assert.equal(docs.get(root).counts.sentSms,1);assert.equal(docs.get('credit_balances/org:o').reserved,0);
 await worker.schedule(ids);assert.equal(sends,1);assert.equal(docs.get(root).counts.sentSms,1);
 assert.equal([...docs.values()].filter(d=>d.type==='CAPTURE').length,1);
 assert.equal(docs.get('org_campaign_outbox/'+outbox.idFor('o','c','r')).status,'done');
 // A second organization job is deferred globally before its provider call.
 const next={orgId:'o',campaignId:'c2',contactId:'r2'},root2='organizations/o/campaigns/c2';
 docs.set(root2,{status:'sending',channelPolicy:'sms_only',counts:{queued:1,sentSms:0,failed:0,optedOut:0}});
 docs.set('organizations/o/contacts/r2',{phoneE164:'+22670000001',optedOut:false});
 docs.set(root2+'/recipients/r2',{status:'queued',preparedMessage:'Bonjour',preparedSegments:1,preparedPhoneHash:require('../services/orgCampaignDispatch').digestPhone('+22670000001')});
 await credits.reserve(db,{orgId:'o',campaignId:'c2',credits:1});await worker.schedule(next);
 assert.equal(sends,1);assert.equal(docs.get('org_campaign_outbox/'+outbox.idFor('o','c2','r2')).status,'pending');
 clockNow+=60000;await worker.recoverDue();assert.equal(sends,2);assert.equal(docs.get(root2).status,'done');

 // The snapshot binds the intended number: changes must skip and refund,
 // not send the personalized message to the newly assigned number.
 const changed={orgId:'o',campaignId:'changed',contactId:'recipient'},root3='organizations/o/campaigns/changed';
 docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:1,reserved:0});
 docs.set(root3,{status:'sending',channelPolicy:'sms_only',counts:{queued:1,sentSms:0,failed:0,optedOut:0,invalid:0}});
 docs.set('organizations/o/contacts/recipient',{phoneE164:'+22670000004',optedOut:false});
 docs.set(root3+'/recipients/recipient',{status:'queued',preparedMessage:'Bonjour',preparedSegments:1,preparedPhoneHash:require('../services/orgCampaignDispatch').digestPhone('+22670000003')});
 await credits.reserve(db,{orgId:'o',campaignId:'changed',credits:1});
 clockNow+=60000;await worker.schedule(changed);
 assert.equal(sends,2);assert.equal(docs.get(root3+'/recipients/recipient').status,'skipped_invalid');
 assert.equal(docs.get(root3).counts.invalid,1);assert.equal(docs.get('credit_balances/org:o').balance,1);assert.equal(docs.get('credit_balances/org:o').reserved,0);

 // A crash with an expired lease is marked uncertain, never resent.
 const abandoned={orgId:'o',campaignId:'other',contactId:'lost'};
 await outbox.enqueue(db,abandoned,{availableAt:1000});await outbox.acquire(db,abandoned,{workerId:'old',now:1000,leaseMs:1000});
 const recovered=await worker.recoverDue();assert.equal(recovered.discovered,1);assert.equal(docs.get('org_campaign_outbox/'+outbox.idFor('o','other','lost')).status,'uncertain');assert.equal(sends,2);
 worker.stopRecovery();delete process.env.SMS_GATEWAY_MAX_PER_MINUTE;

 console.log('Campaign worker adapter: PASS (inline executor, real outbox/ledger/dispatch, replay; simulated database/provider)');
})().catch(e=>{console.error(e);process.exitCode=1});
