'use strict';
const assert=require('assert'),{finalizeRecipient}=require('../services/orgCampaignCounters');
const docs=new Map(),org='organizations/o',campaign=org+'/campaigns/c';let lock=Promise.resolve();
function ref(path){return{path,collection:n=>({doc:id=>ref(path+'/'+n+'/'+id)})};}
const db={collection:n=>({doc:id=>ref(n+'/'+id)}),runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>({exists:docs.has(r.path),data:()=>structuredClone(docs.get(r.path))}),update:(r,v)=>ops.push([r.path,v])};const result=await fn(tx);for(const [path,patch] of ops){const d=docs.get(path);for(const [key,val] of Object.entries(patch)){const parts=key.split('.');let obj=d;for(const p of parts.slice(0,-1))obj=obj[p]??={};const k=parts.at(-1);obj[k]=val?.constructor?.name==='NumericIncrementTransform'?(obj[k]||0)+val.operand:val;}}return result;});lock=task.catch(()=>{});return task;}};
(async()=>{
 docs.set(campaign,{status:'sending',counts:{queued:2,sentSms:0,failed:0,optedOut:0}});
 docs.set(campaign+'/recipients/a',{status:'sent',dispatchState:'finished',providerMessageId:'gw'});
 docs.set(campaign+'/recipients/b',{status:'queued'});
 const ids={orgId:'o',campaignId:'c'};
 const result=await Promise.all(Array.from({length:6},()=>finalizeRecipient(db,{...ids,contactId:'a',status:'sent'})));
 assert.equal(result.filter(x=>x.updated).length,1);assert.equal(docs.get(campaign).counts.queued,1);assert.equal(docs.get(campaign).counts.sentSms,1);
 assert.equal((await finalizeRecipient(db,{...ids,contactId:'b',status:'skipped_optout'})).campaignStatus,'done');
 assert.equal(docs.get(campaign).counts.queued,0);assert.equal(docs.get(campaign).counts.optedOut,1);
 assert.equal((await finalizeRecipient(db,{...ids,contactId:'a',status:'sent'})).reason,'ALREADY_COUNTED');
 await assert.rejects(finalizeRecipient(db,{...ids,contactId:'a',status:'failed'}),e=>e.code==='OUTCOME_CONFLICT');
 docs.set(campaign,{status:'sending',counts:{queued:1,sentSms:0,failed:0}});docs.set(campaign+'/recipients/x',{status:'queued',dispatchState:'uncertain'});
 await assert.rejects(finalizeRecipient(db,{...ids,contactId:'x',status:'failed'}),e=>e.code==='DISPATCH_NOT_FINAL');
 assert.equal(docs.get(campaign).counts.queued,1);
 console.log('Campaign counters: PASS (concurrent replay, opt-out, uncertain guard; simulated transactions)');
})().catch(e=>{console.error(e);process.exitCode=1});
