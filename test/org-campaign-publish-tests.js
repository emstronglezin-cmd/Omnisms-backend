'use strict';
const assert=require('assert');
const docs=new Map();let lock=Promise.resolve();
function snapshot(path){return{exists:docs.has(path),id:path.split('/').at(-1),data:()=>structuredClone(docs.get(path))};}
function ref(path){return{path,id:path.split('/').at(-1),collection:n=>collection(path+'/'+n),get:async()=>snapshot(path)};}
function collection(path,filters=[],max=100){
 return{doc:id=>ref(path+'/'+id),where:(field,op,value)=>collection(path,[...filters,[field,op,value]],max),orderBy:()=>collection(path,filters,max),limit:n=>collection(path,filters,n),get:async()=>({docs:[...docs.entries()].filter(([p,v])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&filters.every(([k,op,x])=>op==='=='?v[k]===x:op==='<='?v[k]<=x:false)).slice(0,max).map(([p])=>snapshot(p))})};
}
function apply(path,patch,merge){const d=merge?structuredClone(docs.get(path)||{}):{};for(const [key,v] of Object.entries(patch)){const bits=key.split('.');let target=d;for(const p of bits.slice(0,-1))target=target[p]??={};const k=bits.at(-1);target[k]=v?.constructor?.name==='NumericIncrementTransform'?(target[k]||0)+v.operand:structuredClone(v);}docs.set(path,d);}
const db={collection,runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>snapshot(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o])};const result=await fn(tx);for(const [op,path,v,o] of ops){if(op==='create'&&docs.has(path))throw Error('exists');if(op==='update'&&!docs.has(path))throw Error('missing');apply(path,v,op==='update'||o?.merge);}return result;});lock=task.catch(()=>{});return task;}};

db.getAll=async(...refs)=>refs.map(r=>snapshot(r.path));
const {publishCampaign}=require('../services/orgCampaignPublish');
(async()=>{
 const root='organizations/o',cp=root+'/campaigns/c';
 docs.set(root,{name:'Org'});docs.set(root+'/members/u',{role:'sender'});
 docs.set(root+'/lists/l',{contactIds:['r']});docs.set(root+'/contacts/r',{phoneE164:'+22670000000',displayName:'Awa',optedOut:false});
 docs.set(cp,{status:'draft',body:'Bonjour {prenom}',listIds:['l'],channelPolicy:'sms_only'});
 docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:3,reserved:0});
 await assert.rejects(publishCampaign(db,{orgId:'o',campaignId:'c',actorUid:'outsider'}),e=>e.code==='FORBIDDEN');
 const results=await Promise.all(Array.from({length:5},()=>publishCampaign(db,{orgId:'o',campaignId:'c',actorUid:'u'})));
 assert.equal(results.filter(r=>!r.alreadyDone).length,1);assert.equal(docs.get('credit_balances/org:o').balance,2);assert.equal(docs.get('credit_balances/org:o').reserved,1);
 assert.equal(docs.get(cp).counts.queued,1);assert.equal(docs.get(cp).status,'sending');assert.equal(docs.get(cp+'/recipients/r').preparedMessage,'Bonjour Awa');
 assert.equal([...docs.values()].filter(d=>d.type==='RESERVATION').length,1);assert.equal([...docs.values()].filter(d=>d.campaignId==='c'&&d.status==='pending').length,1);
 docs.set(root+'/campaigns/poor',{status:'draft',body:'Bonjour',listIds:['l'],channelPolicy:'sms_only'});docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:0,reserved:1});
 await assert.rejects(publishCampaign(db,{orgId:'o',campaignId:'poor',actorUid:'u'}),e=>e.code==='INSUFFICIENT_CREDITS');assert.equal(docs.get(root+'/campaigns/poor').status,'draft');assert(!docs.has(root+'/campaigns/poor/recipients/r'));
 // Mutation between planning and commit must abort before reservation/outbox writes.
 docs.set(root+'/campaigns/changed',{status:'draft',body:'Bonjour',listIds:['l'],channelPolicy:'sms_only'});
 docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:4,reserved:1});
 const originalTx=db.runTransaction;let injected=false;
 db.runTransaction=fn=>{if(!injected){injected=true;docs.set(root+'/contacts/r',{phoneE164:'+22670000001',displayName:'Awa'});}return originalTx(fn);};
 await assert.rejects(publishCampaign(db,{orgId:'o',campaignId:'changed',actorUid:'u'}),e=>e.code==='RECIPIENT_CHANGED');
 db.runTransaction=originalTx;assert.equal(docs.get('credit_balances/org:o').balance,4);assert.equal(docs.get(root+'/campaigns/changed').status,'draft');
 docs.set(root+'/contacts/r',{phoneE164:'+22670000000',displayName:'Awa'});
 db.runTransaction=fn=>{docs.set(root+'/lists/l',{contactIds:[]});return originalTx(fn);};
 await assert.rejects(publishCampaign(db,{orgId:'o',campaignId:'changed',actorUid:'u'}),e=>e.code==='LIST_CHANGED');
 db.runTransaction=originalTx;docs.set(root+'/lists/l',{contactIds:['r']});
 docs.set(root+'/campaigns/orphan',{status:'draft',body:'Bonjour',listIds:['l'],channelPolicy:'sms_only'});
 const orphanRef=require('../services/orgCreditsLedger').reservationRef(db,'o','orphan');
 docs.set(orphanRef.path,{orgId:'o',campaignId:'orphan',status:'open',total:1,remaining:0,consumed:1});
 await assert.rejects(publishCampaign(db,{orgId:'o',campaignId:'orphan',actorUid:'u'}),e=>e.code==='RESERVATION_CONFLICT');
 assert.equal(docs.get(root+'/campaigns/orphan').status,'draft');
 docs.set(root+'/campaigns/app',{status:'draft',body:'Bonjour',listIds:['l'],channelPolicy:'app_only'});
 const app=await publishCampaign(db,{orgId:'o',campaignId:'app',actorUid:'u'});assert.equal(app.reservedCredits,0);
 console.log('Campaign publish: PASS (atomic reservation/outbox, RBAC, replay, insufficient credits, app-only; simulated database)');
})().catch(e=>{console.error(e);process.exitCode=1});
