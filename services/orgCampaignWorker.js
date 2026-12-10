'use strict';
/** Experimental composition for a single organization outbox task.
 * It is intentionally not registered with BullMQ until durable discovery,
 * campaign preparation, cancellation and provider reconciliation are complete.
 * All dependencies are injected; individual SMS workers are never used here.
 */
async function processTask({ db, ids, workerId, outbox, throttle, loadPrepared, dispatch, finalize, completeCampaign, deliverInApp, readApp, finalizeCancelled, now = () => Date.now(), leaseMs = 120000 }) {
  if (!db || !ids || !outbox || !throttle || typeof loadPrepared !== 'function' || typeof dispatch !== 'function' || typeof finalize !== 'function' || typeof completeCampaign !== 'function' || typeof deliverInApp !== 'function' || typeof readApp !== 'function' || typeof now !== 'function') throw new TypeError('Missing worker dependencies');
  const lease=await outbox.acquire(db,ids,{workerId,now:now(),leaseMs});
  if (!lease.acquired) return {status:'skipped',reason:lease.reason};
  const finish=async (outcome,options={})=>{
    const result=await outbox.finish(db,ids,{workerId,leaseId:lease.leaseId,outcome,now:now(),...options});
    return result.updated ? {status:result.status} : {status:'uncertain',reason:result.reason||'LEASE_LOST'};
  };
  const finishRecipient=async status=>{
    const counted=await finalize(db,{orgId:ids.orgId,campaignId:ids.campaignId,contactId:ids.contactId,status});
    if (!counted || (!counted.updated && counted.reason!=='ALREADY_COUNTED')) return finish('uncertain');
    if (['done','failed'].includes(counted.campaignStatus)) await completeCampaign(db,{orgId:ids.orgId,campaignId:ids.campaignId});
    return finish(status==='failed'?'failed':'done');
  };
  // Campagne fermée (annulée, terminée) : aucune livraison ni relance. La
  // tâche devient « cancelled » (terminal) et le destinataire « queued » est
  // marqué « cancelled » — les envois déjà remis au fournisseur restent dus.
  const closeCancelled=async()=>{
    if (typeof finalizeCancelled==='function') { try { await finalizeCancelled(db,ids); } catch (_) { /* la tâche reste annulée même si le marquage échoue */ } }
    const result=await outbox.finish(db,ids,{workerId,leaseId:lease.leaseId,outcome:'cancelled',now:now()});
    if (result.updated || result.reason==='ALREADY_CANCELLED' || result.reason==='MISSING') return {status:'cancelled'};
    return {status:'uncertain',reason:result.reason||'LEASE_LOST'};
  };
  try {
    const prepared=await loadPrepared(db,ids);
    if (prepared && typeof prepared.campaignStatus==='string' && prepared.campaignStatus!=='sending') return await closeCancelled();
    if (!prepared || typeof prepared.message !== 'string' || !prepared.message.trim() || !Number.isSafeInteger(prepared.segments) || prepared.segments < 1 || !/^[a-f0-9]{64}$/.test(prepared.phoneHash || '')) return await finishRecipient('skipped_invalid');
    if (!['sms_only','app_only','app_then_sms'].includes(prepared.channelPolicy)) return await finishRecipient('failed');
    if (prepared.channelPolicy!=='sms_only') {
      const app=await deliverInApp({db,orgId:ids.orgId,campaignId:ids.campaignId,contactId:ids.contactId,message:prepared.message,now:now()});
      if (app?.state==='opted_out') return await finishRecipient('skipped_optout');
      if (app?.state==='not_sendable') return await closeCancelled();
      if (app?.state==='unlinked' && prepared.channelPolicy==='app_only') return await finishRecipient('skipped_invalid');
      if (app?.state!=='unlinked') {
        if (!app || !['sent','already_sent'].includes(app.state) || !Number.isSafeInteger(app.fallbackAt)) return finish('uncertain');
        if (prepared.channelPolicy==='app_only') return await finishRecipient('app_read');
        const remaining=app.fallbackAt-now();
        if (remaining>0) return finish('retry',{retryDelayMs:remaining});
        if (await readApp(db,{orgId:ids.orgId,campaignId:ids.campaignId,messageId:app.messageId})) return await finishRecipient('app_read');
      }
    }
    const slot=await throttle.reserveSlot(db,{now:now()});
    if (!slot.allowed) {
      if (!Number.isSafeInteger(slot.retryAfterMs) || slot.retryAfterMs < 1) return finish('failed');
      // No provider was called, so this retry is safe.
      return finish('retry',{retryDelayMs:slot.retryAfterMs});
    }
    if (!await outbox.ownsLease(db,ids,{workerId,leaseId:lease.leaseId,now:now()})) return {status:'uncertain',reason:'LEASE_LOST'};
    const result=await dispatch({db,orgId:ids.orgId,campaignId:ids.campaignId,contactId:ids.contactId,message:prepared.message,segments:prepared.segments});
    // Course avec une annulation validée entre la vérification initiale et la
    // réservation : aucun envoi réseau n'a eu lieu (la réservation échoue
    // avant), la tâche est clôturée « cancelled » sans toucher aux crédits.
    if (result && result.state==='not_sendable') return await closeCancelled();
    const statuses={sent:'sent',finished:'sent',opted_out:'skipped_optout',invalid:'skipped_invalid',changed:'skipped_invalid',read_in_app:'app_read',insufficient_reservation:'failed'};
    const status=result && statuses[result.state];
    if (!status) return finish('uncertain');
    // Counter update is idempotent and must precede completing the outbox task.
    return await finishRecipient(status);
  } catch (_) {
    return finish('uncertain');
  }
}
module.exports={processTask};
