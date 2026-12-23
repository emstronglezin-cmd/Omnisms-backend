'use strict';
// Organization-only adapter. Existing individual SMS routing does not use it.
// Webhook parsing stays disabled until signature and provider formats are wired.
class SmsGateProvider {
  constructor(provider = require('../smsGateProvider')) { this.provider=provider; }
  async send({to,body,clientRef,deviceId}) {
    if (!to || !body || !clientRef) throw Object.assign(new Error('Invalid send request'),{code:'INVALID_SEND'});
    const result=await this.provider.sendSMS({to,text:body,messageId:clientRef,singleAttempt:true,deviceId:deviceId||null});
    if (result.success && result.gatewayMessageId) return {providerMessageId:String(result.gatewayMessageId)};
    return {ambiguous:result.ambiguous === true,code:result.error || 'SEND_FAILED'};
  }
  parseDeliveryWebhook() { throw Object.assign(new Error('Delivery webhook not configured'),{code:'NOT_IMPLEMENTED'}); }
  parseInboundWebhook() { throw Object.assign(new Error('Inbound webhook not configured'),{code:'NOT_IMPLEMENTED'}); }
}
module.exports=SmsGateProvider;
