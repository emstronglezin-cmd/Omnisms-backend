'use strict';
const assert=require('assert'),{reserveSlot,configuredLimit}=require('../services/orgSmsThrottle');let value=null,lock=Promise.resolve();
const db={collection:()=>({doc:()=>({id:'org_sms_rate'})}),runTransaction(fn){const task=lock.then(async()=>{let next;const result=await fn({get:async()=>({exists:value!==null,data:()=>structuredClone(value)}),set:(_r,v)=>{next=structuredClone(v);}});if(next)value=next;return result;});lock=task.catch(()=>{});return task;}};
(async()=>{
 delete process.env.SMS_GATEWAY_MAX_PER_MINUTE;assert.equal(configuredLimit(),20);
 process.env.SMS_GATEWAY_MAX_PER_MINUTE='invalid';assert.throws(configuredLimit,e=>e.code==='INVALID_SMS_RATE');delete process.env.SMS_GATEWAY_MAX_PER_MINUTE;
 const results=await Promise.all(Array.from({length:21},()=>reserveSlot(db,{now:100000,limit:20})));assert.equal(results.filter(x=>x.allowed).length,20);assert.equal(results.filter(x=>!x.allowed)[0].retryAfterMs,60000);
 assert.equal((await reserveSlot(db,{now:160000,limit:20})).allowed,true);
 value={slots:[100001,100002,100003]};const reduced=await reserveSlot(db,{now:100004,limit:2});assert.equal(reduced.allowed,false);assert.equal(reduced.retryAfterMs,59998);
 value={slots:['invalid']};await assert.rejects(reserveSlot(db,{now:100000,limit:20}),e=>e.code==='INVALID_SMS_RATE_STATE');
 console.log('Organization SMS throttle: PASS (global concurrency, window, reduced limit; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1});
