'use strict';
const assert=require('assert'),{processTask}=require('../services/orgCampaignWorker');
const ids={orgId:'o',campaignId:'c',contactId:'r'};
async function run({lease={acquired:true,leaseId:'lease'},slot={allowed:true},prepared={message:'Bonjour',segments:1,phoneHash:'a'.repeat(64),channelPolicy:'sms_only'},result={state:'sent'},throws=false,finishResult,owns=true}={}){
 let calls=[],sent=0;
 const outbox={acquire:async()=>lease,ownsLease:async()=>owns,finish:async(_db,_ids,options)=>{calls.push(options);return finishResult||{updated:true,status:options.outcome==='retry'?'pending':options.outcome};}};
 const throttle={reserveSlot:async()=>slot};
 const resultOut=await processTask({db:{},ids,workerId:'w',outbox,throttle,now:()=>1000,loadPrepared:async()=>prepared,finalize:async()=>({updated:true}),completeCampaign:async()=>({}),deliverInApp:async()=>({state:'unlinked'}),readApp:async()=>false,dispatch:async()=>{sent++;if(throws)throw Error('network');return result;}});
 return {result:resultOut,calls,sent};
}
(async()=>{
 let x=await run();assert.equal(x.result.status,'done');assert.equal(x.sent,1);
 x=await run({lease:{acquired:false,reason:'LEASED'}});assert.equal(x.result.reason,'LEASED');assert.equal(x.sent,0);
 x=await run({slot:{allowed:false,retryAfterMs:1200}});assert.equal(x.result.status,'pending');assert.equal(x.calls[0].retryDelayMs,1200);assert.equal(x.sent,0);
 x=await run({result:{state:'uncertain'}});assert.equal(x.result.status,'uncertain');assert.equal(x.sent,1);
 x=await run({throws:true});assert.equal(x.result.status,'uncertain');
 x=await run({owns:false});assert.equal(x.result.reason,'LEASE_LOST');assert.equal(x.sent,0);
 x=await run({result:{state:'opted_out'}});assert.equal(x.result.status,'done');
 x=await run({result:{state:'changed'}});assert.equal(x.result.status,'done');
 x=await run({prepared:null});assert.equal(x.result.status,'done');assert.equal(x.sent,0);
 x=await run({finishResult:{updated:false,reason:'LEASE_LOST'}});assert.equal(x.result.status,'uncertain');
 console.log('Organization worker composition: PASS (lease, throttle, opt-out, ambiguity; injected mocks only)');
})().catch(e=>{console.error(e);process.exitCode=1});
