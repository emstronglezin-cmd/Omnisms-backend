'use strict';
/** Experimental receipt state transition; not exposed to HTTP.
 * Callers must authenticate the provider and resolve IDs from a trusted
 * server-side gateway-message mapping before calling this function.
 * Does not yet update campaign counters and is not ready for production.
 */
const safe=s=>typeof s==='string'&&s.length>0&&s.length<=500&&!s.includes('/');
async function applyDeliveryReceipt(db,{orgId,campaignId,contactId,providerMessageId,state}) {
 if(![orgId,campaignId,contactId,providerMessageId].every(safe)||!['delivered','failed'].includes(state))throw Object.assign(new Error('Invalid receipt'),{code:'INVALID_RECEIPT'});
 const ref=db.collection('organizations').doc(orgId).collection('campaigns').doc(campaignId).collection('recipients').doc(contactId);
 return db.runTransaction(async tx=>{
  const snap=await tx.get(ref);if(!snap.exists)return{updated:false,reason:'NOT_FOUND'};
  const recipient=snap.data();
  if(recipient.providerMessageId!==providerMessageId)return{updated:false,reason:'MESSAGE_MISMATCH'};
  if(recipient.status===state)return{updated:false,reason:'DUPLICATE'};
  if(['delivered','failed'].includes(recipient.status))return{updated:false,reason:'CONFLICTING_TERMINAL_STATE'};
  if(recipient.status!=='sent')return{updated:false,reason:'NOT_SENT'};
  tx.update(ref,{status:state,deliveryUpdatedAt:new Date().toISOString()});
  return{updated:true,status:state};
 });
}
module.exports={applyDeliveryReceipt};

/** Authenticated caller must supply only the provider ID and status. Tenant
 * references are read from the server-created mapping, never from the webhook. */
async function applyReceiptByProviderId(db,{providerMessageId,state}) {
 const crypto=require('crypto'),{firestore}=require('firebase-admin');
 if(typeof providerMessageId!=='string'||!providerMessageId||providerMessageId.length>500||!['delivered','failed'].includes(state))throw Object.assign(new Error('Invalid receipt'),{code:'INVALID_RECEIPT'});
 const mapRef=db.collection('org_sms_delivery_map').doc(crypto.createHash('sha256').update(providerMessageId).digest('hex'));
 return db.runTransaction(async tx=>{
  const map=await tx.get(mapRef);if(!map.exists)return{updated:false,reason:'NOT_FOUND'};
  const v=map.data();if(![v.orgId,v.campaignId,v.contactId].every(safe)||v.providerMessageId!==providerMessageId)throw Object.assign(new Error('Invalid mapping'),{code:'INVALID_MAPPING'});
  const campaign=db.collection('organizations').doc(v.orgId).collection('campaigns').doc(v.campaignId),recipient=campaign.collection('recipients').doc(v.contactId);
  const [c,r]=await Promise.all([tx.get(campaign),tx.get(recipient)]);
  if(!c.exists||!r.exists)return{updated:false,reason:'NOT_FOUND'};
  const item=r.data(),camp=c.data();
  if(item.providerMessageId!==providerMessageId)return{updated:false,reason:'MESSAGE_MISMATCH'};
  if(item.status===state)return{updated:false,reason:'DUPLICATE'};
  if(['delivered','failed'].includes(item.status))return{updated:false,reason:'CONFLICTING_TERMINAL_STATE'};
  // Delivery may race the dispatch/credit-finalization transaction. Ask the
  // sender to retry instead of acknowledging and losing the early receipt.
  if(item.status!=='sent'||item.countedOutcome!=='sent')return{updated:false,reason:'NOT_READY'};
  const field=state==='delivered'?'delivered':'failed',current=camp.counts?.[field]??0;
  if(!Number.isSafeInteger(current)||current<0||!Number.isSafeInteger(current+1))throw Object.assign(new Error('Invalid counters'),{code:'INVALID_COUNTERS'});
  const now=new Date().toISOString();
  tx.update(recipient,{status:state,deliveryUpdatedAt:now});
  tx.update(campaign,{[`counts.${field}`]:firestore.FieldValue.increment(1),updatedAt:now});
  return{updated:true,status:state};
 });
}
module.exports.applyReceiptByProviderId=applyReceiptByProviderId;
