'use strict';
/** Transactional recipient accounting, to be connected to the campaign worker.
 * Does not send messages, perform credit capture, or handle provider DLRs.
 */
const {firestore}=require('firebase-admin');
const validId=x=>typeof x==='string'&&x.length>0&&x.length<=500&&!x.includes('/');
const counterFor=Object.freeze({sent:'sentSms',failed:'failed',skipped_optout:'optedOut',skipped_invalid:'invalid',app_read:null});
async function finalizeRecipient(db,{orgId,campaignId,contactId,status}){
 if(![orgId,campaignId,contactId].every(validId)||!Object.hasOwn(counterFor,status))throw Object.assign(new Error('Invalid recipient outcome'),{code:'INVALID_OUTCOME'});
 const campaign=db.collection('organizations').doc(orgId).collection('campaigns').doc(campaignId);
 const recipient=campaign.collection('recipients').doc(contactId);
 const before=status==='app_read'?await recipient.get():null;
 const appId=before?.exists?before.data()?.appMessageId:null;
 if(status==='app_read'&&!validId(appId))return{updated:false,reason:'MISSING_APP_MESSAGE'};
 const appRef=appId?db.collection('messages').doc(appId):null;
 return db.runTransaction(async tx=>{
  const [c,r,app]=await Promise.all([tx.get(campaign),tx.get(recipient),appRef?tx.get(appRef):Promise.resolve(null)]);
  if(!c.exists||!r.exists)return{updated:false,reason:'NOT_FOUND'};
  const camp=c.data(),item=r.data();
  if(item.countedOutcome){
   if(item.countedOutcome!==status)throw Object.assign(new Error('Conflicting recipient outcome'),{code:'OUTCOME_CONFLICT'});
   return{updated:false,reason:'ALREADY_COUNTED',campaignStatus:camp.status};
  }
  if(camp.status!=='sending')return{updated:false,reason:'NOT_SENDING'};
  if(status==='sent'&&(item.status!=='sent'||item.dispatchState!=='finished'||!item.providerMessageId))throw Object.assign(new Error('Unconfirmed dispatch'),{code:'DISPATCH_NOT_FINAL'});
  if(status!=='sent'&&(item.status!=='queued'||['sending','accepted','uncertain','finished'].includes(item.dispatchState)))throw Object.assign(new Error('Ambiguous dispatch'),{code:'DISPATCH_NOT_FINAL'});
  if(status==='app_read'){
   if(item.appMessageId!==appId||item.appState!=='sent'||!app?.exists||app.data().orgId!==orgId||app.data().campaignId!==campaignId||app.data().receiverId!==item.appRecipientUid)return{updated:false,reason:'APP_MESSAGE_CONFLICT'};
   if(camp.channelPolicy!=='app_only'&&app.data().status!=='seen')return{updated:false,reason:'APP_NOT_READ'};
  }
  const counts=camp.counts||{},queued=counts.queued,failed=counts.failed??0,current=counterFor[status]?(counts[counterFor[status]]??0):0;
  if(!Number.isSafeInteger(queued)||queued<1||!Number.isSafeInteger(current)||current<0||!Number.isSafeInteger(current+1)||!Number.isSafeInteger(failed)||failed<0)throw Object.assign(new Error('Invalid campaign counters'),{code:'INVALID_COUNTERS'});
  const now=new Date().toISOString(),last=queued===1;
  const patch={'counts.queued':firestore.FieldValue.increment(-1),updatedAt:now};
  if(counterFor[status])patch[`counts.${counterFor[status]}`]=firestore.FieldValue.increment(1);
  if(last){patch.status=(failed+(status==='failed'?1:0)>0)?'failed':'done';patch.finishedAt=now;}
  tx.update(recipient,{status:status==='app_read'?'sent':status,countedOutcome:status,countedAt:now,updatedAt:now});
  tx.update(campaign,patch);
  return{updated:true,campaignStatus:last?patch.status:'sending'};
 });
}
module.exports={finalizeRecipient};
