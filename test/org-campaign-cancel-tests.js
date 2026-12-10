'use strict';
/** Tests — Annulation transactionnelle de campagne organisation (Firestore simulé).
 *  Couvre : remboursement du seul reste prouvé inutilisé, annulation des
 *  tâches pending, respect par le worker, idempotence, refus d'états finaux,
 *  capture sur réservation annulée (envoi déjà remis au fournisseur). */
const assert=require('assert'),crypto=require('crypto');
const {cancelCampaign}=require('../services/orgCampaignCancel');
const {createCampaignWorker}=require('../workers/campaignWorker');
const credits=require('../services/orgCreditsLedger');
process.env.LOG_LEVEL='error';

const docs=new Map();let lock=Promise.resolve();
function snapshot(path){return{exists:docs.has(path),id:path.split('/').at(-1),data:()=>structuredClone(docs.get(path))};}
function ref(path){return{path,id:path.split('/').at(-1),collection:n=>collection(path+'/'+n),get:async()=>snapshot(path)};}
function collection(path,filters=[],max=100){
 return{doc:id=>ref(path+'/'+id),where:(field,op,value)=>collection(path,[...filters,[field,op,value]],max),orderBy:()=>collection(path,filters,max),limit:n=>collection(path,filters,n),get:async()=>({docs:[...docs.entries()].filter(([p,v])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&filters.every(([k,op,x])=>op==='=='?v[k]===x:false)).slice(0,max).map(([p])=>snapshot(p))})};
}
function apply(path,patch,merge){const d=merge?structuredClone(docs.get(path)||{}):{};for(const [key,v] of Object.entries(patch)){const bits=key.split('.');let target=d;for(const p of bits.slice(0,-1))target=target[p]??={};const k=bits.at(-1);if(v===null){delete target[k];continue;}target[k]=v?.constructor?.name==='NumericIncrementTransform'?(target[k]||0)+v.operand:structuredClone(v);}docs.set(path,d);}
const db={collection,runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>snapshot(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o]),delete:r=>ops.push(['delete',r.path])};const result=await fn(tx);for(const [op,path,v,o] of ops){if(op==='create'&&docs.has(path))throw Error('exists');if(op==='update'&&!docs.has(path))throw Error('missing');if(op==='delete'){docs.delete(path);continue;}apply(path,v,op==='update'||o?.merge);}return result;});lock=task.catch(()=>{});return task;}};
db.getAll=async(...refs)=>refs.map(r=>snapshot(r.path));

const digest=(...parts)=>crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const outboxId=(o,c,r)=>digest(o,c,r);
const CP='organizations/o/campaigns/c';

(async()=>{
 let sends=0;
 const worker=createCampaignWorker({db,queue:{registerInlineHandler:()=>{},createWorker:()=>null,addJob:async()=>({queued:false})},provider:{send:async()=>{sends++;return{providerMessageId:'gateway'};}},instanceId:'w'});

 /* ── Scénario A : annulation d'une campagne « sending » ── */
 docs.set('organizations/o',{name:'Org',ownerUid:'u'});
 docs.set('organizations/o/members/u',{role:'owner'});
 docs.set(CP,{status:'sending',channelPolicy:'sms_only',counts:{total:3,queued:2,sentSms:1,delivered:0,failed:0,optedOut:0,invalid:0}});
 docs.set(CP+'/recipients/r1',{status:'sent',countedOutcome:'sent'});
 docs.set(CP+'/recipients/r2',{status:'queued',preparedMessage:'Salut',preparedSegments:1});
 docs.set(CP+'/recipients/r3',{status:'queued',preparedMessage:'Yo',preparedSegments:1});
 docs.set('org_campaign_outbox/'+outboxId('o','c','r2'),{orgId:'o',campaignId:'c',contactId:'r2',status:'pending',attempts:0,availableAt:0,leaseOwner:null,leaseId:null,leaseUntil:0});
 docs.set('org_campaign_outbox/'+outboxId('o','c','r3'),{orgId:'o',campaignId:'c',contactId:'r3',status:'leased',attempts:1,availableAt:0,leaseOwner:'w1',leaseId:'l1',leaseUntil:9999999999999});
 docs.set('org_credit_reservations/'+digest('o','c'),{orgId:'o',campaignId:'c',total:3,remaining:2,claimed:1,consumed:1,status:'open'});
 docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:7,reserved:3});

 const result=await cancelCampaign(db,{orgId:'o',campaignId:'c',actorUid:'u'});
 assert.equal(result.status,'cancelled');
 assert.equal(result.cancelledRecipients,2);
 // remaining(2) inclut le claimed(1) : remboursable = 2-1 = 1 (r2 seulement ;
 // l'unité de r3 est « claimed », envoi remis au fournisseur → réconciliation).
 assert.equal(result.refundedCredits,1);
 assert.equal(result.claimedCredits,1);
 const camp=docs.get(CP);
 assert.equal(camp.status,'cancelled');
 assert.equal(camp.counts.queued,0);
 assert.equal(camp.counts.cancelled,2);
 assert.equal(docs.get(CP+'/recipients/r1').status,'sent');
 assert.equal(docs.get(CP+'/recipients/r2').status,'cancelled');
 assert.equal(docs.get(CP+'/recipients/r3').status,'cancelled');
 assert.equal(docs.get('org_campaign_outbox/'+outboxId('o','c','r2')).status,'cancelled'); // pending → annulée
 assert.equal(docs.get('org_campaign_outbox/'+outboxId('o','c','r3')).status,'leased');   // in-flight → au worker
 const balance=docs.get('credit_balances/org:o');
 assert.equal(balance.balance,8);   // 7 + 1 remboursé
 assert.equal(balance.reserved,2);  // 3 - 1 : le claimed(1) reste réservé pour réconciliation
 const reservation=docs.get('org_credit_reservations/'+digest('o','c'));
 assert.equal(reservation.status,'cancelled');
 assert.equal(reservation.remaining,1); // = claimed conservé
 assert.equal(reservation.refunded,1);
 console.log('PASS cancel: sending → cancelled, refund prouvé, tâches pending annulées');

 /* ── Idempotence ── */
 const again=await cancelCampaign(db,{orgId:'o',campaignId:'c',actorUid:'u'});
 assert.equal(again.alreadyDone,true);
 assert.equal(docs.get('credit_balances/org:o').balance,8); // aucun double remboursement
 console.log('PASS cancel: idempotence sans double remboursement');

 /* ── Le worker respecte l'annulation (aucun envoi) ── */
 // Tâche terminale déjà annulée → TERMINAL, aucun traitement.
 const r2t=await worker.process({data:{orgId:'o',campaignId:'c',contactId:'r2'}});
 assert.equal(r2t.status,'skipped');assert.equal(r2t.reason,'TERMINAL');assert.equal(sends,0);
 // Tâche « échappée » au marquage (course de lease) : le worker la clôture
 // en « cancelled » sans aucun envoi, grâce à la vérification de campagne.
 docs.set('org_campaign_outbox/'+outboxId('o','c','r2'),{orgId:'o',campaignId:'c',contactId:'r2',status:'pending',attempts:0,availableAt:0,leaseOwner:null,leaseId:null,leaseUntil:0});
 docs.set(CP+'/recipients/r2',{status:'queued',preparedMessage:'Salut',preparedSegments:1});
 const r2=await worker.process({data:{orgId:'o',campaignId:'c',contactId:'r2'}});
 assert.equal(r2.status,'cancelled');assert.equal(sends,0);
 assert.equal(docs.get('org_campaign_outbox/'+outboxId('o','c','r2')).status,'cancelled');
 assert.equal(docs.get(CP+'/recipients/r2').status,'cancelled');
 // Lease valide d'un autre worker → intact (il clôturera lui-même).
 const r3=await worker.process({data:{orgId:'o',campaignId:'c',contactId:'r3'}});
 assert.equal(r3.status,'skipped');assert.equal(r3.reason,'LEASED');assert.equal(sends,0);
 console.log('PASS cancel: worker → tâche cancelled / lease intact, 0 envoi');

 /* ── Envoi déjà remis au fournisseur : capture sur réservation annulée ── */
 await credits.capture(db,{orgId:'o',campaignId:'c',recipientId:'r3',credits:1,requireClaimed:true});
 const after=docs.get('credit_balances/org:o');
 assert.equal(after.balance,8);assert.equal(after.reserved,1); // claimed débité (2→1), jamais remboursé
 assert.equal(docs.get('org_credit_reservations/'+digest('o','c')).remaining,0);
 await assert.rejects(()=>credits.capture(db,{orgId:'o',campaignId:'c',recipientId:'r9',credits:1}),err=>err.code==='RESERVATION_CLOSED');
 console.log('PASS cancel: capture requireClaimed sur réservation annulée ; capture sans claim refusée');

 /* ── Scénario B : annulation d'un brouillon (aucun crédit) ── */
 docs.set('organizations/o/campaigns/d',{status:'draft',channelPolicy:'sms_only',counts:{total:5,queued:0,sentSms:0,delivered:0,failed:0,optedOut:0,invalid:0}});
 const draft=await cancelCampaign(db,{orgId:'o',campaignId:'d',actorUid:'u'});
 assert.equal(draft.status,'cancelled');assert.equal(draft.refundedCredits,0);
 assert.equal(docs.get('organizations/o/campaigns/d').status,'cancelled');
 console.log('PASS cancel: brouillon annulé sans écriture crédit');

 /* ── Scénario C : états finaux refusés + rôle refusé ── */
 docs.set('organizations/o/campaigns/e',{status:'done',counts:{total:1,queued:0,sentSms:1,delivered:1,failed:0,optedOut:0,invalid:0}});
 await assert.rejects(()=>cancelCampaign(db,{orgId:'o',campaignId:'e',actorUid:'u'}),err=>err.code==='INVALID_CAMPAIGN_STATE');
 await assert.rejects(()=>cancelCampaign(db,{orgId:'o',campaignId:'c',actorUid:'nobody'}),err=>err.code==='FORBIDDEN');
 console.log('PASS cancel: campagne done → 409 ; non-membre → 403');

 console.log('Organization campaign cancel: PASS (Firestore simulé, aucun envoi réel)');
})().catch(e=>{console.error(e);process.exitCode=1});
