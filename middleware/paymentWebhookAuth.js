'use strict';
const crypto=require('crypto');
/** Opt-in strict HMAC gate. Legacy deployments keep existing provider lookup
 * behavior until their webhook signing secret is configured on both sides. */
function requireValidPaymentWebhook(req,res,secretName){
 if(String(process.env.PAYMENT_WEBHOOK_REQUIRE_SIGNATURE||'').trim().toLowerCase()!=='true')return true;
 const secret=String(process.env[secretName]||'').trim();if(!secret){res.status(503).json({code:'PAYMENT_WEBHOOK_NOT_CONFIGURED'});return false;}
 const signature=req.headers['x-saaspay-signature']||req.headers['x-leekpay-signature'];
 if(typeof signature!=='string'||!/^[a-fA-F0-9]{64}$/.test(signature)||typeof req.rawBody!=='string'){res.status(401).json({code:'INVALID_SIGNATURE'});return false;}
 const expected=crypto.createHmac('sha256',secret).update(req.rawBody,'utf8').digest();
 const received=Buffer.from(signature,'hex');
 if(received.length!==expected.length||!crypto.timingSafeEqual(received,expected)){res.status(401).json({code:'INVALID_SIGNATURE'});return false;}
 return true;
}
module.exports={requireValidPaymentWebhook};
