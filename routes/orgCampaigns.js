'use strict';
// Isolated draft/estimate endpoints. No sending or scheduling is enabled here.
const express=require('express');
const {body,validationResult}=require('express-validator');
const db=require('../config/firebase');
const requireOrgRole=require('../middleware/requireOrgRole');
const {resolveContacts}=require('../services/orgListResolver');
const {estimate}=require('../services/orgCampaignEstimate');
const {digestPhone}=require('../services/orgCampaignDispatch');
const {logger}=require('../middleware/logger');
const router=express.Router({mergeParams:true});
const policies=['app_then_sms','sms_only','app_only'];
const validId=v=>typeof v==='string'&&v.length>0&&v.length<=500&&!v.includes('/');
const common=[body('body').isString().isLength({min:1,max:10000}).custom(v=>!!v.trim()),body('listIds').isArray({min:1,max:50}).bail().custom(v=>v.every(validId)&&new Set(v).size===v.length),body('channelPolicy').isIn(policies)];
const validate=(req,res,next)=>validationResult(req).isEmpty()?next():res.status(400).json({code:'INVALID_INPUT',message:'Données invalides.'});
const failure=(res,err)=>{if(['LIST_NOT_FOUND','LIST_TOO_LARGE','INVALID_SELECTION'].includes(err.code))return res.status(err.code==='LIST_NOT_FOUND'?404:400).json({code:err.code,message:'Liste inaccessible ou invalide.'});logger.error('[OrgCampaign] Échec',{error:err.code||'DATABASE_ERROR'});return res.status(503).json({code:'CAMPAIGN_UNAVAILABLE',message:'Service indisponible.'});};
async function estimateRequest(orgRef,bodyText,listIds,policy){
 const listSnaps=await db.getAll(...listIds.map(id=>orgRef.collection('lists').doc(id)));
 if(listSnaps.some(s=>!s.exists))throw Object.assign(new Error('List missing'),{code:'LIST_NOT_FOUND'});
 const groups=await Promise.all(listSnaps.map(s=>resolveContacts(db,orgRef,s.data())));
 const byPhone=new Map();
 for(const contact of groups.flat()){
  if(!contact.phoneE164)continue;
  const old=byPhone.get(contact.phoneE164);
  if(!old||contact.optedOut===true)byPhone.set(contact.phoneE164,contact);
 }
 const contacts=[...byPhone.values()];
 // Check the authoritative global STOP marker even when propagation into
 // contact documents is delayed. A failed lookup fails the estimate closed.
 for(let i=0;i<contacts.length;i+=200){
  const batch=contacts.slice(i,i+200);
  const stops=await db.getAll(...batch.map(c=>db.collection('org_phone_optouts').doc(digestPhone(c.phoneE164))));
  for(let j=0;j<batch.length;j++)if(stops[j].exists&&stops[j].data().optedOut===true)batch[j]={...batch[j],optedOut:true};
  for(let j=0;j<batch.length;j++)contacts[i+j]=batch[j];
 }
 return estimate({body:bodyText,contacts,channelPolicy:policy});
}
router.use(requireOrgRole(['sender']));
router.post('/estimate',common,validate,async(req,res)=>{
 try{return res.json(await estimateRequest(req.orgRef,req.body.body,req.body.listIds,req.body.channelPolicy));}catch(err){return failure(res,err);}
});
router.post('/',[body('title').isString().trim().isLength({min:1,max:200}),...common,body('scheduledAt').optional({nullable:true}).isISO8601()],validate,async(req,res)=>{
 if(req.body.scheduledAt)return res.status(503).json({code:'SCHEDULING_UNAVAILABLE',message:'Planification indisponible.'});
 try{
  const estimated=await estimateRequest(req.orgRef,req.body.body,req.body.listIds,req.body.channelPolicy);
  const ref=req.orgRef.collection('campaigns').doc(),balanceRef=db.collection('credit_balances').doc('org:'+req.org.id),limitRef=req.orgRef.collection('rate_limits').doc('campaigns');
  const now=new Date(),window=Math.floor(now.getTime()/3600000),timestamp=now.toISOString();
  const counts={total:estimated.uniqueRecipients,queued:0,sentApp:0,sentSms:0,delivered:0,failed:0,optedOut:estimated.optedOut};
  const campaign={title:req.body.title,body:req.body.body,listIds:req.body.listIds,channelPolicy:req.body.channelPolicy,scheduledAt:null,status:'draft',counts,estimatedCredits:estimated.worstCaseCredits,consumedCredits:0,createdBy:req.user.uid,createdAt:timestamp,updatedAt:timestamp};
  const outcome=await db.runTransaction(async tx=>{
   const actorRef=req.orgRef.collection('members').doc(req.user.uid);
   const [org,balance,rate,actor]=await Promise.all([tx.get(req.orgRef),tx.get(balanceRef),tx.get(limitRef),tx.get(actorRef)]);
   if(!org.exists)return 'ORG_NOT_FOUND';
   if(!actor.exists||!['sender','admin','owner'].includes(actor.data().role))return 'FORBIDDEN';
   const account=balance.exists?balance.data():null;
   if(account&&(account.ownerType!=='org'||account.ownerId!==req.org.id||!Number.isSafeInteger(account.balance)||account.balance<0))return 'ACCOUNT_CONFLICT';
   if((account?.balance||0)<estimated.worstCaseCredits)return 'INSUFFICIENT_CREDITS';
   const count=rate.exists&&rate.data().window===window?rate.data().count:0;
   if(!Number.isSafeInteger(count)||count<0)return 'RATE_STATE_INVALID';
   if(org.data().plan==='free'&&count>=10)return 'CAMPAIGN_RATE_LIMIT';
   tx.create(ref,campaign);
   if(org.data().plan==='free')tx.set(limitRef,{window,count:count+1,updatedAt:timestamp},{merge:true});
   return 'CREATED';
  });
  if(outcome==='ORG_NOT_FOUND')return res.status(404).json({code:outcome,message:'Organisation introuvable.'});
  if(outcome==='FORBIDDEN')return res.status(403).json({code:outcome,message:'Rôle insuffisant.'});
  if(outcome==='INSUFFICIENT_CREDITS')return res.status(409).json({code:outcome,message:'Crédits insuffisants.'});
  if(outcome==='CAMPAIGN_RATE_LIMIT')return res.status(429).json({code:outcome,message:'Limite de campagnes atteinte.'});
  if(outcome!=='CREATED')return res.status(503).json({code:outcome,message:'Service indisponible.'});
  return res.status(201).json({id:ref.id,...campaign});
 }catch(err){return failure(res,err);}
});
module.exports=router;
module.exports.estimateRequest=estimateRequest;
