'use strict';
/** Atomic bounded campaign publication. No provider is called here.
 * All recipient and outbox records, reservation and campaign transition are
 * committed together. The worker discovers committed outbox tasks. */
const {buildCampaignPlan}=require('./orgCampaignPlan');
const {renderBody,segmentsForText}=require('./orgCampaignEstimate');
const {digestPhone}=require('./orgCampaignDispatch');
const outbox=require('./orgCampaignOutbox');
const credits=require('./orgCreditsLedger');
const fail=code=>Object.assign(new Error('Campaign publication refused'),{code});
const valid=x=>typeof x==='string'&&x.length>0&&x.length<=500&&!x.includes('/');
const stable=x=>JSON.stringify(x);
const MAX_ATOMIC_RECIPIENTS=150;
async function publishCampaign(db,{orgId,campaignId,actorUid}){
 if(!db||![orgId,campaignId,actorUid].every(valid))throw fail('INVALID_REFERENCE');
 const org=db.collection('organizations').doc(orgId),campaign=org.collection('campaigns').doc(campaignId),member=org.collection('members').doc(actorUid);
 const before=await campaign.get();if(!before.exists)throw fail('CAMPAIGN_NOT_FOUND');
 const draft=before.data();
 if(draft.status!=='draft'){
  // Authorization must be rechecked for idempotent requests as well.
  const m=await member.get();if(!m.exists||!['sender','admin','owner'].includes(m.data().role))throw fail('FORBIDDEN');
  if(['sending','done','failed'].includes(draft.status))return {alreadyDone:true,status:draft.status};
  throw fail('INVALID_CAMPAIGN_STATE');
 }
 const plan=await buildCampaignPlan(db,org,draft);
 if(!plan.recipients.length)throw fail('NO_ELIGIBLE_RECIPIENTS');
 if(plan.recipients.length>MAX_ATOMIC_RECIPIENTS)throw fail('ATOMIC_CAMPAIGN_LIMIT');
 const listRefs=draft.listIds.map(id=>org.collection('lists').doc(id));
 const listContent=plan.listContents;
 const account=db.collection('credit_balances').doc('org:'+orgId),reservation=credits.reservationRef(db,orgId,campaignId);
 const refs=plan.recipients.map(r=>({contact:org.collection('contacts').doc(r.contactId),stop:db.collection('org_phone_optouts').doc(r.preparedPhoneHash),recipient:campaign.collection('recipients').doc(r.contactId),task:db.collection('org_campaign_outbox').doc(outbox.idFor(orgId,campaignId,r.contactId))}));
 return db.runTransaction(async tx=>{
  // Firestore transactions require all reads before the first write.
  const [o,m,c,b,r,...rest]=await Promise.all([tx.get(org),tx.get(member),tx.get(campaign),tx.get(account),tx.get(reservation),...listRefs.map(x=>tx.get(x)),...refs.flatMap(x=>[tx.get(x.contact),tx.get(x.stop),tx.get(x.recipient),tx.get(x.task)])]);
  if(!o.exists||!m.exists||!['sender','admin','owner'].includes(m.data().role))throw fail('FORBIDDEN');
  if(!c.exists)throw fail('CAMPAIGN_NOT_FOUND');
  const current=c.data();
  if(['sending','done','failed'].includes(current.status))return{alreadyDone:true,status:current.status};
  if(current.status!=='draft'||current.body!==draft.body||current.channelPolicy!==draft.channelPolicy||stable(current.listIds)!==stable(draft.listIds))throw fail('CAMPAIGN_CHANGED');
  for(let i=0;i<listRefs.length;i++)if(!rest[i].exists||stable(rest[i].data())!==listContent[i])throw fail('LIST_CHANGED');
  let pos=listRefs.length;
  for(let i=0;i<refs.length;i++){
   const [contact,stop,recipient,task]=rest.slice(pos,pos+4);pos+=4;const item=plan.recipients[i];
   if(!contact.exists||recipient.exists||task.exists)throw fail('RECIPIENT_CHANGED');
   const p=contact.data();
   if(typeof p.phoneE164!=='string'||digestPhone(p.phoneE164)!==item.preparedPhoneHash||p.optedOut===true||(stop.exists&&stop.data().optedOut===true)||renderBody(current.body,p)!==item.preparedMessage||segmentsForText(item.preparedMessage).segments!==item.preparedSegments)throw fail('RECIPIENT_CHANGED');
  }
  // A draft cannot legitimately have any previous reservation: accepting one
  // could publish against partially consumed or orphaned credits.
  if(r.exists)throw fail('RESERVATION_CONFLICT');
  if(plan.worstCaseCredits>0)credits.reserveInTransaction(db,tx,{orgId,campaignId,credits:plan.worstCaseCredits},b,r);
  const now=new Date(),at=now.toISOString();
  plan.recipients.forEach((item,i)=>{
   tx.create(refs[i].recipient,{...item,status:'queued',createdAt:at,updatedAt:at});
   tx.create(refs[i].task,{orgId,campaignId,contactId:item.contactId,status:'pending',availableAt:now.getTime(),attempts:0,leaseOwner:null,leaseId:null,leaseUntil:0,createdAt:at});
  });
  tx.update(campaign,{status:'sending',counts:{total:plan.recipients.length,queued:plan.recipients.length,sentApp:0,sentSms:0,delivered:0,failed:0,optedOut:plan.optedOut,invalid:plan.invalid},estimatedCredits:plan.worstCaseCredits,startedAt:at,updatedAt:at});
  return {alreadyDone:false,status:'sending',recipients:plan.recipients.length,reservedCredits:plan.worstCaseCredits};
 });
}
module.exports={publishCampaign,MAX_ATOMIC_RECIPIENTS};
