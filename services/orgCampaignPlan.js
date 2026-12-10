'use strict';
/** Build a bounded, deterministic campaign snapshot before reserving credits.
 * This function has no writes or delivery side effects. Publication and
 * reservation must be done transactionally against this snapshot.
 */
const {resolveContacts}=require('./orgListResolver');
const {renderBody,segmentsForText}=require('./orgCampaignEstimate');
const {digestPhone}=require('./orgCampaignDispatch');
const {normalizePhone}=require('./orgContactImport');
const validId=x=>typeof x==='string'&&x.length>0&&x.length<=500&&!x.includes('/');
const error=code=>Object.assign(new Error('Campaign plan unavailable'),{code});
async function buildCampaignPlan(db,orgRef,{body,listIds,channelPolicy}){
 if(!db||!orgRef||typeof body!=='string'||!body.trim()||body.length>10000||!Array.isArray(listIds)||!listIds.length||listIds.length>50||!listIds.every(validId)||new Set(listIds).size!==listIds.length||!['sms_only','app_only','app_then_sms'].includes(channelPolicy))throw error('INVALID_SELECTION');
 const lists=await db.getAll(...listIds.map(id=>orgRef.collection('lists').doc(id)));
 if(lists.some(s=>!s.exists))throw error('LIST_NOT_FOUND');
 const groups=await Promise.all(lists.map(s=>resolveContacts(db,orgRef,s.data())));
 const unique=new Map();let invalid=0;
 for(const contact of groups.flat()){
  if(!contact||!validId(contact.id)||typeof contact.phoneE164!=='string'||normalizePhone(contact.phoneE164)!==contact.phoneE164){invalid++;continue;}
  const old=unique.get(contact.phoneE164);
  // STOP wins over a duplicate active contact, irrespective of list ordering.
  if(!old||contact.optedOut===true||(old.optedOut!==true&&contact.id<old.id))unique.set(contact.phoneE164,contact);
  if(unique.size>5000)throw error('LIST_TOO_LARGE');
 }
 const contacts=[...unique.values()].sort((a,b)=>a.id.localeCompare(b.id));
 const recipients=[];let optedOut=0,worstCaseCredits=0,probableCredits=0;
 for(let offset=0;offset<contacts.length;offset+=200){
  const group=contacts.slice(offset,offset+200),stops=await db.getAll(...group.map(c=>db.collection('org_phone_optouts').doc(digestPhone(c.phoneE164))));
  for(let i=0;i<group.length;i++){
   const c=group[i];if(c.optedOut===true||(stops[i].exists&&stops[i].data().optedOut===true)){optedOut++;continue;}
   const message=renderBody(body,c),segments=segmentsForText(message).segments;
   if(!message.trim()||message.length>10000||!Number.isSafeInteger(segments)||segments<1){invalid++;continue;}
   if(channelPolicy!=='app_only')worstCaseCredits+=segments;
   if(channelPolicy==='sms_only'||(channelPolicy==='app_then_sms'&&!c.linkedUserUid))probableCredits+=segments;
   if(!Number.isSafeInteger(worstCaseCredits)||!Number.isSafeInteger(probableCredits))throw error('INVALID_CREDITS');
   recipients.push({contactId:c.id,preparedPhoneHash:digestPhone(c.phoneE164),preparedMessage:message,preparedSegments:segments});
  }
 }
 return{recipients,optedOut,invalid,worstCaseCredits,probableCredits,listContents:lists.map(s=>JSON.stringify(s.data()))};
}
module.exports={buildCampaignPlan};
