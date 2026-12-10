'use strict';
const assert = require('assert');
const ledger = require('../services/orgCreditsLedger');
const docs = new Map(); let queue = Promise.resolve();
const db = {
 collection: c => ({doc: id => ({key:`${c}/${id}`})}),
 runTransaction(fn) {
  const task=queue.then(async()=>{
   const pending=[];
   const tx={get:async ref=>({exists:docs.has(ref.key),data:()=>structuredClone(docs.get(ref.key))}),
    set:(ref,body,opts)=>pending.push(['set',ref.key,structuredClone(body),opts]),
    update:(ref,body)=>pending.push(['update',ref.key,structuredClone(body)]),
    create:(ref,body)=>pending.push(['create',ref.key,structuredClone(body)])};
   const result=await fn(tx); const copy=new Map(docs);
   for(const [op,key,value,opts] of pending){if(op==='create'&&copy.has(key))throw Error('already exists');if(op==='update'&&!copy.has(key))throw Error('missing');copy.set(key,op==='update'||opts?.merge?{...copy.get(key),...value}:value);}
   docs.clear(); for(const [key,value] of copy)docs.set(key,value); return result;
  });queue=task.catch(()=>{});return task;
 }
};
(async()=>{
 docs.set('credit_balances/org:o1',{ownerType:'org',ownerId:'o1',balance:10,reserved:0});
 const a={orgId:'o1',campaignId:'c1',credits:8};
 const outcomes=await Promise.all([ledger.reserve(db,a),ledger.reserve(db,a)]);
 assert.equal(outcomes.filter(x=>x.alreadyDone).length,1);
 assert.equal(docs.get('credit_balances/org:o1').balance,2);
 await assert.rejects(ledger.reserve(db,{...a,campaignId:'c2',credits:3}),e=>e.code==='INSUFFICIENT_CREDITS');
 const captures=await Promise.all([ledger.capture(db,{...a,recipientId:'r1',credits:2}),ledger.capture(db,{...a,recipientId:'r1',credits:2})]);
 assert.equal(captures.filter(x=>x.alreadyDone).length,1);
 await assert.rejects(ledger.capture(db,{...a,recipientId:'r1',credits:3}),e=>e.code==='CAPTURE_CONFLICT');
 const closed=await ledger.close(db,a);assert.equal(closed.refunded,6);
 assert.equal((await ledger.close(db,a)).alreadyDone,true);
 assert.deepEqual([docs.get('credit_balances/org:o1').balance,docs.get('credit_balances/org:o1').reserved],[8,0]);
 await assert.rejects(ledger.capture(db,{...a,recipientId:'r2',credits:1}),e=>e.code==='RESERVATION_CLOSED');
 docs.set('credit_balances/org:clash',{uid:'org:clash',balance:100});
 await assert.rejects(ledger.reserve(db,{orgId:'clash',campaignId:'c',credits:1}),e=>e.code==='ACCOUNT_CONFLICT');
 console.log('Organization credit ledger: PASS (concurrent replay, capture, refund, ownership isolation)');
})().catch(e=>{console.error(e);process.exitCode=1});
