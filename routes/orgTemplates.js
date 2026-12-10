'use strict';
// Isolated until organization routes and safety gates are fully integrated.
const express=require('express');
const {body,validationResult}=require('express-validator');
const {firestore}=require('firebase-admin');
const db=require('../config/firebase');
const requireOrgRole=require('../middleware/requireOrgRole');
const {logger}=require('../middleware/logger');
const router=express.Router({mergeParams:true});
const checks=required=>[
 body('name')[required?'exists':'optional']().bail().isString().trim().isLength({min:1,max:200}),
 body('body')[required?'exists':'optional']().bail().isString().isLength({min:1,max:10000}).custom(v=>!!v.trim()),
];
const validate=(req,res,next)=>validationResult(req).isEmpty()?next():res.status(400).json({code:'INVALID_INPUT',message:'Données invalides.'});
const failure=(res,err)=>{logger.error('[OrgTemplates] Opération impossible',{error:err.code||'DATABASE_ERROR'});return res.status(503).json({code:'TEMPLATES_UNAVAILABLE',message:'Service indisponible.'});};
router.use(requireOrgRole(['sender']));
router.post('/',checks(true),validate,async(req,res)=>{
 try{const ref=req.orgRef.collection('templates').doc(),now=new Date().toISOString();const value={name:req.body.name,body:req.body.body,createdAt:now,updatedAt:now};await ref.create(value);return res.status(201).json({id:ref.id,...value});}catch(err){return failure(res,err);}
});
router.get('/',async(req,res)=>{
 try{const n=Number(req.query.limit||50),cursor=req.query.cursor;if(!Number.isInteger(n)||n<1||n>100||(cursor&&(typeof cursor!=='string'||cursor.includes('/')||cursor.length>500)))return res.status(400).json({code:'INVALID_INPUT',message:'Pagination invalide.'});
 let query=req.orgRef.collection('templates').orderBy(firestore.FieldPath.documentId()).limit(n+1);if(cursor)query=query.startAfter(cursor);const snap=await query.get(),page=snap.docs.slice(0,n);return res.json({items:page.map(d=>({id:d.id,...d.data()})),nextCursor:snap.docs.length>n?page[page.length-1].id:null});}catch(err){return failure(res,err);}
});
router.get('/:templateId',async(req,res)=>{try{const snap=await req.orgRef.collection('templates').doc(req.params.templateId).get();if(!snap.exists)return res.status(404).json({code:'TEMPLATE_NOT_FOUND',message:'Modèle introuvable.'});return res.json({id:snap.id,...snap.data()});}catch(err){return failure(res,err);}});
router.patch('/:templateId',checks(false),validate,async(req,res)=>{
 try{const ref=req.orgRef.collection('templates').doc(req.params.templateId);const value=await db.runTransaction(async tx=>{const snap=await tx.get(ref);if(!snap.exists)return null;const data={...snap.data(),updatedAt:new Date().toISOString()};for(const k of ['name','body'])if(req.body[k]!==undefined)data[k]=req.body[k];tx.update(ref,{name:data.name,body:data.body,updatedAt:data.updatedAt});return data;});if(!value)return res.status(404).json({code:'TEMPLATE_NOT_FOUND',message:'Modèle introuvable.'});return res.json({id:ref.id,...value});}catch(err){return failure(res,err);}
});
router.delete('/:templateId',async(req,res)=>{try{const ref=req.orgRef.collection('templates').doc(req.params.templateId);const found=await db.runTransaction(async tx=>{const snap=await tx.get(ref);if(!snap.exists)return false;tx.delete(ref);return true;});if(!found)return res.status(404).json({code:'TEMPLATE_NOT_FOUND',message:'Modèle introuvable.'});return res.json({ok:true});}catch(err){return failure(res,err);}});
module.exports=router;
