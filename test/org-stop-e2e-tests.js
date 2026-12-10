'use strict';
const assert=require('assert'),credits=require('../services/orgCreditsLedger'),{dispatchSms}=require('../services/orgCampaignDispatch'),{handleStop}=require('../services/orgStopInbound'),throttle=require('../services/orgSmsThrottle');
const docs=new Map();let lock=Promise.resolve();
function snapshot(path){return{exists:docs.has(path),id:path.split('/').at(-1),data:()=>structuredClone(docs.get(path))};}
function ref(path){return{path,id:path.split('/').at(-1),collection:n=>collection(path+'/'+n),get:async()=>snapshot(path),set:async(v,o)=>apply(path,v,o?.merge===true)};}
function collection(path,filters=[],max=100){
 return{doc:id=>ref(path+'/'+id),where:(field,op,value)=>collection(path,[...filters,[field,op,value]],max),orderBy:()=>collection(path,filters,max),limit:n=>collection(path,filters,n),get:async()=>({docs:[...docs.entries()].filter(([p,v])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&filters.every(([k,op,x])=>op==='=='?v[k]===x:op==='<='?v[k]<=x:false)).slice(0,max).map(([p])=>snapshot(p))})};
}
function apply(path,patch,merge){const d=merge?structuredClone(docs.get(path)||{}):{};for(const [key,v] of Object.entries(patch)){const bits=key.split('.');let target=d;for(const p of bits.slice(0,-1))target=target[p]??={};const k=bits.at(-1);target[k]=v?.constructor?.name==='NumericIncrementTransform'?(target[k]||0)+v.operand:structuredClone(v);}docs.set(path,d);}
const db={collection,runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>snapshot(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o])};const result=await fn(tx);for(const [op,path,v,o] of ops){if(op==='create'&&docs.has(path))throw Error('exists');if(op==='update'&&!docs.has(path))throw Error('missing');apply(path,v,op==='update'||o?.merge);}return result;});lock=task.catch(()=>{});return task;}};

db.collectionGroup=()=>({where:(_field,_op,phone)=>({orderBy:()=>({limit:()=>({get:async()=>({docs:[...docs.entries()].filter(([p,v])=>/\/contacts\//.test(p)&&v.phoneE164===phone).map(([p])=>({...snapshot(p),ref:ref(p)}))})})})})});
db.batch=()=>{const updates=[];return{update:(r,v)=>updates.push([r.path,v]),commit:async()=>{for(const [p,v] of updates)apply(p,v,true);}};};
(async()=>{
 const phone='+22670000000';docs.set('organizations/a/contacts/r',{phoneE164:phone,optedOut:false});docs.set('organizations/b/contacts/q',{phoneE164:phone,optedOut:false});docs.set('other/x/contacts/z',{phoneE164:phone,optedOut:false});
 docs.set('credit_balances/org:a',{ownerType:'org',ownerId:'a',balance:2,reserved:0});docs.set('organizations/a/campaigns/c',{status:'sending'});docs.set('organizations/a/campaigns/c/recipients/r',{status:'queued'});await credits.reserve(db,{orgId:'a',campaignId:'c',credits:1});
 let confirmations=0,sends=0;const request={db,from:phone,text:'STOP',provider:{send:async()=>{confirmations++;return{providerMessageId:'fake-confirmation'};}},throttle,now:()=>100000};
 assert.equal((await handleStop(request)).confirmation,'accepted');assert.equal(docs.get('organizations/a/contacts/r').optedOut,true);assert.equal(docs.get('organizations/b/contacts/q').optedOut,true);assert.equal(docs.get('other/x/contacts/z').optedOut,false);
 assert.equal((await dispatchSms({db,orgId:'a',campaignId:'c',contactId:'r',message:'Hi',segments:1,sendOnce:async()=>{sends++;return{providerMessageId:'no'};}})).state,'opted_out');
 await handleStop(request);assert.equal(confirmations,1);assert.equal(sends,0);
 console.log('Organization STOP flow: PASS (all org contacts, individual isolation, campaign skip, one confirmation; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1});
