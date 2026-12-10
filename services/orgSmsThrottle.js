'use strict';
/** Isolated, Firestore-backed sliding-window throttle for organization SMS. */
function configuredLimit() {
 const raw=process.env.SMS_GATEWAY_MAX_PER_MINUTE;
 if(raw===undefined||raw==='')return 20;
 const n=Number(raw);
 if(!Number.isSafeInteger(n)||n<1||n>1000)throw Object.assign(new Error('Invalid SMS rate'),{code:'INVALID_SMS_RATE'});
 return n;
}
/** Reserve a global slot before contacting the gateway. A failed send does not
 * return its slot, so failure/retry bursts cannot exceed the configured rate.
 * Clock synchronization between servers is required. Used by the organization worker only. */
async function reserveSlot(db,{now=Date.now(),limit=configuredLimit()}={}){
 if(!Number.isSafeInteger(now)||now<0||!Number.isSafeInteger(limit)||limit<1||limit>1000)throw Object.assign(new Error('Invalid throttle arguments'),{code:'INVALID_SMS_RATE'});
 const ref=db.collection('system').doc('org_sms_rate');
 return db.runTransaction(async tx=>{
  const snap=await tx.get(ref),raw=snap.exists?snap.data().slots:[];
  if(!Array.isArray(raw)||raw.length>10000||raw.some(x=>!Number.isSafeInteger(x)||x<0))throw Object.assign(new Error('Invalid throttle state'),{code:'INVALID_SMS_RATE_STATE'});
  // Future timestamps (clock skew) are retained, never discarded early.
  const slots=raw.filter(t=>t>now-60000).sort((a,b)=>a-b);
  if(slots.length>=limit)return {allowed:false,retryAfterMs:Math.max(1,slots[slots.length-limit]+60000-now)};
  slots.push(now);tx.set(ref,{slots,updatedAt:new Date(now).toISOString()},{merge:true});
  return {allowed:true};
 });
}
module.exports={reserveSlot,configuredLimit};
