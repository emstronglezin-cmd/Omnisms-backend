'use strict';
// Isolated until organization APIs and campaign safety are fully integrated.
const express=require('express');
const {body,validationResult}=require('express-validator');
const {firestore}=require('firebase-admin');
const db=require('../config/firebase');
const requireOrgRole=require('../middleware/requireOrgRole');
const {logger}=require('../middleware/logger');
const router=express.Router({mergeParams:true});
const validId=x=>typeof x==='string'&&x.length>0&&x.length<=500&&!x.includes('/');
const validTag=x=>typeof x==='string'&&x.trim().length>0&&x.length<=80;
const checks=required=>[
 body('name')[required?'exists':'optional']().bail().isString().trim().isLength({min:1,max:200}),
 body('description').optional().isString().isLength({max:2000}),
 body('contactIds').optional().isArray({max:500}).bail().custom(xs=>xs.every(validId)&&new Set(xs).size===xs.length),
 body('tagFilter').optional().isArray({min:1,max:10}).bail().custom(xs=>xs.every(validTag)&&new Set(xs.map(x=>x.trim())).size===xs.length),
];
const validate=(req,res,next)=>validationResult(req).isEmpty()?next():res.status(400).json({code:'INVALID_INPUT',message:'Données invalides.'});
const notFound=res=>res.status(404).json({code:'LIST_NOT_FOUND',message:'Liste introuvable.'});
const failure=(res,err)=>{
 if(['INVALID_SELECTION','INVALID_CONTACT','LIST_TOO_LARGE'].includes(err.code))return res.status(400).json({code:err.code,message:'Sélection de contacts invalide.'});
 logger.error('[OrgLists] Opération impossible',{error:err.code||'DATABASE_ERROR'});return res.status(503).json({code:'LISTS_UNAVAILABLE',message:'Service indisponible.'});
};
function selection(contactIds,tagFilter){
 if(contactIds!==undefined&&tagFilter!==undefined)throw Object.assign(new Error('Ambiguous selection'),{code:'INVALID_SELECTION'});
 return tagFilter!==undefined?{tagFilter:tagFilter.map(x=>x.trim())}:{contactIds:contactIds||[]};
}
// Reads the current set so deleted contacts do not appear in list results.
async function resolveContacts(orgRef,def){
 if(Array.isArray(def.tagFilter)){
  const snap=await orgRef.collection('contacts').where('tags','array-contains-any',def.tagFilter).limit(5001).get();
  if(snap.docs.length>5000)throw Object.assign(new Error('Too large'),{code:'LIST_TOO_LARGE'});
  return snap.docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
 }
 const ids=Array.isArray(def.contactIds)?def.contactIds:[];
 if(!ids.length)return [];
 const snaps=await db.getAll(...ids.map(id=>orgRef.collection('contacts').doc(id)));
 return snaps.filter(d=>d.exists).map(d=>({id:d.id,...d.data()})).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
}
async function countChecked(orgRef,def){
 const contacts=await resolveContacts(orgRef,def);
 if(def.contactIds&&contacts.length!==def.contactIds.length)throw Object.assign(new Error('Missing contact'),{code:'INVALID_CONTACT'});
 return contacts.length;
}
router.use(requireOrgRole(['sender']));
router.post('/',checks(true),validate,async(req,res)=>{
 try{const chosen=selection(req.body.contactIds,req.body.tagFilter),count=await countChecked(req.orgRef,chosen),ref=req.orgRef.collection('lists').doc(),now=new Date().toISOString();
 const value={name:req.body.name,description:req.body.description||'',...chosen,count,createdAt:now,updatedAt:now};await ref.create(value);return res.status(201).json({id:ref.id,...value});}catch(err){return failure(res,err);}
});
router.get('/',async(req,res)=>{
 try{const n=Number(req.query.limit||50),cursor=req.query.cursor;if(!Number.isInteger(n)||n<1||n>100||(cursor&&!validId(cursor)))return res.status(400).json({code:'INVALID_INPUT',message:'Pagination invalide.'});
 let query=req.orgRef.collection('lists').orderBy(firestore.FieldPath.documentId()).limit(n+1);if(cursor)query=query.startAfter(cursor);const snap=await query.get(),page=snap.docs.slice(0,n);
 const items=await Promise.all(page.map(async d=>({id:d.id,...d.data(),count:(await resolveContacts(req.orgRef,d.data())).length})));
 return res.json({items,nextCursor:snap.docs.length>n?page[page.length-1].id:null});}catch(err){return failure(res,err);}
});
router.get('/:listId',async(req,res)=>{try{const snap=await req.orgRef.collection('lists').doc(req.params.listId).get();if(!snap.exists)return notFound(res);return res.json({id:snap.id,...snap.data(),count:(await resolveContacts(req.orgRef,snap.data())).length});}catch(err){return failure(res,err);}});
router.get('/:listId/contacts',async(req,res)=>{
 try{const n=Number(req.query.limit||50),cursor=req.query.cursor;if(!Number.isInteger(n)||n<1||n>100||(cursor&&!validId(cursor)))return res.status(400).json({code:'INVALID_INPUT',message:'Pagination invalide.'});
 const snap=await req.orgRef.collection('lists').doc(req.params.listId).get();if(!snap.exists)return notFound(res);let all=await resolveContacts(req.orgRef,snap.data());if(cursor)all=all.filter(x=>x.id>cursor);const page=all.slice(0,n);return res.json({items:page,nextCursor:all.length>n?page[page.length-1].id:null});}catch(err){return failure(res,err);}
});
router.patch('/:listId',checks(false),validate,async(req,res)=>{
 try{const ref=req.orgRef.collection('lists').doc(req.params.listId);const initial=await ref.get();if(!initial.exists)return notFound(res);
 const changed=req.body.contactIds!==undefined||req.body.tagFilter!==undefined;
 const chosen=changed?selection(req.body.contactIds,req.body.tagFilter):(Array.isArray(initial.data().tagFilter)?{tagFilter:initial.data().tagFilter}:{contactIds:initial.data().contactIds||[]});
 const count=await countChecked(req.orgRef,chosen),updatedAt=new Date().toISOString();
 const value=await db.runTransaction(async tx=>{const snap=await tx.get(ref);if(!snap.exists)return null;
 // Concurrent selection changes cannot silently overwrite a previously counted set.
 if(JSON.stringify(snap.data())!==JSON.stringify(initial.data()))throw Object.assign(new Error('Concurrent change'),{code:'CONCURRENT_UPDATE'});
 const data={...snap.data(),...chosen,count,updatedAt};if(req.body.name!==undefined)data.name=req.body.name;if(req.body.description!==undefined)data.description=req.body.description;
 if(chosen.tagFilter)delete data.contactIds;else delete data.tagFilter;tx.set(ref,data);return data;});
 if(!value)return notFound(res);return res.json({id:ref.id,...value});}catch(err){if(err.code==='CONCURRENT_UPDATE')return res.status(409).json({code:err.code,message:'Liste modifiée, réessayez.'});return failure(res,err);}
});
router.delete('/:listId',async(req,res)=>{try{const ref=req.orgRef.collection('lists').doc(req.params.listId);const exists=await db.runTransaction(async tx=>{const snap=await tx.get(ref);if(!snap.exists)return false;tx.delete(ref);return true;});if(!exists)return notFound(res);return res.json({ok:true});}catch(err){return failure(res,err);}});
module.exports=router;
