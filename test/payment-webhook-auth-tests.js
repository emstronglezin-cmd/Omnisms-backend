'use strict';
const assert=require('assert'),crypto=require('crypto'),{requireValidPaymentWebhook}=require('../middleware/paymentWebhookAuth');
function response(){return{statusCode:200,status(n){this.statusCode=n;return this;},json(body){this.body=body;return this;}};}
const req={rawBody:'{"event":"test"}',headers:{}};
delete process.env.PAYMENT_WEBHOOK_REQUIRE_SIGNATURE;let res=response();assert.equal(requireValidPaymentWebhook(req,res,'SAASPAY_WEBHOOK_SECRET'),true);
process.env.PAYMENT_WEBHOOK_REQUIRE_SIGNATURE='true';delete process.env.SAASPAY_WEBHOOK_SECRET;res=response();assert.equal(requireValidPaymentWebhook(req,res,'SAASPAY_WEBHOOK_SECRET'),false);assert.equal(res.statusCode,503);
process.env.SAASPAY_WEBHOOK_SECRET='fake-test-signing-secret';res=response();assert.equal(requireValidPaymentWebhook(req,res,'SAASPAY_WEBHOOK_SECRET'),false);assert.equal(res.statusCode,401);
req.headers['x-saaspay-signature']=crypto.createHmac('sha256',process.env.SAASPAY_WEBHOOK_SECRET).update(req.rawBody).digest('hex');res=response();assert.equal(requireValidPaymentWebhook(req,res,'SAASPAY_WEBHOOK_SECRET'),true);
req.rawBody+=' ';res=response();assert.equal(requireValidPaymentWebhook(req,res,'SAASPAY_WEBHOOK_SECRET'),false);assert.equal(res.statusCode,401);
console.log('Payment webhook HMAC gate: PASS (opt-in strict, absent secret, signature and tampering)');
