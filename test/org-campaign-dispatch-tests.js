'use strict';
const assert=require('assert');
const credits=require('../services/orgCreditsLedger');
const {dispatchSms,digestPhone}=require('../services/orgCampaignDispatch');
const docs=new Map();let queue=Promise.resolve();
function reference(key){return {key,collection:name=>collection(`${key}/${name}`),get:async()=>snapshot(key)};}
function collection(key){return {doc:id=>reference(`${key}/${id}`)};}
function snapshot(key){return {exists:docs.has(key),data:()=>structuredClone(docs.get(key))};}
const db={collection,runTransaction(fn){const task=queue.then(async()=>{
 const writes=[];const tx={get:async ref=>snapshot(ref.key),set:(ref,val,opt)=>writes.push(['set',ref.key,structuredClone(val),opt]),update:(ref,val)=>writes.push(['update',ref.key,structuredClone(val)]),create:(ref,val)=>writes.push(['create',ref.key,structuredClone(val)])};
 const result=await fn(tx);const copy=new Map(docs);for(const [op,key,val,opt] of writes){if(op==='create'&&copy.has(key))throw Error('exists');if(op==='update'&&!copy.has(key))throw Error('missing');copy.set(key,op==='update'||opt?.merge?{...copy.get(key),...val}:val);}docs.clear();for(const [key,val] of copy)docs.set(key,val);return result;
 });queue=task.catch(()=>{});return task;}};
(async()=>{
 docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:10,reserved:0});
 docs.set('organizations/o/campaigns/c',{status:'sending'});
 docs.set('organizations/o/contacts/r',{phoneE164:'+22670000000',optedOut:false});
 docs.set('organizations/o/campaigns/c/recipients/r',{status:'queued'});
 await credits.reserve(db,{orgId:'o',campaignId:'c',credits:4});
 let sends=0; const input={db,orgId:'o',campaignId:'c',contactId:'r',message:'a'.repeat(161),segments:2,sendOnce:async()=>{sends++;return {providerMessageId:'mock-1'};}};
 const results=await Promise.all([dispatchSms(input),dispatchSms(input)]);
 assert.equal(sends,1);assert(results.some(x=>x.state==='sent'));
 assert.equal((await dispatchSms(input)).state,'finished');
 assert.equal([...docs.entries()].filter(([k,v])=>k.startsWith('credit_ledger/')&&v.type==='CAPTURE').length,1);
 assert.equal((await credits.close(db,{orgId:'o',campaignId:'c'})).refunded,2);
 assert.equal(docs.get('credit_balances/org:o').balance,8);
 docs.set('organizations/o/campaigns/c2',{status:'sending'});
 await credits.reserve(db,{orgId:'o',campaignId:'c2',credits:2});
 docs.set('organizations/o/campaigns/c2/recipients/r2',{status:'queued'});
 docs.set('organizations/o/contacts/r2',{phoneE164:'+22670000001',optedOut:false});
 let uncertainSends=0;const ambiguous={...input,campaignId:'c2',contactId:'r2',sendOnce:async()=>{uncertainSends++;throw Error('timeout')}};
 assert.equal((await dispatchSms(ambiguous)).state,'uncertain');
 assert.equal((await dispatchSms(ambiguous)).state,'uncertain');assert.equal(uncertainSends,1);
 await assert.rejects(credits.close(db,{orgId:'o',campaignId:'c2'}),e=>e.code==='UNRESOLVED_DISPATCHES');
 docs.set('organizations/o/campaigns/c/recipients/r3',{status:'queued'});
 docs.set('organizations/o/contacts/r3',{phoneE164:'+22670000002',optedOut:false});
 docs.set('org_phone_optouts/'+digestPhone('+22670000002'),{optedOut:true});
 assert.equal((await dispatchSms({...input,contactId:'r3'})).state,'opted_out');assert.equal(sends,1);
 docs.set('organizations/o/campaigns/c3',{status:'sending'});
 docs.set('organizations/o/contacts/q1',{phoneE164:'+22670000003',optedOut:false});
 docs.set('organizations/o/contacts/q2',{phoneE164:'+22670000004',optedOut:false});
 docs.set('organizations/o/campaigns/c3/recipients/q1',{status:'queued'});
 docs.set('organizations/o/campaigns/c3/recipients/q2',{status:'queued'});
 await credits.reserve(db,{orgId:'o',campaignId:'c3',credits:2});
 let competingSends=0; const compete={...input,campaignId:'c3',sendOnce:async()=>{competingSends++;return {providerMessageId:'accepted'};}};
 const competing=await Promise.all([dispatchSms({...compete,contactId:'q1'}),dispatchSms({...compete,contactId:'q2'})]);
 assert.equal(competingSends,1);assert(competing.some(x=>x.state==='insufficient_reservation'));
 docs.set('organizations/o/campaigns/readrace',{status:'sending'});
 docs.set('organizations/o/contacts/read-contact',{phoneE164:'+22670000005',optedOut:false});
 docs.set('organizations/o/campaigns/readrace/recipients/read-contact',{status:'queued',appMessageId:'app-msg',appRecipientUid:'reader'});
 docs.set('messages/app-msg',{orgId:'o',campaignId:'readrace',receiverId:'reader',status:'seen'});
 await credits.reserve(db,{orgId:'o',campaignId:'readrace',credits:2});
 assert.equal((await dispatchSms({...input,campaignId:'readrace',contactId:'read-contact'})).state,'read_in_app');assert.equal(sends,1);
 assert.equal((await credits.close(db,{orgId:'o',campaignId:'readrace'})).refunded,2);
 docs.set('organizations/o/campaigns/conflict',{status:'sending'});docs.set('organizations/o/contacts/conflict',{phoneE164:'+22670000006',optedOut:false});
 docs.set('organizations/o/campaigns/conflict/recipients/conflict',{status:'queued'});await credits.reserve(db,{orgId:'o',campaignId:'conflict',credits:2});
 let conflictingAttempts=0;const bad={...input,campaignId:'conflict',contactId:'conflict',sendOnce:async()=>{conflictingAttempts++;return{providerMessageId:'mock-1'};}};
 await assert.rejects(dispatchSms(bad),e=>e.code==='PROVIDER_ID_CONFLICT');assert.equal((await dispatchSms(bad)).state,'uncertain');assert.equal(conflictingAttempts,1);
 console.log('Campaign dispatch: PASS (duplicate execution, limited funds, debit idempotence, uncertain outcome, opt-out; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1});
