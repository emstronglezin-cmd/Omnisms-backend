'use strict';
const SmsGateProvider=require('./smsGateProvider');
const AggregatorProvider=require('./aggregatorProvider');
function createProvider(name=process.env.SMS_PROVIDER || 'smsgate') {
 if(name==='smsgate') return new SmsGateProvider();
 if(name==='aggregator') return new AggregatorProvider();
 throw Object.assign(new Error('Unsupported SMS provider'),{code:'INVALID_PROVIDER'});
}
module.exports={createProvider,SmsGateProvider,AggregatorProvider};
