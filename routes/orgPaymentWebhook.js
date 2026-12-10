'use strict';
// Organization payment callback: authenticated event is only a wake-up.
// A fresh provider-to-provider status lookup is always required before credit.
const express=require('express'),db=require('../config/firebase');
const {verifyPaymentWebhook}=require('../middleware/paymentWebhookAuth');
const {settleConfirmedPayment}=require('../services/orgPaymentSettlement');
const provider=require('../services/saaspay');
const {logger}=require('../middleware/logger');
const router=express.Router();
router.post('/webhook/org-credits',async(req,res)=>{
 const auth=verifyPaymentWebhook(req,'SAASPAY_WEBHOOK_SECRET');if(!auth.ok)return res.status(auth.status).json({code:auth.code});
 const body=req.body||{},data=body.data||{},checkoutId=data.checkout_id||data.id||body.checkout_id;
 if(typeof checkoutId!=='string'||!/^[A-Za-z0-9_-]{1,200}$/.test(checkoutId))return res.status(400).json({code:'INVALID_CHECKOUT'});
 try{
  const status=await provider.getCheckoutStatus(checkoutId),amount=Number(status?.amount),currency=String(status?.currency||'').toUpperCase();
  if(status?.checkoutId!==checkoutId||status?.providerCheckoutId!==checkoutId||!['paid','success'].includes(String(status?.status||'').toLowerCase())||!Number.isSafeInteger(amount)||amount<1||currency!=='XOF')return res.status(409).json({code:'PAYMENT_NOT_CONFIRMED'});
  const outcome=await settleConfirmedPayment(db,{checkoutId,confirmed:{checkoutId,status:'paid',amount,currency}});
  return res.json({received:true,alreadyDone:outcome.alreadyDone});
 }catch(err){logger.warn('[OrgCredits] Confirmation indisponible',{code:err.code||'PROVIDER_UNAVAILABLE'});return res.status(503).json({code:'PAYMENT_CONFIRMATION_UNAVAILABLE'});}
});
module.exports=router;
