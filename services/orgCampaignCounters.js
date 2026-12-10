'use strict';
/** Transactional recipient accounting, to be connected to the campaign worker.
 * Does not send messages, perform credit capture, or handle provider DLRs.
 */
const {firestore}=require('firebase-admin');
const validId=x=>typeof x==='string'&&x.length>0&&x.length<=500&&!x.includes('/');
const counterFor=Object.freeze({sent:'sentSms',failed:'failed',skipped_optout:'optedOut',skipped_invalid:'invalid'});
async function finalizeRecipient(db,{orgId,campaignId,contactId,status}){
 if(![orgId,campaignId,contactId].every(validId)||!Object.hasOwn(counterFor,status))throw Object.assign(new Error('Invalid recipient outcome'),{code:'INVALID_OUTCOME'});
 const campaign=db.collection('organizations').doc(orgId).collection('campaigns').doc(campaignId);
 const recipient=campaign.collection('recipients').doc(contactId);
 return db.runTransaction(async tx=>{
  const [c,r]=await Promise.all([tx.get(campaign),tx.get(recipient)]);
  if(!c.exists||!r.exists)return{updated:false,reason:'NOT_FOUND'};
  const camp=c.data(),item=r.data();
  if(item.countedOutcome){
   if(item.countedOutcome!==status)throw Object.assign(new Error('Conflicting recipient outcome'),{code:'OUTCOME_CONFLICT'});
   return{updated:false,reason:'ALREADY_COUNTED',campaignStatus:camp.status};
  }
  if(camp.status!=='sending')return{updated:false,reason:'NOT_SENDING'};
  if(status==='sent'&&(item.status!=='sent'||item.dispatchState!=='finished'||!item.providerMessageId))throw Object.assign(new Error('Unconfirmed dispatch'),{code:'DISPATCH_NOT_FINAL'});
  if(status!=='sent'&&(item.status!=='queued'||['sending','accepted','uncertain','finished'].includes(item.dispatchState)))throw Object.assign(new Error('Ambiguous dispatch'),{code:'DISPATCH_NOT_FINAL'});
  const counts=camp.counts||{},queued=counts.queued,failed=counts.failed??0,current=counts[counterFor[status]]??0;
  if(!Number.isSafeInteger(queued)||queued<1||!Number.isSafeInteger(current)||current<0||!Number.isSafeInteger(current+1)||!Number.isSafeInteger(failed)||failed<0)throw Object.assign(new Error('Invalid campaign counters'),{code:'INVALID_COUNTERS'});
  const now=new Date().toISOString(),last=queued===1;
  const patch={'counts.queued':firestore.FieldValue.increment(-1),[`counts.${counterFor[status]}`]:firestore.FieldValue.increment(1),updatedAt:now};
  if(last){patch.status=(failed+(status==='failed'?1:0)>0)?'failed':'done';patch.finishedAt=now;}
  tx.update(recipient,{status,countedOutcome:status,countedAt:now,updatedAt:now});
  tx.update(campaign,patch);
  return{updated:true,campaignStatus:last?patch.status:'sending'};
 });
}
module.exports={finalizeRecipient};
