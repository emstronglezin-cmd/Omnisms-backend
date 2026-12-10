'use strict';
/** Transactional organization in-app message creation. The push is best effort;
 * no retry is attempted after an ambiguous push result. Not mounted on worker.
 */
const crypto=require('crypto');
const {firestore}=require('firebase-admin');
const {digestPhone}=require('./orgCampaignDispatch');
const valid=x=>typeof x==='string'&&x.length>0&&x.length<=500&&!x.includes('/');
const messageId=(orgId,campaignId,contactId)=>'org-'+crypto.createHash('sha256').update(JSON.stringify([orgId,campaignId,contactId])).digest('hex');
function fallbackMinutes(raw=process.env.CAMPAIGN_APP_FALLBACK_MINUTES){
 if(raw===undefined||raw==='')return 30;
 const n=Number(raw);if(!Number.isSafeInteger(n)||n<1||n>1440)throw Object.assign(new Error('Invalid fallback period'),{code:'INVALID_FALLBACK_PERIOD'});return n;
}
async function deliverApp({db,orgId,campaignId,contactId,message,sendPush,now=Date.now(),minutes=fallbackMinutes()}){
 if(![orgId,campaignId,contactId].every(valid)||typeof message!=='string'||!message.trim()||message.length>10000||typeof sendPush!=='function'||!Number.isSafeInteger(now)||now<0||!Number.isSafeInteger(minutes)||minutes<1||minutes>1440||!Number.isSafeInteger(now+minutes*60000))throw Object.assign(new Error('Invalid app delivery'),{code:'INVALID_DELIVERY'});
 const org=db.collection('organizations').doc(orgId),campaign=org.collection('campaigns').doc(campaignId),contact=org.collection('contacts').doc(contactId),recipient=campaign.collection('recipients').doc(contactId);
 const before=await contact.get(),initial=before.exists?before.data():null;
 if(!initial||!valid(initial.linkedUserUid)||typeof initial.phoneE164!=='string'||!/^\+[1-9]\d{6,14}$/.test(initial.phoneE164))return{state:'unlinked'};
 const uid=initial.linkedUserUid,phone=initial.phoneE164,user=db.collection('users').doc(uid),stop=db.collection('org_phone_optouts').doc(digestPhone(phone));
 const id=messageId(orgId,campaignId,contactId),appMessage=db.collection('messages').doc(id);
 const result=await db.runTransaction(async tx=>{
  const [o,c,p,r,u,s,m]=await Promise.all([tx.get(org),tx.get(campaign),tx.get(contact),tx.get(recipient),tx.get(user),tx.get(stop),tx.get(appMessage)]);
  if(!o.exists||!c.exists||!p.exists||!r.exists||!u.exists)return{state:'missing'};
  const camp=c.data(),entry=r.data(),person=p.data(),account=u.data();
  if(camp.status!=='sending'||!['app_then_sms','app_only'].includes(camp.channelPolicy)||entry.status!=='queued')return{state:'not_sendable'};
  if(person.linkedUserUid!==uid||person.phoneE164!==phone||(entry.preparedPhoneHash&&entry.preparedPhoneHash!==digestPhone(phone))||account.deleted===true||account.phoneVerified!==true||account.phone!==phone)return{state:'unlinked'};
  if(person.optedOut===true||(s.exists&&s.data().optedOut===true))return{state:'opted_out'};
  if(!valid(camp.createdBy))return{state:'missing_sender'};
  if(m.exists||entry.appMessageId){
   if(!m.exists||entry.appMessageId!==id||m.data().receiverId!==uid||m.data().orgId!==orgId||m.data().campaignId!==campaignId)return{state:'conflict'};
   return{state:'already_sent',messageId:id,fallbackAt:entry.fallbackAt};
  }
  const sentApp=camp.counts?.sentApp??0;if(!Number.isSafeInteger(sentApp)||sentApp<0||!Number.isSafeInteger(sentApp+1))throw Object.assign(new Error('Invalid campaign counters'),{code:'INVALID_COUNTERS'});
  const at=new Date(now).toISOString(),fallbackAt=now+minutes*60000,conversationId=[camp.createdBy,uid].sort().join('-');
  tx.create(appMessage,{senderId:camp.createdBy,receiverId:uid,conversationId,content:message,type:'text',channel:'app',senderName:String(o.data().name||'Organisation').slice(0,200),status:'pending',reactions:[],orgId,campaignId,createdAt:at,updatedAt:at});
  tx.update(recipient,{appMessageId:id,appRecipientUid:uid,appState:'sent',appSentAt:at,fallbackAt,updatedAt:at});
  tx.update(campaign,{'counts.sentApp':firestore.FieldValue.increment(1),updatedAt:at});
  return{state:'sent',messageId:id,uid,conversationId,fallbackAt};
 });
 if(result.state==='sent'){
  // Creation is the claim: a replay does not send a second push. A crash
  // between commit and push can lose the push, never the persisted message.
  try{await sendPush(result.uid,{title:'OmniSMS',body:message.slice(0,120),data:{type:'new_message',messageId:id,conversationId:result.conversationId,channel:'app'}});}catch(_){}
 }
 return result;
}
module.exports={deliverApp,messageId,fallbackMinutes};
