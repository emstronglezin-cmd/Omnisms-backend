'use strict';
/** Isolated organization contacts router; intentionally not mounted yet. */
const express = require('express');
const { body, validationResult } = require('express-validator');
const db = require('../config/firebase');
const requireOrgRole = require('../middleware/requireOrgRole');
const { normalizePhone, parseImport, MAX_BYTES } = require('../services/orgContactImport');
const { createContact } = require('../services/orgContactStore');
const multer = require('multer');
const { digestPhone } = require('../services/orgCampaignDispatch');
const { logger } = require('../middleware/logger');
const router = express.Router({ mergeParams:true });
const validate = (req,res,next) => validationResult(req).isEmpty() ? next() : res.status(400).json({code:'INVALID_INPUT',message:'Données invalides.'});
const checkTags = value => Array.isArray(value) && value.length <= 50 && value.every(v => typeof v === 'string' && v.trim().length > 0 && v.length <= 80);
const checkCustom = value => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 50 && Object.entries(value).every(([k,v]) => /^[\p{L}\p{N}_ -]{1,80}$/u.test(k) && !['__proto__','constructor','prototype'].includes(k) && typeof v === 'string' && v.length <= 1000);
const rules = required => [
 body('displayName')[required?'exists':'optional']().bail().isString().trim().isLength({min:1,max:200}),
 body('phoneE164')[required?'exists':'optional']().bail().isString().custom(v=>!!normalizePhone(v)),
 body('tags').optional().custom(checkTags), body('customFields').optional().custom(checkCustom),
 body('optedOut').optional().isBoolean({strict:true}),
 body('source').optional().isIn(['manual','csv','phonebook']),
 // App account links must be established by trusted phone verification, not by caller input.
 body('linkedUserUid').not().exists(),
];
const cleanTags = tags => (tags||[]).map(x=>x.trim());
function error(res,err) {
 if (err.code==='DUPLICATE_PHONE') return res.status(409).json({code:err.code,message:'Ce numéro figure déjà dans les contacts.'});
 if (err.code==='CONTACT_NOT_FOUND') return res.status(404).json({code:err.code,message:'Contact introuvable.'});
 if (err.code==='OPT_OUT_LOCKED') return res.status(409).json({code:err.code,message:'La désinscription ne peut pas être annulée par cette route.'});
 logger.error('[OrgContacts] Opération indisponible',{error:err.code || 'DATABASE_ERROR'});
 return res.status(503).json({code:'CONTACTS_UNAVAILABLE',message:'Service indisponible.'});
}
router.use(requireOrgRole(['sender']));
router.post('/',rules(true),validate,async(req,res)=>{
 try {
  const result=await createContact(db,req.orgRef,{displayName:req.body.displayName,phoneE164:normalizePhone(req.body.phoneE164),tags:cleanTags(req.body.tags),customFields:req.body.customFields||{},optedOut:req.body.optedOut,source:req.body.source||'manual'});
  return res.status(201).json(result);
 }catch(err){return error(res,err);}
});
const importUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:MAX_BYTES,files:1,fields:0}}).single('file');
router.post('/import',(req,res,next)=>importUpload(req,res,err=>{
 if(err)return res.status(err.code==='LIMIT_FILE_SIZE'?413:400).json({code:err.code||'INVALID_UPLOAD',message:'Fichier invalide ou trop volumineux.'});
 return next();
}),async(req,res)=>{
 if(!req.file||!req.file.buffer)return res.status(400).json({code:'INVALID_UPLOAD',message:'Fichier CSV requis.'});
 let parsed;
 try{parsed=parseImport(req.file.buffer,{maxRows:501});}catch(err){return res.status(err.code==='IMPORT_TOO_LARGE'?413:400).json({code:err.code||'INVALID_CSV',message:'Fichier CSV invalide.'});}
 // The durable BullMQ import worker is not integrated: never report queued
 // until both the task and its recovery path are operational.
 if(parsed.rowCount>500)return res.status(503).json({code:'ASYNC_IMPORT_UNAVAILABLE',message:'Import supérieur à 500 lignes indisponible.'});
 let imported=0,duplicates=parsed.duplicates;
 for(const contact of parsed.contacts){
  try{await createContact(db,req.orgRef,contact);imported++;}
  catch(err){if(err.code==='DUPLICATE_PHONE'){duplicates++;continue;}logger.error('[OrgContacts] Import interrompu',{error:err.code||'DATABASE_ERROR'});return res.status(503).json({code:'IMPORT_INTERRUPTED',message:'Import interrompu ; les lignes déjà importées sont conservées.',details:{imported,duplicates,invalid:parsed.invalid}});}
 }
 return res.json({imported,duplicates,invalid:parsed.invalid});
});

router.get('/',async(req,res)=>{
 try {
  const limit=Number(req.query.limit||50),cursor=req.query.cursor;
  if(!Number.isInteger(limit)||limit<1||limit>100||(cursor && (typeof cursor!=='string'||cursor.includes('/')||cursor.length>500))) return res.status(400).json({code:'INVALID_INPUT',message:'Pagination invalide.'});
  const { firestore }=require('firebase-admin');
  let query=req.orgRef.collection('contacts').orderBy(firestore.FieldPath.documentId()).limit(limit+1);
  if(cursor)query=query.startAfter(cursor);
  const snap=await query.get(),page=snap.docs.slice(0,limit);
  return res.json({items:page.map(d=>({id:d.id,...d.data()})),nextCursor:snap.docs.length>limit?page[page.length-1].id:null});
 }catch(err){return error(res,err);}
});
router.get('/:contactId',async(req,res)=>{
 try{const snap=await req.orgRef.collection('contacts').doc(req.params.contactId).get();if(!snap.exists)throw Object.assign(new Error('Missing'),{code:'CONTACT_NOT_FOUND'});return res.json({id:snap.id,...snap.data()});}catch(err){return error(res,err);}
});
router.patch('/:contactId',rules(false),validate,async(req,res)=>{
 try{
  const contact=req.orgRef.collection('contacts').doc(req.params.contactId),now=new Date().toISOString();
  const updated=await db.runTransaction(async tx=>{
   const snap=await tx.get(contact);if(!snap.exists)throw Object.assign(new Error('Missing'),{code:'CONTACT_NOT_FOUND'});
   const current=snap.data(),oldHash=digestPhone(current.phoneE164),phone=req.body.phoneE164===undefined?current.phoneE164:normalizePhone(req.body.phoneE164),newHash=digestPhone(phone);
   const oldKey=req.orgRef.collection('contact_phone_keys').doc(oldHash),newKey=req.orgRef.collection('contact_phone_keys').doc(newHash),global=db.collection('org_phone_optouts').doc(newHash);
   const [oldSnap,newSnap,stop]=await Promise.all([tx.get(oldKey),tx.get(newKey),tx.get(global)]);
   if(newHash!==oldHash && newSnap.exists && newSnap.data().contactId && newSnap.data().contactId!==contact.id)throw Object.assign(new Error('Duplicate'),{code:'DUPLICATE_PHONE'});
   if(req.body.optedOut===false && (current.optedOut===true || (newSnap.exists && newSnap.data().optedOut===true) || (stop.exists && stop.data().optedOut===true)))throw Object.assign(new Error('Optout'),{code:'OPT_OUT_LOCKED'});
   const optedOut=current.optedOut===true || req.body.optedOut===true || (newSnap.exists && newSnap.data().optedOut===true) || (stop.exists && stop.data().optedOut===true);
   const data={...current,phoneE164:phone,optedOut,optedOutAt:optedOut?(current.optedOutAt||now):null,updatedAt:now};
   for(const k of ['displayName','customFields','source'])if(req.body[k]!==undefined)data[k]=req.body[k];
   if(req.body.tags!==undefined)data.tags=cleanTags(req.body.tags);
   // A changed number invalidates any previously verified app-account link.
   if(newHash!==oldHash){data.linkedUserUid=null;if(oldSnap.exists)tx.set(oldKey,{contactId:null,optedOut:current.optedOut===true},{merge:true});}
   tx.set(newKey,{contactId:contact.id,optedOut},{merge:true});tx.set(contact,data);return data;
  });return res.json({id:contact.id,...updated});
 }catch(err){return error(res,err);}
});
router.delete('/:contactId',async(req,res)=>{
 try{
  const contact=req.orgRef.collection('contacts').doc(req.params.contactId);
  await db.runTransaction(async tx=>{
   const snap=await tx.get(contact);if(!snap.exists)throw Object.assign(new Error('Missing'),{code:'CONTACT_NOT_FOUND'});
   const index=req.orgRef.collection('contact_phone_keys').doc(digestPhone(snap.data().phoneE164));
   const key=await tx.get(index);
   if(key.exists && key.data().contactId===contact.id)tx.set(index,{contactId:null,optedOut:snap.data().optedOut===true},{merge:true});
   tx.delete(contact);
  });return res.json({ok:true});
 }catch(err){return error(res,err);}
});
module.exports=router;
