'use strict';
const assert=require('assert'),crypto=require('crypto');
const groups={l1:[{id:'a',phoneE164:'+22670000000',displayName:'Awa Diallo',customFields:{classe:'CP'}},{id:'b',phoneE164:'+22670000001',displayName:'B',optedOut:true}],l2:[{id:'c',phoneE164:'+22670000000',displayName:'Duplicate'},{id:'d',phoneE164:'+22670000002',displayName:'D'}]};
const id=require.resolve('../services/orgListResolver');require.cache[id]={id,filename:id,loaded:true,exports:{resolveContacts:async(_db,_ref,data)=>groups[data.key]}};
const {buildCampaignPlan}=require('../services/orgCampaignPlan');
const lists={l1:{key:'l1'},l2:{key:'l2'}};const stop=crypto.createHash('sha256').update('+22670000002').digest('hex');
const db={collection:n=>({doc:id=>({path:n+'/'+id})}),getAll:async(...refs)=>refs.map(r=>r.path.startsWith('lists/')?{exists:!!lists[r.path.slice(6)],data:()=>lists[r.path.slice(6)]}:{exists:r.path==='org_phone_optouts/'+stop,data:()=>({optedOut:true})})};
const org={collection:()=>({doc:id=>({path:'lists/'+id})})};
(async()=>{
 const input={body:'Bonjour {prenom} {nom} {classe}',listIds:['l1','l2'],channelPolicy:'sms_only'};
 const plan=await buildCampaignPlan(db,org,input);assert.equal(plan.recipients.length,1);assert.equal(plan.recipients[0].preparedMessage,'Bonjour Awa Diallo CP');assert.equal(plan.recipients[0].preparedSegments,1);assert(!JSON.stringify(plan).includes('+22670000000'));assert.equal(plan.optedOut,2);assert.equal(plan.worstCaseCredits,1);
 const app=await buildCampaignPlan(db,org,{...input,channelPolicy:'app_only'});assert.equal(app.worstCaseCredits,0);
 const original=groups.l1[0].customFields.classe;groups.l1[0].customFields.classe='x'.repeat(10001);
 const oversized=await buildCampaignPlan(db,org,{...input,listIds:['l1']});assert.equal(oversized.recipients.length,0);assert.equal(oversized.invalid,1);assert.equal(oversized.worstCaseCredits,0);groups.l1[0].customFields.classe=original;
 await assert.rejects(buildCampaignPlan(db,org,{...input,listIds:['missing']}),e=>e.code==='LIST_NOT_FOUND');
 await assert.rejects(buildCampaignPlan(db,org,{...input,listIds:['l1','l1']}),e=>e.code==='INVALID_SELECTION');
 console.log('Campaign plan: PASS (selection, personalization, dedup, global STOP, cost; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1});
