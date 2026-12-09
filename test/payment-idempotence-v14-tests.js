'use strict';
const assert = require('assert');
const records = new Map();
let queue = Promise.resolve();
let fail = false;
const db = {
 collection: col => ({ doc: id => ({ key: `${col}/${id}` }) }),
 runTransaction(fn) {
  const job = queue.then(async () => {
   const writes = [];
   const tx = { get: async ref => ({ exists: records.has(ref.key), data: () => records.get(ref.key) }),
     set: (ref, val, opt) => writes.push([ref.key, structuredClone(val), opt]) };
   const result = await fn(tx);
   if (fail) throw new Error('simulated transaction failure');
   for (const [key,val,opt] of writes) records.set(key, opt?.merge ? { ...records.get(key), ...val } : val);
   return result;
  });
  queue = job.catch(() => {}); return job;
 }
};
const dbPath = require.resolve('../config/firebase');
require.cache[dbPath] = {id:dbPath,filename:dbPath,loaded:true,exports:db};
const servicePath = require.resolve('../services/paymentActivation');
const args = { userId:'u1',checkoutId:'checkout1',transactionId:'txn1',amount:2000,currency:'XOF',verifiedVia:'signature' };
(async () => {
 let activate = require(servicePath).activate;
 const outcomes = await Promise.all([activate(args),activate(args)]);
 assert.deepEqual(outcomes.sort(),[false,true]);
 assert.equal(records.get('payment_intents/checkout1').processed,true);
 assert.equal(records.get('users/u1').isSubscribed,true);
 assert.equal([...records.keys()].filter(k=>k.startsWith('subscriptions/')).length,1);
 delete require.cache[servicePath]; activate = require(servicePath).activate;
 assert.equal(await activate(args),false, 'replay after module restart');
 records.set('leekpay_payments/legacy',{premiumActivated:true});
 assert.equal(await activate({...args,checkoutId:'legacy'}),false,'legacy marker respected');
 fail = true;
 await assert.rejects(activate({...args,checkoutId:'failed',userId:'u2'}));
 assert.equal(records.has('payment_intents/failed'),false);
 assert.equal(records.has('users/u2'),false);
 console.log('Payment idempotence: PASS (simulated concurrency, module restart, legacy marker, failed transaction)');
})().catch(e=>{console.error(e);process.exitCode=1});
