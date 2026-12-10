'use strict';
// Organization delivery webhook. It is intentionally not mounted until the
// provider's actual signature configuration and callback retries are validated.
const express=require('express');
const db=require('../config/firebase');
const {validateWebhookSignature}=require('../services/smsGateway');
const {applyReceiptByProviderId}=require('../services/orgDeliveryReceipt');
const {logger}=require('../middleware/logger');
const router=express.Router();
router.post('/sms-gateway/delivery',async(req,res)=>{
 const secret=String(process.env.SMS_GATEWAY_WEBHOOK_SECRET||'').trim();
 if(!secret)return res.status(503).json({code:'WEBHOOK_NOT_CONFIGURED'});
 const signature=req.headers['x-signature']||req.headers['x-gateway-signature']||req.headers['x-infinireach-signature'];
 if(!signature||!validateWebhookSignature(req))return res.status(401).json({code:'INVALID_SIGNATURE'});
 const body=req.body||{},data=body.data||{},payload=data.messagePayload||body.messagePayload||data.payload||body.payload||data;
 const states={'message.delivered':'delivered','message.failed':'failed','sms:delivered':'delivered','sms:failed':'failed'};
 const state=states[body.event];if(!state)return res.status(200).json({received:true,ignored:true});
 const id=payload.id||payload.messageId||data.messageId||body.messageId;
 if(typeof id!=='string'||!id||id.length>500)return res.status(400).json({code:'INVALID_RECEIPT'});
 try{
  const result=await applyReceiptByProviderId(db,{providerMessageId:id,state});
  if(['NOT_FOUND','NOT_READY','MESSAGE_MISMATCH'].includes(result.reason))return res.status(503).json({code:'RECEIPT_NOT_READY'});
  if(result.reason==='CONFLICTING_TERMINAL_STATE')return res.status(409).json({code:'RECEIPT_CONFLICT'});
  return res.json({received:true,updated:result.updated});
 }catch(err){logger.error('[OrgDelivery] Webhook unavailable',{code:err.code||'DATABASE_ERROR'});return res.status(503).json({code:'DELIVERY_UNAVAILABLE'});}
});
module.exports=router;
