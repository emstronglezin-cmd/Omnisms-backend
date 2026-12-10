'use strict';
const assert=require('assert');
process.env.NODE_ENV='test'; process.env.SMSGATE_BASE_URL='http://127.0.0.1:9999';
process.env.SMSGATE_USERNAME='test'; process.env.SMSGATE_PASSWORD='test'; process.env.SMSGATE_AUTH_MODE='basic';
const provider=require('../services/smsGateProvider');
(async()=>{
 let calls=0;
 provider._setFetchImplForTests(async()=>{calls++;throw Error('simulated network failure');});
 let result=await provider.sendSMS({to:'+22670000000',text:'example',messageId:'org-test',singleAttempt:true});
 assert.equal(calls,1);assert.equal(result.success,false);assert.equal(result.ambiguous,true);
 calls=0;
 provider._setFetchImplForTests(async()=>{calls++;if(calls===1)throw Error('simulated network failure');return {ok:true,status:201,text:async()=>JSON.stringify({id:'fake-gateway-id'})};});
 result=await provider.sendSMS({to:'+22670000000',text:'example',messageId:'old-client-test'});
 assert.equal(calls,2);assert.equal(result.success,true,'existing callers keep historical retry');
 provider._setFetchImplForTests(null);
 console.log('SMSGate single-attempt mode: PASS (simulated; legacy retry unchanged)');
})().catch(e=>{provider._setFetchImplForTests(null);console.error(e);process.exitCode=1});
