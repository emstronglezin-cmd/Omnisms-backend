'use strict';
const assert=require('assert'),{createCampaignWorker}=require('../workers/campaignWorker'),{publishCampaign}=require('../services/orgCampaignPublish');
const docs=new Map();let lock=Promise.resolve();
function snapshot(path){return{exists:docs.has(path),id:path.split('/').at(-1),data:()=>structuredClone(docs.get(path))};}
function ref(path){return{path,id:path.split('/').at(-1),collection:n=>collection(path+'/'+n),get:async()=>snapshot(path)};}
function collection(path,filters=[],max=100){
 return{doc:id=>ref(path+'/'+id),where:(field,op,value)=>collection(path,[...filters,[field,op,value]],max),orderBy:()=>collection(path,filters,max),limit:n=>collection(path,filters,n),get:async()=>({docs:[...docs.entries()].filter(([p,v])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&filters.every(([k,op,x])=>op==='=='?v[k]===x:op==='<='?v[k]<=x:false)).slice(0,max).map(([p])=>snapshot(p))})};
}
function apply(path,patch,merge){const d=merge?structuredClone(docs.get(path)||{}):{};for(const [key,v] of Object.entries(patch)){const bits=key.split('.');let target=d;for(const p of bits.slice(0,-1))target=target[p]??={};const k=bits.at(-1);target[k]=v?.constructor?.name==='NumericIncrementTransform'?(target[k]||0)+v.operand:structuredClone(v);}docs.set(path,d);}
const db={collection,runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>snapshot(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o])};const result=await fn(tx);for(const [op,path,v,o] of ops){if(op==='create'&&docs.has(path))throw Error('exists');if(op==='update'&&!docs.has(path))throw Error('missing');apply(path,v,op==='update'||o?.merge);}return result;});lock=task.catch(()=>{});return task;}};

db.getAll=async(...refs)=>refs.map(r=>snapshot(r.path));
(async()=>{
 let handler,sends=0;const queue={registerInlineHandler:(_n,fn)=>handler=fn,createWorker:(_n,fn)=>{handler=fn;return null;},addJob:async(_n,data)=>({inline:true,result:await handler({data})})};
 const root='organizations/o',cp=root+'/campaigns/c';docs.set(root,{name:'Org'});docs.set(root+'/members/u',{role:'sender'});docs.set(root+'/lists/l',{contactIds:['r']});docs.set(root+'/contacts/r',{phoneE164:'+22670000000',displayName:'Awa'});docs.set(cp,{status:'draft',body:'Bonjour {prenom}',listIds:['l'],channelPolicy:'sms_only'});docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:3,reserved:0});
 const worker=createCampaignWorker({db,queue,provider:{send:async({body})=>{sends++;assert.equal(body,'Bonjour Awa');return{providerMessageId:'gateway-id'};}},instanceId:'worker'});worker.start();
 const published=await publishCampaign(db,{orgId:'o',campaignId:'c',actorUid:'u'});assert.equal(published.status,'sending');await worker.recoverDue();assert.equal(sends,1);assert.equal(docs.get(cp).status,'done');assert.equal(docs.get(cp).counts.sentSms,1);assert.equal(docs.get('credit_balances/org:o').balance,2);assert.equal(docs.get('credit_balances/org:o').reserved,0);
 await worker.recoverDue();await publishCampaign(db,{orgId:'o',campaignId:'c',actorUid:'u'});assert.equal(sends,1);worker.stopRecovery();
 console.log('Campaign publish/worker E2E: PASS (simulated Firestore, queue and SMS)');
})().catch(e=>{console.error(e);process.exitCode=1});
