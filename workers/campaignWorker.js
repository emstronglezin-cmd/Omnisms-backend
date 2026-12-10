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
const {logger}=require('../middleware/logger');
const NAME='org-campaign-send';
function validIds(x){return x&&['orgId','campaignId','contactId'].every(k=>typeof x[k]==='string'&&x[k].length>0&&x[k].length<=500&&!x[k].includes('/'));}
function createCampaignWorker({db,queue=queueService,provider=createProvider(),clock=()=>Date.now(),instanceId=crypto.randomUUID()}={}){
 if(!db||typeof queue.addJob!=='function'||typeof queue.createWorker!=='function'||!provider||typeof provider.send!=='function')throw new TypeError('Invalid campaign worker configuration');
 async function loadPrepared(_db,ids){
  const ref=db.collection('organizations').doc(ids.orgId).collection('campaigns').doc(ids.campaignId).collection('recipients').doc(ids.contactId);
  const doc=await ref.get();if(!doc.exists)return null;
  const data=doc.data();return {message:data.preparedMessage,segments:data.preparedSegments};
 }
 async function process(job){
  const ids=job?.data;if(!validIds(ids))throw Object.assign(new Error('Invalid task references'),{code:'INVALID_REFERENCE'});
  return processTask({db,ids,workerId:instanceId,outbox,throttle,loadPrepared,now:clock,
   dispatch:input=>dispatchSms({...input,sendOnce:message=>provider.send(message)}),finalize:finalizeRecipient,completeCampaign:credits.close});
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
  const [pending,expired]=await Promise.all([
   collection.where('status','==','pending').where('availableAt','<=',time).orderBy('availableAt').limit(limit).get(),
   collection.where('status','==','leased').where('leaseUntil','<=',time).orderBy('leaseUntil').limit(limit).get(),
  ]);
  let queued=0;
  for(const doc of [...pending.docs,...expired.docs]){
   const item=doc.data();if(!validIds(item)||doc.id!==outbox.idFor(item.orgId,item.campaignId,item.contactId))continue;
   const ids={orgId:item.orgId,campaignId:item.campaignId,contactId:item.contactId};
   // Never put private recipient content or numbers in Redis job payloads.
   const delivery=await queue.addJob(NAME,ids,{jobId:'org-'+crypto.randomUUID(),attempts:1,removeOnComplete:true});
   if(delivery.queued||delivery.inline)queued++;
  }
  return {discovered:pending.docs.length+expired.docs.length,queued};
 }
 return {start,stopRecovery,process,schedule,recoverDue};
}
module.exports={NAME,createCampaignWorker};
