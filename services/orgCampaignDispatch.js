'use strict';
/**
 * Experimental single-recipient dispatch guard. This module is NOT mounted or
 * scheduled. It does not supply throttling, campaign aggregation or a provider.
 * The injected provider MUST do at most one transport attempt per call.
 * Unknown outcomes stay blocked for reconciliation; they are never retried.
 */
const crypto = require('crypto');
const credits = require('./orgCreditsLedger');
const { segmentsForText } = require('./orgCampaignEstimate');
const digestPhone = phone => crypto.createHash('sha256').update(phone).digest('hex');
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 500 && !id.includes('/');

async function dispatchSms({ db, orgId, campaignId, contactId, message, segments, sendOnce }) {
  if (![orgId,campaignId,contactId].every(validId) || typeof message !== 'string' || !message.trim() || !Number.isSafeInteger(segments) || segments <= 0 || typeof sendOnce !== 'function')
    throw Object.assign(new Error('Invalid dispatch'),{code:'INVALID_ARGUMENT'});
  if (segmentsForText(message).segments !== segments) throw Object.assign(new Error('Segment mismatch'),{code:'INVALID_SEGMENTS'});
  const org = db.collection('organizations').doc(orgId);
  const campaign = org.collection('campaigns').doc(campaignId);
  const contact = org.collection('contacts').doc(contactId);
  const recipient = campaign.collection('recipients').doc(contactId);
  // The phone must be read first to address the global opt-out marker. The
  // transaction re-checks it to reject concurrent edits before claiming.
  const contactBefore = await contact.get();
  const phone = contactBefore.exists ? contactBefore.data()?.phoneE164 : null;
  if (typeof phone !== 'string' || !/^\+[1-9]\d{6,14}$/.test(phone)) return {state:'invalid'};
  const optout = db.collection('org_phone_optouts').doc(digestPhone(phone));
  const reservation = credits.reservationRef(db,orgId,campaignId);
  const recipientBefore=await recipient.get();
  const appId=recipientBefore.exists?recipientBefore.data()?.appMessageId:null;
  if(appId&&!validId(appId))return {state:'uncertain'};
  const appRef=appId?db.collection('messages').doc(appId):null;
  const claim = await db.runTransaction(async tx => {
    const [c,r,p,o,budget,app] = await Promise.all([tx.get(campaign),tx.get(recipient),tx.get(contact),tx.get(optout),tx.get(reservation),appRef?tx.get(appRef):Promise.resolve(null)]);
    if (!c.exists || !r.exists || !p.exists) return {state:'missing'};
    const item=r.data();
    if (item.dispatchState === 'accepted') {
      if (item.allocatedCredits !== segments) throw Object.assign(new Error('Dispatch credit conflict'),{code:'DISPATCH_CONFLICT'});
      return {state:'accepted',providerMessageId:item.providerMessageId};
    }
    if (item.dispatchState === 'finished') return {state:'finished'};
    if (item.dispatchState === 'sending' || item.dispatchState === 'uncertain') return {state:'uncertain'};
    if (c.data().status !== 'sending' || item.status !== 'queued') return {state:'not_sendable'};
    if ((item.appMessageId||null)!==(appId||null)) return {state:'uncertain'};
    if (appId) {
      if (!app?.exists || app.data().orgId!==orgId || app.data().campaignId!==campaignId || app.data().receiverId!==item.appRecipientUid) return {state:'uncertain'};
      if (app.data().status==='seen') return {state:'read_in_app'};
    }
    if (p.data().phoneE164 !== phone || (item.preparedPhoneHash && item.preparedPhoneHash !== digestPhone(phone))) return {state:'changed'};
    if (p.data().optedOut === true || (o.exists && o.data().optedOut === true)) return {state:'opted_out'};
    const allocation = budget.exists ? budget.data() : null;
    const claimed = allocation?.claimed || 0;
    if (!allocation || allocation.status !== 'open' || allocation.orgId !== orgId || allocation.campaignId !== campaignId || !Number.isSafeInteger(allocation.remaining) || !Number.isSafeInteger(claimed) || claimed < 0 || allocation.remaining - claimed < segments) return {state:'insufficient_reservation'};
    tx.update(reservation,{claimed:claimed+segments,updatedAt:new Date().toISOString()});
    tx.update(recipient,{dispatchState:'sending',allocatedCredits:segments,updatedAt:new Date().toISOString()});
    return {state:'claimed'};
  });
  if (!['claimed','accepted'].includes(claim.state)) return claim;
  if (claim.state === 'claimed') {
    let result;
    try { result=await sendOnce({to:phone,body:message,clientRef:`${campaignId}:${contactId}`}); }
    catch (_) { result={ambiguous:true}; }
    if (!result || result.ambiguous || !result.providerMessageId) {
      await db.runTransaction(async tx => {
        const item=await tx.get(recipient);
        if (item.exists && item.data().dispatchState === 'sending') tx.update(recipient,{dispatchState:'uncertain',updatedAt:new Date().toISOString()});
      });
      return {state:'uncertain'};
    }
    const providerMessageId=String(result.providerMessageId);
    if(!providerMessageId||providerMessageId.length>500)throw Object.assign(new Error('Invalid provider message reference'),{code:'DISPATCH_CONFLICT'});
    const mapRef=db.collection('org_sms_delivery_map').doc(crypto.createHash('sha256').update(providerMessageId).digest('hex'));
    await db.runTransaction(async tx => {
      const [item,mapping]=await Promise.all([tx.get(recipient),tx.get(mapRef)]);
      if (!item.exists || item.data().dispatchState !== 'sending') throw Object.assign(new Error('Dispatch state conflict'),{code:'DISPATCH_CONFLICT'});
      if(mapping.exists){const m=mapping.data();if(m.orgId!==orgId||m.campaignId!==campaignId||m.contactId!==contactId||m.providerMessageId!==providerMessageId)throw Object.assign(new Error('Provider reference conflict'),{code:'PROVIDER_ID_CONFLICT'});}
      else tx.create(mapRef,{orgId,campaignId,contactId,providerMessageId,createdAt:new Date().toISOString()});
      tx.update(recipient,{dispatchState:'accepted',providerMessageId,updatedAt:new Date().toISOString()});
    });
  }
  // Capture has its own deterministic ledger key. Re-running after a crash
  // between capture and finalization cannot charge the recipient twice.
  await credits.capture(db,{orgId,campaignId,recipientId:contactId,credits:segments,requireClaimed:true});
  await db.runTransaction(async tx => {
    const item=await tx.get(recipient);
    if (item.exists && item.data().dispatchState === 'accepted') tx.update(recipient,{dispatchState:'finished',status:'sent',channelUsed:'sms',updatedAt:new Date().toISOString()});
  });
  return {state:'sent'};
}
module.exports = {dispatchSms,digestPhone};
