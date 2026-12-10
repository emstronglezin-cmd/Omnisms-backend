'use strict';
const assert=require('assert'),credits=require('../services/orgCreditsLedger'),{messageId}=require('../services/orgAppDelivery'),{createCampaignWorker}=require('../workers/campaignWorker');
const docs=new Map();let lock=Promise.resolve();
function snapshot(path){return{exists:docs.has(path),id:path.split('/').at(-1),data:()=>structuredClone(docs.get(path))};}
function ref(path){return{path,id:path.split('/').at(-1),collection:n=>collection(path+'/'+n),get:async()=>snapshot(path)};}
function collection(path,filters=[],max=100){
 return{doc:id=>ref(path+'/'+id),where:(field,op,value)=>collection(path,[...filters,[field,op,value]],max),orderBy:()=>collection(path,filters,max),limit:n=>collection(path,filters,n),get:async()=>({docs:[...docs.entries()].filter(([p,v])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&filters.every(([k,op,x])=>op==='=='?v[k]===x:op==='<='?v[k]<=x:false)).slice(0,max).map(([p])=>snapshot(p))})};
}
function apply(path,patch,merge){const d=merge?structuredClone(docs.get(path)||{}):{};for(const [key,v] of Object.entries(patch)){const bits=key.split('.');let target=d;for(const p of bits.slice(0,-1))target=target[p]??={};const k=bits.at(-1);target[k]=v?.constructor?.name==='NumericIncrementTransform'?(target[k]||0)+v.operand:structuredClone(v);}docs.set(path,d);}
const db={collection,runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>snapshot(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o])};const result=await fn(tx);for(const [op,path,v,o] of ops){if(op==='create'&&docs.has(path))throw Error('exists');if(op==='update'&&!docs.has(path))throw Error('missing');apply(path,v,op==='update'||o?.merge);}return result;});lock=task.catch(()=>{});return task;}};

let handler,sends=0,pushes=0,now=100000;
const queue={registerInlineHandler:(_name,fn)=>{handler=fn;},createWorker:(_name,fn)=>{handler=fn;return null;},addJob:async(_name,data)=>({inline:true,result:await handler({data})})};
(async()=>{
 docs.set('organizations/o',{name:'École'});docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:4,reserved:0});
 const worker=createCampaignWorker({db,queue,provider:{send:async()=>{sends++;return{providerMessageId:'gw'+sends};}},sendPush:async()=>{pushes++;},clock:()=>now,instanceId:'w'});worker.start();
 async function createCampaign(id,policy){
  const root='organizations/o/campaigns/'+id,phone=id==='one'?'+22670000000':id==='two'?'+22670000001':'+22670000002',uid='u'+id;
  docs.set(root,{status:'sending',channelPolicy:policy,createdBy:'owner',counts:{queued:1,sentApp:0,sentSms:0,failed:0,optedOut:0}});
  docs.set('organizations/o/contacts/'+id,{phoneE164:phone,linkedUserUid:uid});docs.set('users/'+uid,{phone,phoneVerified:true});
  docs.set(root+'/recipients/'+id,{status:'queued',preparedMessage:'Bonjour',preparedSegments:1,preparedPhoneHash:require('../services/orgCampaignDispatch').digestPhone(phone)});
  if(policy!=='app_only')await credits.reserve(db,{orgId:'o',campaignId:id,credits:1});
  return {orgId:'o',campaignId:id,contactId:id};
 }
 const one=await createCampaign('one','app_then_sms');await worker.schedule(one);assert.equal(pushes,1);assert.equal(sends,0);assert.equal(docs.get('organizations/o/campaigns/one').counts.sentApp,1);
 docs.get('messages/'+messageId('o','one','one')).status='seen';now+=1800000;await worker.recoverDue();assert.equal(sends,0);assert.equal(docs.get('organizations/o/campaigns/one').status,'done');assert.equal(docs.get('credit_balances/org:o').balance,4);
 const two=await createCampaign('two','app_then_sms');await worker.schedule(two);assert.equal(pushes,2);assert.equal(sends,0);now+=1800000;await worker.recoverDue();assert.equal(sends,1);assert.equal(docs.get('organizations/o/campaigns/two').status,'done');assert.equal(docs.get('organizations/o/campaigns/two').counts.sentApp,1);assert.equal(docs.get('organizations/o/campaigns/two').counts.sentSms,1);
 const three=await createCampaign('three','app_only');await worker.schedule(three);assert.equal(pushes,3);assert.equal(sends,1);assert.equal(docs.get('organizations/o/campaigns/three').status,'done');
 await worker.schedule(two);assert.equal(pushes,3);assert.equal(sends,1);worker.stopRecovery();
 console.log('Organization app-first worker: PASS (read, unread, app-only, replay; simulated services)');
})().catch(e=>{console.error(e);process.exitCode=1});
