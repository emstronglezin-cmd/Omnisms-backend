'use strict';
// Isolated campaign-level statistics. No recipient collection scan.
const express=require('express');
const {query,validationResult}=require('express-validator');
const requireOrgRole=require('../middleware/requireOrgRole');
const {logger}=require('../middleware/logger');
const router=express.Router({mergeParams:true});
const nonnegative=(value)=>{if(!Number.isSafeInteger(value)||value<0)throw Object.assign(new Error('Invalid campaign counters'),{code:'INVALID_CAMPAIGN_COUNTERS'});return value;};
router.use(requireOrgRole(['sender']));
router.get('/',[query('from').isISO8601({strict:true}),query('to').isISO8601({strict:true})],async(req,res)=>{
 if(!validationResult(req).isEmpty())return res.status(400).json({code:'INVALID_INPUT',message:'Dates invalides.'});
 const from=new Date(req.query.from),to=new Date(req.query.to);
 if(!Number.isFinite(+from)||!Number.isFinite(+to)||from>to)return res.status(400).json({code:'INVALID_INPUT',message:'Période invalide.'});
 try{
  const snap=await req.orgRef.collection('campaigns').where('status','==','done').where('sentAt','>=',from.toISOString()).where('sentAt','<=',to.toISOString()).orderBy('sentAt').limit(10001).get();
  if(snap.docs.length>10000)return res.status(413).json({code:'PERIOD_TOO_LARGE',message:'Réduisez la période demandée.'});
  let sentApp=0,sentSms=0,delivered=0,creditsConsumed=0;const lists=new Map();
  for(const doc of snap.docs){const c=doc.data(),counts=c.counts||{};
   sentApp+=nonnegative(counts.sentApp??0);sentSms+=nonnegative(counts.sentSms??0);delivered+=nonnegative(counts.delivered??0);creditsConsumed+=nonnegative(c.consumedCredits??0);
   if(![sentApp,sentSms,delivered,creditsConsumed].every(Number.isSafeInteger))throw Error('counter overflow');
   for(const id of new Set(Array.isArray(c.listIds)?c.listIds:[])){if(typeof id==='string'&&id)lists.set(id,(lists.get(id)||0)+1);}
  }
  const sent=sentApp+sentSms;if(!Number.isSafeInteger(sent)||delivered>sent)throw Error('inconsistent counters');
  // count = number of sent campaigns using this list, not recipient count:
  // deduplicated multi-list campaigns cannot attribute deliveries to one list.
  const topLists=[...lists].map(([listId,count])=>({listId,count})).sort((a,b)=>b.count-a.count||a.listId.localeCompare(b.listId)).slice(0,10);
  return res.json({from:from.toISOString(),to:to.toISOString(),campaignsSent:snap.docs.length,sentApp,sentSms,delivered,deliveryRate:sent?delivered/sent:0,creditsConsumed,topLists});
 }catch(err){logger.error('[OrgStats] Agrégation impossible',{error:err.code||'DATABASE_ERROR'});return res.status(503).json({code:'STATS_UNAVAILABLE',message:'Statistiques indisponibles.'});}
});
module.exports=router;
