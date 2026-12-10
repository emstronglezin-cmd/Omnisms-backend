'use strict';
/** Organization STOP handler. Only invoke after authenticating the webhook.
 * Confirmation is at-most-once, not exactly-once: an ambiguous send or crash
 * after the claim needs operator reconciliation and is never blindly retried.
 */
const {normalizePhone}=require('./orgContactImport');
const optout=require('./orgOptOut');
const {digestPhone}=require('./orgCampaignDispatch');
const DEFAULT_TEXT='Vous êtes désinscrit des messages des organisations OmniSMS.';
async function handleStop({db,from,text,provider,throttle,markOptOut=optout.markOptOut,now=()=>Date.now()}){
 if(!optout.isStop(text))return{handled:false};
 const phone=normalizePhone(from);if(!phone)throw Object.assign(new Error('Invalid inbound number'),{code:'INVALID_PHONE'});
 if(!db||!provider||typeof provider.send!=='function'||!throttle||typeof throttle.reserveSlot!=='function'||typeof markOptOut!=='function')throw new TypeError('Invalid STOP configuration');
 // Persist the global marker before attempting the confirmation.
 await markOptOut(db,phone);
 const hash=digestPhone(phone),ref=db.collection('org_stop_confirmations').doc(hash),existing=await ref.get();
 if(existing.exists)return{handled:true,confirmation:existing.data().status||'unknown',alreadyHandled:true};
 const slot=await throttle.reserveSlot(db,{now:now()});
 if(!slot.allowed)throw Object.assign(new Error('Confirmation delayed'),{code:'STOP_THROTTLED',retryAfterMs:slot.retryAfterMs});
 const claimed=await db.runTransaction(async tx=>{
  const snap=await tx.get(ref);if(snap.exists)return false;
  tx.create(ref,{phoneHash:hash,status:'sending',createdAt:new Date(now()).toISOString()});return true;
 });
 if(!claimed)return{handled:true,confirmation:'already_claimed',alreadyHandled:true};
 let result;try{result=await provider.send({to:phone,body:DEFAULT_TEXT,clientRef:'org-stop-'+hash});}catch(_){result={ambiguous:true};}
 const status=result?.ambiguous!==true&&typeof result?.providerMessageId==='string'&&result.providerMessageId?'accepted':'uncertain';
 await db.runTransaction(async tx=>{const snap=await tx.get(ref);if(snap.exists&&snap.data().status==='sending')tx.update(ref,{status,updatedAt:new Date(now()).toISOString()});});
 return{handled:true,confirmation:status,alreadyHandled:false};
}
module.exports={handleStop};
