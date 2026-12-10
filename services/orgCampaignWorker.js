'use strict';
/** Experimental composition for a single organization outbox task.
 * It is intentionally not registered with BullMQ until durable discovery,
 * campaign preparation, cancellation and provider reconciliation are complete.
 * All dependencies are injected; individual SMS workers are never used here.
 */
async function processTask({ db, ids, workerId, outbox, throttle, loadPrepared, dispatch, now = () => Date.now(), leaseMs = 120000 }) {
  if (!db || !ids || !outbox || !throttle || typeof loadPrepared !== 'function' || typeof dispatch !== 'function' || typeof now !== 'function') throw new TypeError('Missing worker dependencies');
  const lease=await outbox.acquire(db,ids,{workerId,now:now(),leaseMs});
  if (!lease.acquired) return {status:'skipped',reason:lease.reason};
  const finish=async (outcome,options={})=>{
    const result=await outbox.finish(db,ids,{workerId,leaseId:lease.leaseId,outcome,now:now(),...options});
    return result.updated ? {status:result.status} : {status:'uncertain',reason:result.reason||'LEASE_LOST'};
  };
  try {
    const prepared=await loadPrepared(db,ids);
    if (!prepared || typeof prepared.message !== 'string' || !prepared.message.trim() || !Number.isSafeInteger(prepared.segments) || prepared.segments < 1) return finish('failed');
    const slot=await throttle.reserveSlot(db,{now:now()});
    if (!slot.allowed) {
      if (!Number.isSafeInteger(slot.retryAfterMs) || slot.retryAfterMs < 1) return finish('failed');
      // No provider was called, so this retry is safe.
      return finish('retry',{retryDelayMs:slot.retryAfterMs});
    }
    const result=await dispatch({db,orgId:ids.orgId,campaignId:ids.campaignId,contactId:ids.contactId,message:prepared.message,segments:prepared.segments});
    if (result && ['sent','finished','opted_out','invalid','missing','changed','not_sendable'].includes(result.state)) return finish('done');
    if (result && result.state==='insufficient_reservation') return finish('failed');
    // A crash, provider rejection or unknown state is not evidence of non-delivery.
    return finish('uncertain');
  } catch (_) {
    return finish('uncertain');
  }
}
module.exports={processTask};
