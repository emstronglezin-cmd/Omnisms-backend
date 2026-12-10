'use strict';
const assert=require('assert');const outbox=require('../services/orgCampaignOutbox');const records=new Map();let lock=Promise.resolve();
const db={collection:name=>({doc:id=>({id,path:name+'/'+id})}),runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>({exists:records.has(r.path),data:()=>structuredClone(records.get(r.path))}),create:(r,d)=>ops.push(['create',r.path,structuredClone(d)]),update:(r,d)=>ops.push(['update',r.path,structuredClone(d)])};const result=await fn(tx);for(const [op,p,d] of ops){if(op==='create'&&records.has(p))throw Error('exists');records.set(p,op==='update'?{...records.get(p),...d}:d);}return result;});lock=task.catch(()=>{});return task;}};
(async()=>{
 const ids={orgId:'o',campaignId:'c',contactId:'r',extra:'MUST_NOT_PERSIST'};
 const created=await Promise.all([outbox.enqueue(db,ids,{availableAt:1000}),outbox.enqueue(db,ids,{availableAt:1000})]);assert.equal(created.filter(x=>x.alreadyDone).length,1);assert(!JSON.stringify([...records.values()]).includes('MUST_NOT_PERSIST'));
 assert.equal((await outbox.acquire(db,ids,{workerId:'w',now:999,leaseMs:1000})).reason,'NOT_DUE');
 const claims=await Promise.all([outbox.acquire(db,ids,{workerId:'w',now:1000,leaseMs:1000}),outbox.acquire(db,ids,{workerId:'w',now:1000,leaseMs:1000})]);assert.equal(claims.filter(x=>x.acquired).length,1);const first=claims.find(x=>x.acquired);
 assert.equal(await outbox.ownsLease(db,ids,{workerId:'w',leaseId:first.leaseId,now:1001}),true);
 assert.equal(await outbox.ownsLease(db,ids,{workerId:'w',leaseId:first.leaseId,now:2000}),false);
 const again=await outbox.acquire(db,ids,{workerId:'w',now:2001,leaseMs:1000});assert.equal(again.acquired,false);assert.equal(again.reason,'LEASE_EXPIRED_UNCERTAIN');
 assert.equal((await outbox.finish(db,ids,{workerId:'w',leaseId:first.leaseId,outcome:'done',now:2002})).reason,'LEASE_LOST');
 assert.equal((await outbox.acquire(db,ids,{workerId:'w',now:999999,leaseMs:1000})).reason,'TERMINAL');
 const other={orgId:'o',campaignId:'c',contactId:'r2'};await outbox.enqueue(db,other,{availableAt:1000});const fresh=await outbox.acquire(db,other,{workerId:'w',now:1000,leaseMs:1000});
 assert.equal((await outbox.finish(db,other,{workerId:'w',leaseId:'stale',outcome:'done',now:1001})).reason,'LEASE_LOST');
 assert.equal((await outbox.finish(db,other,{workerId:'w',leaseId:fresh.leaseId,outcome:'uncertain',now:1001})).status,'uncertain');
 const deferred={orgId:'o',campaignId:'c',contactId:'r3'};await outbox.enqueue(db,deferred,{availableAt:1000});
 for(let i=0;i<8;i++){
  const time=1000+i*1000, l=await outbox.acquire(db,deferred,{workerId:'w',now:time,leaseMs:1000,maxAttempts:1});assert.equal(l.acquired,true);
  assert.equal((await outbox.finish(db,deferred,{workerId:'w',leaseId:l.leaseId,outcome:'retry',now:time+1,retryDelayMs:999})).status,'pending');
 }

 console.log('Campaign outbox: PASS (deduplication, bounded leases, stale worker, uncertain result; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1});
