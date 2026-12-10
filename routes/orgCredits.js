'use strict';
// Isolated credit reads. Checkout is fail-closed until payment integration exists.
const express=require('express');
const {body,validationResult}=require('express-validator');
const {firestore}=require('firebase-admin');
const db=require('../config/firebase');
const requireOrgRole=require('../middleware/requireOrgRole');
const {logger}=require('../middleware/logger');
const router=express.Router({mergeParams:true});
function encodeCursor(timestamp,id){return Buffer.from(JSON.stringify({timestamp,id})).toString('base64url');}
function decodeCursor(raw){
 if(typeof raw!=='string'||raw.length>2048||!/^[A-Za-z0-9_-]+$/.test(raw))throw Error('cursor');
 const val=JSON.parse(Buffer.from(raw,'base64url').toString('utf8'));
 if(!val||typeof val.timestamp!=='string'||!Number.isFinite(Date.parse(val.timestamp))||typeof val.id!=='string'||!val.id||val.id.includes('/')||val.id.length>500)throw Error('cursor');
 return val;
}
const error=(res,err)=>{logger.error('[OrgCredits] Lecture impossible',{error:err.code||'DATABASE_ERROR'});return res.status(503).json({code:'CREDITS_UNAVAILABLE',message:'Service indisponible.'});};
router.use(requireOrgRole(['sender']));
router.get('/',async(req,res)=>{
 const limit=Number(req.query.limit||50);let cursor=null;
 if(!Number.isInteger(limit)||limit<1||limit>100)return res.status(400).json({code:'INVALID_INPUT',message:'Pagination invalide.'});
 try{if(req.query.cursor)cursor=decodeCursor(req.query.cursor);}catch(_){return res.status(400).json({code:'INVALID_INPUT',message:'Curseur invalide.'});}
 try{
  const balanceRef=db.collection('credit_balances').doc('org:'+req.org.id);
  let query=db.collection('credit_ledger').where('ownerType','==','org').where('ownerId','==',req.org.id).orderBy('createdAt','desc').orderBy(firestore.FieldPath.documentId(),'desc').limit(limit+1);
  if(cursor)query=query.startAfter(cursor.timestamp,cursor.id);
  const [account,snap]=await Promise.all([balanceRef.get(),query.get()]);
  const data=account.exists?account.data():null;
  const reserved=data?.reserved===undefined?0:data.reserved;
  if(data&&(data.ownerType!=='org'||data.ownerId!==req.org.id||!Number.isSafeInteger(data.balance)||data.balance<0||!Number.isSafeInteger(reserved)||reserved<0))return res.status(503).json({code:'ACCOUNT_CONFLICT',message:'Solde indisponible.'});
  const page=snap.docs.slice(0,limit);
  const history=page.map(d=>{const e=d.data();return{id:d.id,ownerType:'org',ownerId:req.org.id,type:e.type,amount:e.delta,createdAt:e.createdAt};});
  const last=page[page.length-1];return res.json({balance:data?.balance||0,reserved,history,nextCursor:snap.docs.length>limit?encodeCursor(last.data().createdAt,last.id):null});
 }catch(err){return error(res,err);}
});
router.post('/checkout',requireOrgRole(['admin']),[body('packId').isString().trim().matches(/^[A-Za-z0-9_-]{1,64}$/)],async(req,res)=>{
 if(!validationResult(req).isEmpty()||Object.keys(req.body||{}).some(k=>k!=='packId'))return res.status(400).json({code:'INVALID_INPUT',message:'Pack invalide.'});
 try{
  const checkout=await require('../services/orgCheckout').createOrgCheckout({db,provider:require('../services/saaspay'),orgId:req.org.id,actorUid:req.user?.uid,packId:req.body.packId});
  return res.status(201).json(checkout);
 }catch(err){
  if(err.code==='FORBIDDEN')return res.status(403).json({code:'INSUFFICIENT_ORG_ROLE',message:'Rôle insuffisant.'});
  if(err.code==='PACK_NOT_FOUND')return res.status(404).json({code:'PACK_NOT_FOUND',message:'Pack introuvable.'});
  logger.warn('[OrgCredits] Checkout indisponible',{code:err.code||'CHECKOUT_UNAVAILABLE'});
  return res.status(503).json({code:'CHECKOUT_UNAVAILABLE',message:'Achat de crédits indisponible.'});
 }
});
module.exports=router;
