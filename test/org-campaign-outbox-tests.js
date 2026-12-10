'use strict';
const assert=require('assert');const outbox=require('../services/orgCampaignOutbox');const records=new Map();let lock=Promise.resolve();
const db={collection:name=>({doc:id=>({id,path:name+'/'+id})}),runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>({exists:records.has(r.path),data:()=>structuredClone(records.get(r.path))}),create:(r,d)=>ops.push(['create',r.path,structuredClone(d)]),update:(r,d)=>ops.push(['update',r.path,structuredClone(d)])};const result=await fn(tx);for(const [op,p,d] of ops){if(op==='create'&&records.has(p))throw Error('exists');records.set(p,op==='update'?{...records.get(p),...d}:d);}return result;});lock=task.catch(()=>{});return task;}};
(async()=>{
 const ids={orgId:'o',campaignId:'c',contactId:'r',extra:'MUST_NOT_PERSIST'};
 const created=await Promise.all([outbox.enqueue(db,ids,{availableAt:1000}),outbox.enqueue(db,ids,{availableAt:1000})]);assert.equal(created.filter(x=>x.alreadyDone).length,1);assert(!JSON.stringify([...records.values()]).includes('MUST_NOT_PERSIST'));
 assert.equal((await outbox.acquire(db,ids,{workerId:'w',now:999,leaseMs:1000})).reason,'NOT_DUE');
 const claims=await Promise.all([outbox.acquire(db,ids,{workerId:'w',now:1000,leaseMs:1000}),outbox.acquire(db,ids,{workerId:'w',now:1000,leaseMs:1000})]);assert.equal(claims.filter(x=>x.acquired).length,1);const first=claims.find(x=>x.acquired);
 const again=await outbox.acquire(db,ids,{workerId:'w',now:2001,leaseMs:1000});assert.equal(again.acquired,true);assert.notEqual(again.leaseId,first.leaseId);
 assert.equal((await outbox.finish(db,ids,{workerId:'w',leaseId:first.leaseId,outcome:'done',now:2002})).reason,'LEASE_LOST');
 assert.equal((await outbox.finish(db,ids,{workerId:'w',leaseId:again.leaseId,outcome:'uncertain',now:2002})).status,'uncertain');
 assert.equal((await outbox.acquire(db,ids,{workerId:'w',now:999999,leaseMs:1000})).reason,'TERMINAL');
 console.log('Campaign outbox: PASS (deduplication, bounded leases, stale worker, uncertain result; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1});
