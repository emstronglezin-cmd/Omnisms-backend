'use strict';
const crypto=require('crypto');
/** Strict signature verification. Never uses API credentials as a signing key. */
function verifyPaymentWebhook(req,secretName){
 const secret=String(process.env[secretName]||'').trim();if(!secret)return{ok:false,status:503,code:'PAYMENT_WEBHOOK_NOT_CONFIGURED'};
 const signature=req.headers['x-saaspay-signature']||req.headers['x-leekpay-signature'];
 if(typeof signature!=='string'||!/^[a-fA-F0-9]{64}$/.test(signature)||typeof req.rawBody!=='string')return{ok:false,status:401,code:'INVALID_SIGNATURE'};
 const expected=crypto.createHmac('sha256',secret).update(req.rawBody,'utf8').digest(),received=Buffer.from(signature,'hex');
 if(received.length!==expected.length||!crypto.timingSafeEqual(received,expected))return{ok:false,status:401,code:'INVALID_SIGNATURE'};
 return{ok:true};
}
/** Opt-in gate for existing individual payment handlers. */
function requireValidPaymentWebhook(req,res,secretName){
 if(String(process.env.PAYMENT_WEBHOOK_REQUIRE_SIGNATURE||'').trim().toLowerCase()!=='true')return true;
 const result=verifyPaymentWebhook(req,secretName);if(result.ok)return true;
 res.status(result.status).json({code:result.code});return false;
}
module.exports={requireValidPaymentWebhook,verifyPaymentWebhook};
