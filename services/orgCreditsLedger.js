'use strict';
/**
 * Isolated organization credit accounting. Not wired to campaign sending yet.
 * All amounts are integer SMS credits. Reserve debits available balance;
 * capture consumes reserved credits; close returns the unused reservation.
 */
const crypto = require('crypto');
const digest = (...parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const safeId = id => typeof id === 'string' && id.length > 0 && id.length <= 500 && !id.includes('/');
function validateIds(orgId, campaignId) {
  if (!safeId(orgId) || !safeId(campaignId)) throw Object.assign(new Error('Invalid reference'), {code:'INVALID_REFERENCE'});
}
function validateAmount(n) {
  if (!Number.isSafeInteger(n) || n <= 0) throw Object.assign(new Error('Invalid credit amount'), {code:'INVALID_AMOUNT'});
}
function accountRefs(db, orgId, campaignId) {
  validateIds(orgId, campaignId);
  return { balance: db.collection('credit_balances').doc(`org:${orgId}`),
    reservation: db.collection('org_credit_reservations').doc(digest(orgId,campaignId)) };
}
function state(snapshot, orgId) {
  if (!snapshot.exists) return { available:0, reserved:0 };
  const value = snapshot.data();
  const reserved = value.reserved === undefined ? 0 : value.reserved;
  if (value.ownerType !== 'org' || value.ownerId !== orgId || !Number.isSafeInteger(value.balance) || !Number.isSafeInteger(reserved) || value.balance < 0 || reserved < 0)
    throw Object.assign(new Error('Account ownership or balance invalid'), {code:'ACCOUNT_CONFLICT'});
  return { available:value.balance, reserved };
}
function ledgerEntry(db, type, orgId, campaignId, extra = '') {
  return db.collection('credit_ledger').doc(`org-${digest(type,orgId,campaignId,extra)}`);
}
function record(orgId, type, delta, reference, balanceAfter, extra = {}) {
  return { ownerType:'org', ownerId:orgId, type, delta, reference, balanceAfter, createdAt:new Date().toISOString(), ...extra };
}
// Caller must read all Firestore documents before invoking this writer.
function reserveInTransaction(db,tx,{orgId,campaignId,credits},account,reservation) {
  validateAmount(credits);
  const refs=accountRefs(db,orgId,campaignId),entry=ledgerEntry(db,'RESERVATION',orgId,campaignId);
  const current=state(account,orgId);
  if(reservation.exists){
    const r=reservation.data();
    if(r.orgId!==orgId||r.campaignId!==campaignId||r.total!==credits||r.status!=='open')throw Object.assign(new Error('Reservation conflict'),{code:'RESERVATION_CONFLICT'});
    return {alreadyDone:true,available:current.available};
  }
  if(current.available<credits)throw Object.assign(new Error('Insufficient credits'),{code:'INSUFFICIENT_CREDITS'});
  if(!Number.isSafeInteger(current.reserved+credits))throw Object.assign(new Error('Credit overflow'),{code:'ACCOUNT_CONFLICT'});
  const next=current.available-credits,now=new Date().toISOString();
  tx.set(refs.balance,{ownerType:'org',ownerId:orgId,balance:next,reserved:current.reserved+credits,updatedAt:now},{merge:true});
  tx.create(refs.reservation,{orgId,campaignId,total:credits,remaining:credits,consumed:0,status:'open',createdAt:now,updatedAt:now});
  tx.create(entry,record(orgId,'RESERVATION',-credits,campaignId,next));
  return {alreadyDone:false,available:next};
}
async function reserve(db,{orgId,campaignId,credits}) {
  validateAmount(credits);
  const refs=accountRefs(db,orgId,campaignId);
  return db.runTransaction(async tx=>{
    const [account,reservation]=await Promise.all([tx.get(refs.balance),tx.get(refs.reservation)]);
    return reserveInTransaction(db,tx,{orgId,campaignId,credits},account,reservation);
  });
}
async function capture(db, {orgId,campaignId,recipientId,credits,requireClaimed = false}) {
  validateAmount(credits);
  if (!safeId(recipientId)) throw Object.assign(new Error('Invalid recipient'),{code:'INVALID_REFERENCE'});
  const refs=accountRefs(db,orgId,campaignId), entry=ledgerEntry(db,'CAPTURE',orgId,campaignId,recipientId);
  return db.runTransaction(async tx => {
    const [account,reservation,previous]=await Promise.all([tx.get(refs.balance),tx.get(refs.reservation),tx.get(entry)]);
    const current=state(account,orgId);
    if (previous.exists) {
      if (previous.data().credits!==credits) throw Object.assign(new Error('Capture conflict'),{code:'CAPTURE_CONFLICT'});
      return {alreadyDone:true};
    }
    if (!reservation.exists || !['open','cancelled'].includes(reservation.data().status) || (reservation.data().status==='cancelled' && requireClaimed !== true))
      throw Object.assign(new Error('Reservation unavailable'),{code:'RESERVATION_CLOSED'});
    const r=reservation.data();
    if (r.orgId!==orgId || r.campaignId!==campaignId || !Number.isSafeInteger(r.remaining) || !Number.isSafeInteger(r.consumed) || r.consumed < 0 || !Number.isSafeInteger(r.consumed + credits) || r.remaining<credits || current.reserved<credits)
      throw Object.assign(new Error('Reservation balance invalid'),{code:'RESERVATION_CONFLICT'});
    const claimed = r.claimed || 0;
    if (!Number.isSafeInteger(claimed) || claimed < 0 || (requireClaimed && claimed < credits) || (!requireClaimed && r.remaining - claimed < credits))
      throw Object.assign(new Error('Reserved allocation invalid'),{code:'RESERVATION_CONFLICT'});
    const now=new Date().toISOString();
    tx.update(refs.balance,{reserved:current.reserved-credits,updatedAt:now});
    tx.update(refs.reservation,{remaining:r.remaining-credits,claimed:requireClaimed ? claimed-credits : claimed,consumed:r.consumed+credits,updatedAt:now});
    tx.create(entry,record(orgId,'CAPTURE',0,campaignId,current.available,{recipientId,credits}));
    return {alreadyDone:false};
  });
}
async function close(db, {orgId,campaignId}) {
  const refs=accountRefs(db,orgId,campaignId), entry=ledgerEntry(db,'REFUND',orgId,campaignId);
  return db.runTransaction(async tx => {
    const [account,reservation]=await Promise.all([tx.get(refs.balance),tx.get(refs.reservation)]);
    const current=state(account,orgId);
    if (!reservation.exists) throw Object.assign(new Error('Reservation unavailable'),{code:'NO_RESERVATION'});
    const r=reservation.data();
    if (r.orgId!==orgId || r.campaignId!==campaignId) throw Object.assign(new Error('Reservation conflict'),{code:'RESERVATION_CONFLICT'});
    if (r.status==='closed') return {alreadyDone:true,refunded:0};
    if (r.claimed) throw Object.assign(new Error('Unresolved dispatches'),{code:'UNRESOLVED_DISPATCHES'});
    if (r.status!=='open' || !Number.isSafeInteger(r.remaining) || r.remaining<0 || current.reserved<r.remaining) throw Object.assign(new Error('Reservation invalid'),{code:'RESERVATION_CONFLICT'});
    if (!Number.isSafeInteger(current.available+r.remaining)) throw Object.assign(new Error('Credit overflow'),{code:'ACCOUNT_CONFLICT'});
    const now=new Date().toISOString(), next=current.available+r.remaining;
    tx.update(refs.balance,{balance:next,reserved:current.reserved-r.remaining,updatedAt:now});
    tx.update(refs.reservation,{status:'closed',remaining:0,refunded:r.remaining,updatedAt:now});
    tx.create(entry,record(orgId,'REFUND',r.remaining,campaignId,next));
    return {alreadyDone:false,refunded:r.remaining};
  });
}
function reservationRef(db, orgId, campaignId) { return accountRefs(db, orgId, campaignId).reservation; }
module.exports = {reserve,reserveInTransaction,capture,close,reservationRef};
