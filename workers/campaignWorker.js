'use strict';
/** Campaign queue adapter. Do not register in production until preparation,
 * cancellation and reconciliation have passed end-to-end verification.
 * The outbox is persisted before handing a job to BullMQ or the inline runner.
 */
const crypto=require('crypto');
const queueService=require('../services/queueService');
const outbox=require('../services/orgCampaignOutbox');
const throttle=require('../services/orgSmsThrottle');
const {processTask}=require('../services/orgCampaignWorker');
const {dispatchSms}=require('../services/orgCampaignDispatch');
const {finalizeRecipient}=require('../services/orgCampaignCounters');
const {createProvider}=require('../services/sms');
const credits=require('../services/orgCreditsLedger');
const {deliverApp}=require('../services/orgAppDelivery');
const pushService=require('../services/pushService');
const simGuard=require('../services/simGuard');
const gatewayPool=require('../services/gatewayPool');
const {logger}=require('../middleware/logger');
const NAME='org-campaign-send';
function validIds(x){return x&&['orgId','campaignId','contactId'].every(k=>typeof x[k]==='string'&&x[k].length>0&&x[k].length<=500&&!x[k].includes('/'));}
function createCampaignWorker({db,queue=queueService,provider=createProvider(),sendPush=pushService.sendPushToUser,clock=()=>Date.now(),instanceId=crypto.randomUUID()}={}){
 if(!db||typeof queue.addJob!=='function'||typeof queue.createWorker!=='function'||!provider||typeof provider.send!=='function'||typeof sendPush!=='function')throw new TypeError('Invalid campaign worker configuration');
 async function loadPrepared(_db,ids){
  const campaign=db.collection('organizations').doc(ids.orgId).collection('campaigns').doc(ids.campaignId),ref=campaign.collection('recipients').doc(ids.contactId);
  const [doc,camp]=await Promise.all([ref.get(),campaign.get()]);if(!doc.exists||!camp.exists)return null;
  const data=doc.data();return {message:data.preparedMessage,segments:data.preparedSegments,phoneHash:data.preparedPhoneHash,channelPolicy:camp.data().channelPolicy,campaignStatus:camp.data().status};
 }
 // Campagne fermée : le destinataire encore « queued » passe à « cancelled »
 // (compté dans counts.cancelled au moment de l'annulation — pas de contre).
 async function finalizeCancelledRecipient(_db,x){
  const ref=db.collection('organizations').doc(x.orgId).collection('campaigns').doc(x.campaignId).collection('recipients').doc(x.contactId);
  await db.runTransaction(async tx=>{const s=await tx.get(ref);if(s.exists&&(s.data()||{}).status==='queued')tx.update(ref,{status:'cancelled',updatedAt:new Date().toISOString()});});
 }
 async function process(job){
  const ids=job?.data;if(!validIds(ids))throw Object.assign(new Error('Invalid task references'),{code:'INVALID_REFERENCE'});
  // Envoi SMS : via le POOL multi-SIM (rotation, failover, anti-blocage) quand
 // GATEWAY_POOL_ENABLED=true — sinon le provider mono-appareil historique.
 // Un résultat ambigu (timeout/5xx) interrompt le failover (anti-doublon) et
 // remonte en réconciliation ; les échecs francs basculent sur la SIM suivante.
 async function sendOnceViaProvider(message){
  if(!gatewayPool.isEnabled())return provider.send(message);
  const outcome=await gatewayPool.sendViaPool({db,payload:{to:message.to,text:message.body,messageId:message.clientRef},
   send:async(dev,payload)=>{
    const r=await provider.send({to:payload.to,body:payload.text,clientRef:payload.messageId,deviceId:dev.id});
    if(r&&r.providerMessageId)return{success:true,providerMessageId:r.providerMessageId};
    return{success:false,ambiguous:!!(r&&r.ambiguous),stopPool:!!(r&&r.ambiguous),error:(r&&r.code)||'SEND_FAILED'};
   }});
  if(outcome.success&&outcome.result&&outcome.result.providerMessageId)return{providerMessageId:outcome.result.providerMessageId,deviceId:outcome.deviceId};
  return{ambiguous:true};
 }
 return processTask({db,ids,workerId:instanceId,outbox,throttle:simGuard.composeThrottle(throttle),loadPrepared,now:clock,
   dispatch:input=>dispatchSms({...input,sendOnce:sendOnceViaProvider}),finalize:finalizeRecipient,
   finalizeCancelled:finalizeCancelledRecipient,
   deliverInApp:input=>deliverApp({...input,sendPush}),
   readApp:async(_db,x)=>{const snap=await db.collection('messages').doc(x.messageId).get();if(!snap.exists||snap.data().orgId!==x.orgId||snap.data().campaignId!==x.campaignId)throw Error('App message mismatch');return snap.data().status==='seen';},
   completeCampaign:async(_db,x)=>{const snap=await db.collection('organizations').doc(x.orgId).collection('campaigns').doc(x.campaignId).get();if(!snap.exists)throw Error('Campaign missing');if(snap.data().channelPolicy==='app_only')return;return credits.close(db,x);}});
 }
 let recoveryTimer=null,recoveryBusy=false,worker=null,started=false;
 async function recoveryTick(){
  if(recoveryBusy)return;
  recoveryBusy=true;
  try{await recoverDue();}catch(err){logger.warn('[OrgCampaign] Recovery unavailable',{code:err.code||'RECOVERY_FAILED'});}finally{recoveryBusy=false;}
 }
 function start(){
  if(started)return worker;
  // Keep the fallback available if Redis fails after worker startup.
  if(typeof queue.registerInlineHandler==='function')queue.registerInlineHandler(NAME,process);
  worker=queue.createWorker(NAME,process,1);started=true;
  recoveryTimer=setInterval(recoveryTick,30000);recoveryTimer.unref?.();
  setImmediate(recoveryTick).unref?.();
  return worker;
 }
 function stopRecovery(){if(recoveryTimer)clearInterval(recoveryTimer);recoveryTimer=null;}
 async function schedule(ids,{availableAt=clock()}={}){
  if(!validIds(ids))throw Object.assign(new Error('Invalid task references'),{code:'INVALID_REFERENCE'});
  const clean={orgId:ids.orgId,campaignId:ids.campaignId,contactId:ids.contactId};
  const item=await outbox.enqueue(db,clean,{availableAt});
  // Multiple wake-ups are safe: the Firestore outbox lease is authoritative.
  const delivery=await queue.addJob(NAME,clean,{jobId:'org-'+crypto.randomUUID(),attempts:1,delay:Math.max(0,availableAt-clock()),removeOnComplete:true});
  return {outboxId:item.id,queued:delivery.queued===true,inline:delivery.inline===true,error:delivery.error||null};
 }
 async function recoverDue({limit=50}={}){
  if(!Number.isSafeInteger(limit)||limit<1||limit>200)throw new TypeError('Invalid recovery limit');
  const time=clock(),collection=db.collection('org_campaign_outbox');
  // Requêtes mono-champ (index automatique) + filtrage mémoire : la découverte
  // fonctionne même sans les index composites (status+time) non déployés.
  const [pending,leased]=await Promise.all([
   collection.where('status','==','pending').limit(limit).get(),
   collection.where('status','==','leased').limit(limit).get(),
  ]);
  const duePending=pending.docs.filter(d=>{const v=d.data()||{};return Number.isSafeInteger(v.availableAt)&&v.availableAt<=time;});
  const dueExpired=leased.docs.filter(d=>{const v=d.data()||{};return Number.isSafeInteger(v.leaseUntil)&&v.leaseUntil<=time;});
  let queued=0;
  for(const doc of [...duePending,...dueExpired]){
   const item=doc.data();if(!validIds(item)||doc.id!==outbox.idFor(item.orgId,item.campaignId,item.contactId))continue;
   const ids={orgId:item.orgId,campaignId:item.campaignId,contactId:item.contactId};
   // Never put private recipient content or numbers in Redis job payloads.
   const delivery=await queue.addJob(NAME,ids,{jobId:'org-'+crypto.randomUUID(),attempts:1,removeOnComplete:true});
   if(delivery.queued||delivery.inline)queued++;
  }
  return {discovered:duePending.length+dueExpired.length,queued};
 }
 return {start,stopRecovery,process,schedule,recoverDue};
}
module.exports={NAME,createCampaignWorker};
