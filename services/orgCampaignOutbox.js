'use strict';
/** Organization campaign outbox primitives, not yet wired to BullMQ. */
const crypto=require('crypto');
const idFor=(orgId,campaignId,contactId)=>crypto.createHash('sha256').update(JSON.stringify([orgId,campaignId,contactId])).digest('hex');
const valid=v=>typeof v==='string'&&v.length>0&&v.length<=500&&!v.includes('/');
function key(db,{orgId,campaignId,contactId}){
 if(![orgId,campaignId,contactId].every(valid))throw Object.assign(new Error('Invalid reference'),{code:'INVALID_REFERENCE'});
 return db.collection('org_campaign_outbox').doc(idFor(orgId,campaignId,contactId));
}
function millis(ms){if(!Number.isSafeInteger(ms)||ms<0)throw Object.assign(new Error('Invalid time'),{code:'INVALID_TIME'});return ms;}
async function enqueue(db,ids,{availableAt=Date.now()}={}){
 const ref=key(db,ids),when=millis(availableAt);
 return db.runTransaction(async tx=>{const snap=await tx.get(ref);if(snap.exists)return {id:ref.id,alreadyDone:true};
 tx.create(ref,{orgId:ids.orgId,campaignId:ids.campaignId,contactId:ids.contactId,status:'pending',availableAt:when,attempts:0,leaseOwner:null,leaseId:null,leaseUntil:0,createdAt:new Date().toISOString()});return{id:ref.id,alreadyDone:false};});
}
async function acquire(db,ids,{workerId,now=Date.now(),leaseMs=60000,maxAttempts=5}={}){
 const ref=key(db,ids);millis(now);if(!valid(workerId)||!Number.isSafeInteger(leaseMs)||leaseMs<1000||leaseMs>3600000||!Number.isSafeInteger(now+leaseMs)||!Number.isSafeInteger(maxAttempts)||maxAttempts<1||maxAttempts>20)throw Object.assign(new Error('Invalid lease'),{code:'INVALID_LEASE'});
 const leaseId=crypto.randomUUID();
 return db.runTransaction(async tx=>{const snap=await tx.get(ref);if(!snap.exists)return{acquired:false,reason:'MISSING'};const v=snap.data();
 if(!Number.isSafeInteger(v.attempts)||v.attempts<0||!Number.isSafeInteger(v.availableAt)||!Number.isSafeInteger(v.leaseUntil))throw Object.assign(new Error('Invalid task state'),{code:'INVALID_TASK'});
 if(v.status==='pending'&&v.availableAt>now)return{acquired:false,reason:'NOT_DUE'};
 if(v.status==='leased'&&v.leaseUntil>now)return{acquired:false,reason:'LEASED'};
 // A crashed worker may have sent externally. Never reacquire blindly.
 if(v.status==='leased'){tx.update(ref,{status:'uncertain',leaseOwner:null,leaseId:null,leaseUntil:0,updatedAt:new Date(now).toISOString()});return{acquired:false,reason:'LEASE_EXPIRED_UNCERTAIN'};}
 if(v.status!=='pending')return{acquired:false,reason:'TERMINAL'};
 if(v.attempts>=maxAttempts){tx.update(ref,{status:'failed',leaseOwner:null,leaseId:null,leaseUntil:0,updatedAt:new Date(now).toISOString()});return{acquired:false,reason:'RETRY_EXHAUSTED'};}
 tx.update(ref,{status:'leased',leaseOwner:workerId,leaseId,leaseUntil:now+leaseMs,attempts:v.attempts+1,updatedAt:new Date(now).toISOString()});return{acquired:true,leaseId,attempt:v.attempts+1};});
}
async function ownsLease(db,ids,{workerId,leaseId,now=Date.now()}={}){
 const ref=key(db,ids);millis(now);
 if(!valid(workerId)||!valid(leaseId))throw Object.assign(new Error('Invalid lease'),{code:'INVALID_LEASE'});
 return db.runTransaction(async tx=>{
  const snap=await tx.get(ref);if(!snap.exists)return false;
  const task=snap.data();return task.status==='leased'&&task.leaseOwner===workerId&&task.leaseId===leaseId&&Number.isSafeInteger(task.leaseUntil)&&task.leaseUntil>now;
 });
}
async function finish(db,ids,{workerId,leaseId,outcome,now=Date.now(),retryDelayMs=60000}={}){
 const ref=key(db,ids);millis(now);if(!valid(workerId)||!valid(leaseId)||!['done','uncertain','failed','retry','cancelled'].includes(outcome)||!Number.isSafeInteger(retryDelayMs)||retryDelayMs<0||!Number.isSafeInteger(now+retryDelayMs))throw Object.assign(new Error('Invalid outcome'),{code:'INVALID_OUTCOME'});
 return db.runTransaction(async tx=>{const snap=await tx.get(ref);if(!snap.exists)return{updated:false,reason:'MISSING'};const task=snap.data();
 // A stale worker cannot complete a task after its lease was taken over.
 if(task.status==='cancelled')return{updated:false,reason:'ALREADY_CANCELLED'};
 if(task.status!=='leased'||task.leaseOwner!==workerId||task.leaseId!==leaseId||task.leaseUntil<=now)return{updated:false,reason:'LEASE_LOST'};
 // retry is only valid when the caller can prove no external send occurred.
 const status=outcome==='retry'?'pending':outcome;
 if(!Number.isSafeInteger(task.attempts)||task.attempts<1)throw Object.assign(new Error('Invalid task state'),{code:'INVALID_TASK'});
 // A proven pre-send deferral (e.g. throttle) must not exhaust the send budget.
 tx.update(ref,{status,attempts:outcome==='retry'?task.attempts-1:task.attempts,availableAt:outcome==='retry'?now+retryDelayMs:task.availableAt,leaseOwner:null,leaseId:null,leaseUntil:0,updatedAt:new Date(now).toISOString()});return{updated:true,status};});
}
module.exports={enqueue,acquire,finish,ownsLease,idFor};
