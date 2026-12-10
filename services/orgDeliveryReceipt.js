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
