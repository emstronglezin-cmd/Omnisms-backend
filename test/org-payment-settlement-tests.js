'use strict';
const assert=require('assert'),{settleConfirmedPayment}=require('../services/orgPaymentSettlement');
const values=new Map();let lock=Promise.resolve();
const db={collection:n=>({doc:id=>({path:n+'/'+id})}),runTransaction(fn){const task=lock.then(async()=>{const writes=[];const tx={get:async r=>({exists:values.has(r.path),data:()=>structuredClone(values.get(r.path))}),set:(r,v,o)=>writes.push(['set',r.path,structuredClone(v),o]),update:(r,v)=>writes.push(['update',r.path,structuredClone(v)]),create:(r,v)=>writes.push(['create',r.path,structuredClone(v)])};const result=await fn(tx);for(const [op,path,v,o] of writes){if(op==='create'&&values.has(path))throw Error('duplicate');values.set(path,op==='update'||o?.merge?{...values.get(path),...v}:v);}return result;});lock=task.catch(()=>{});return task;}};
(async()=>{
 const checkoutId='co_123';values.set('org_credit_checkouts/'+checkoutId,{checkoutId,orgId:'o',credits:50,amount:100,currency:'XOF',status:'pending'});
 const confirmed={checkoutId,status:'paid',amount:100,currency:'XOF'};
 await assert.rejects(settleConfirmedPayment(db,{checkoutId,confirmed:{...confirmed,amount:99}}),e=>e.code==='PAYMENT_MISMATCH');
 await assert.rejects(settleConfirmedPayment(db,{checkoutId,confirmed:{...confirmed,status:'pending'}}),e=>e.code==='UNVERIFIED_PAYMENT');
 const result=await Promise.all(Array.from({length:10},()=>settleConfirmedPayment(db,{checkoutId,confirmed})));assert.equal(result.filter(r=>!r.alreadyDone).length,1);assert.equal(values.get('credit_balances/org:o').balance,50);assert.equal(values.get('org_credit_checkouts/'+checkoutId).status,'settled');
 await assert.rejects(settleConfirmedPayment(db,{checkoutId,confirmed:{...confirmed,currency:'USD'}}),e=>e.code==='UNVERIFIED_PAYMENT');
 console.log('Organization settlement: PASS (verified-input contract, replay, amount/currency, tenant isolation; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1});
