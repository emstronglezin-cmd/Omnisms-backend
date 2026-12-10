'use strict';
/** Isolated STOP primitives. Not wired to inbound webhooks or SMS replies. */
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const { firestore } = require('firebase-admin');
const { digestPhone } = require('./orgCampaignDispatch');

function isStop(text) {
  return typeof text === 'string' && ['STOP','ARRET'].includes(text.trim().normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase());
}
function validPhone(phone) {
  if (typeof phone !== 'string' || !/^\+[1-9]\d{6,14}$/.test(phone)) return false;
  try { const p=parsePhoneNumberFromString(phone); return !!p && p.isValid() && p.number === phone; } catch (_) { return false; }
}
/**
 * First persist a global marker used by the dispatch guard, then propagate to
 * contacts in bounded Firestore batches. Propagation can be retried safely.
 * Other collections named contacts must never be mutated.
 */
async function markOptOut(db, phone) {
  if (!validPhone(phone)) throw Object.assign(new Error('Invalid phone'),{code:'INVALID_PHONE'});
  const hash=digestPhone(phone), now=new Date().toISOString();
  await db.collection('org_phone_optouts').doc(hash).set({optedOut:true,phoneHash:hash,updatedAt:now},{merge:true});
  let cursor=null, updated=0;
  do {
    let query=db.collectionGroup('contacts').where('phoneE164','==',phone).orderBy(firestore.FieldPath.documentId()).limit(400);
    if(cursor) query=query.startAfter(cursor);
    const snap=await query.get();
    if (!snap.docs.length) break;
    const targets=snap.docs.filter(d => /^organizations\/[^/]+\/contacts\/[^/]+$/.test(d.ref.path) && d.data().optedOut !== true);
    if (targets.length) {
      const batch=db.batch();
      for (const d of targets) batch.update(d.ref,{optedOut:true,optedOutAt:now});
      await batch.commit(); updated+=targets.length;
    }
    cursor=snap.docs.length===400?snap.docs[snap.docs.length-1]:null;
  } while(cursor);
  return {updated};
}
module.exports={isStop,markOptOut};
