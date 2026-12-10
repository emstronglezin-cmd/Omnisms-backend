'use strict';
const assert=require('assert');
const {SmsGateProvider,createProvider}=require('../services/sms');
(async()=>{
 let sent;
 const provider=new SmsGateProvider({sendSMS:async p=>{sent=p;return {success:true,gatewayMessageId:'mock-id'};}});
 assert.deepEqual(await provider.send({to:'+22670000000',body:'hello',clientRef:'c:r'}),{providerMessageId:'mock-id'});
 assert.equal(sent.singleAttempt,true);assert.equal(sent.messageId,'c:r');
 const fail=new SmsGateProvider({sendSMS:async()=>({success:false,ambiguous:true,error:'TIMEOUT'})});
 assert.deepEqual(await fail.send({to:'+22670000000',body:'hello',clientRef:'c:r'}),{ambiguous:true,code:'TIMEOUT'});
 assert.throws(()=>provider.parseDeliveryWebhook(),e=>e.code==='NOT_IMPLEMENTED');
 await assert.rejects(createProvider('aggregator').send({}),e=>e.code==='NOT_IMPLEMENTED');
 assert.throws(()=>createProvider('unrecognized'),e=>e.code==='INVALID_PROVIDER');
 console.log('Organization SMS adapters: PASS (mock provider, fail-closed aggregator)');
})().catch(e=>{console.error(e);process.exitCode=1});
