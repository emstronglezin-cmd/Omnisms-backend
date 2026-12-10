'use strict';
/** Tests — Reprise des échecs d'une campagne organisation (Firestore simulé).
 *  Couvre : relance des finalisés « failed », réouverture de réservation
 *  fermée avec écriture comptable dédiée, re-vérification STOP/contact,
 *  destinataire coincé « queued » (budget épuisé), refus d'ambiguïté
 *  (claimed>0), refus d'états non reprises, complétion par le worker. */
const assert=require('assert'),crypto=require('crypto');
const {retryFailedRecipients}=require('../services/orgCampaignRetry');
const {createCampaignWorker}=require('../workers/campaignWorker');
const {digestPhone}=require('../services/orgCampaignDispatch');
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
const taskOf=(o,c,r)=>'org_campaign_outbox/'+outboxId(o,c,r);
const resvOf=(o,c)=>'org_credit_reservations/'+digest(o,c);

(async()=>{
 let sends=0,lastBody=null;
 const worker=createCampaignWorker({db,queue:{registerInlineHandler:()=>{},createWorker:()=>null,addJob:async()=>({queued:false})},provider:{send:async(msg)=>{sends++;lastBody=msg.body;return{providerMessageId:'gw-'+sends};}},instanceId:'w'});

 /* ── Scénario A : campagne « failed » → relance des échecs ── */
 docs.set('organizations/o',{name:'Org',ownerUid:'u'});
 docs.set('organizations/o/members/u',{role:'owner'});
 docs.set(CP,{status:'failed',channelPolicy:'sms_only',retryCount:0,finishedAt:'2026-01-01T00:00:00Z',counts:{total:3,queued:0,sentSms:1,delivered:1,failed:2,optedOut:0,invalid:0}});
 docs.set(CP+'/recipients/r1',{status:'sent',countedOutcome:'sent'});
 docs.set(CP+'/recipients/r2',{status:'failed',countedOutcome:'failed',preparedMessage:'Bonjour Awa',preparedSegments:1,preparedPhoneHash:digestPhone('+22670000002')});
 docs.set(CP+'/recipients/r3',{status:'failed',countedOutcome:'failed',preparedMessage:'Bonjour Fatou',preparedSegments:2,preparedPhoneHash:digestPhone('+22670000003')});
 docs.set('organizations/o/contacts/r2',{phoneE164:'+22670000002',displayName:'Awa'});
 docs.set('organizations/o/contacts/r3',{phoneE164:'+22670000003',displayName:'Fatou'});
 docs.set('org_phone_optouts/'+digestPhone('+22670000003'),{optedOut:true}); // STOP depuis l'échec
 docs.set(taskOf('o','c','r2'),{orgId:'o',campaignId:'c',contactId:'r2',status:'failed',attempts:5,availableAt:0,leaseOwner:null,leaseId:null,leaseUntil:0});
 docs.set(taskOf('o','c','r3'),{orgId:'o',campaignId:'c',contactId:'r3',status:'failed',attempts:5,availableAt:0,leaseOwner:null,leaseId:null,leaseUntil:0});
 docs.set(resvOf('o','c'),{orgId:'o',campaignId:'c',total:3,remaining:0,claimed:0,consumed:1,refunded:2,status:'closed'});
 docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:8,reserved:0});

 const result=await retryFailedRecipients(db,{orgId:'o',campaignId:'c',actorUid:'u'});
 assert.deepEqual({retried:result.retried,skippedOptOut:result.skippedOptOut,skippedInvalid:result.skippedInvalid,reservedCredits:result.reservedCredits},{retried:1,skippedOptOut:1,skippedInvalid:0,reservedCredits:1});
 const camp=docs.get(CP);
 assert.equal(camp.status,'sending');
 assert.equal(camp.finishedAt,null);
 assert.equal(camp.retryCount,1);
 assert.equal(camp.counts.failed,0);   // 2 échecs : 1 relancé → queued, 1 STOP → optedOut
 assert.equal(camp.counts.queued,1);
 assert.equal(camp.counts.optedOut,1);
 assert.equal(docs.get(CP+'/recipients/r2').status,'queued');
 assert.equal(docs.get(CP+'/recipients/r2').countedOutcome,null);
 assert.equal(docs.get(taskOf('o','c','r2')).status,'pending');
 assert.equal(docs.get(taskOf('o','c','r2')).attempts,0);
 assert.equal(docs.get(CP+'/recipients/r3').status,'skipped_optout');
 assert.equal(docs.get(taskOf('o','c','r3')).status,'cancelled');
 const resv=docs.get(resvOf('o','c'));
 assert.equal(resv.status,'open');assert.equal(resv.remaining,1);assert.equal(resv.retryOf,1);
 const bal=docs.get('credit_balances/org:o');
 assert.equal(bal.balance,7);assert.equal(bal.reserved,1);
 const ledger='credit_ledger/org-'+digest('RESERVATION','o','c','retry-1');
 assert.equal(docs.get(ledger).delta,-1);
 console.log('PASS retry: échecs relancés, STOP re-vérifié, réservation rouverte (comptabilité dédiée)');

 /* ── Le worker termine le destinataire relancé (capturé sur la réservation rouverte) ── */
 const out=await worker.process({data:{orgId:'o',campaignId:'c',contactId:'r2'}});
 assert.equal(out.status,'done');assert.equal(sends,1);assert.equal(lastBody,'Bonjour Awa');
 const done=docs.get(CP);
 assert.equal(done.status,'done');
 assert.equal(done.counts.sentSms,2);assert.equal(done.counts.queued,0);
 assert.equal(docs.get('credit_balances/org:o').balance,7);   // capturé (reserved 0)
 assert.equal(docs.get('credit_balances/org:o').reserved,0);
 assert.equal(docs.get(resvOf('o','c')).status,'closed');     // close() sur réservation rouverte
 console.log('PASS retry: worker complète la relance (envoi, capture, close)');

 /* ── Scénario B : relance pendant « sending » avec claimed>0 → réconciliation ── */
 docs.set('organizations/o/campaigns/k',{status:'sending',channelPolicy:'sms_only',counts:{total:2,queued:1,sentSms:0,delivered:0,failed:1,optedOut:0,invalid:0}});
 docs.set('organizations/o/campaigns/k/recipients/rb',{status:'failed',countedOutcome:'failed',preparedMessage:'Salut',preparedSegments:1,preparedPhoneHash:digestPhone('+22670000009')});
 docs.set('organizations/o/contacts/rb',{phoneE164:'+22670000009'});
 docs.set(taskOf('o','k','rb'),{orgId:'o',campaignId:'k',contactId:'rb',status:'failed',attempts:5,availableAt:0,leaseOwner:null,leaseId:null,leaseUntil:0});
 docs.set(resvOf('o','k'),{orgId:'o',campaignId:'k',total:2,remaining:1,claimed:1,consumed:0,status:'open'});
 await assert.rejects(()=>retryFailedRecipients(db,{orgId:'o',campaignId:'k',actorUid:'u'}),err=>err.code==='RECONCILIATION_REQUIRED');
 console.log('PASS retry: claimed>0 → RECONCILIATION_REQUIRED (ambigu jamais relancé)');

 /* ── Scénario C : destinataire coincé « queued » (budget épuisé, pas de finalisation) ── */
 docs.set('organizations/o/campaigns/m',{status:'sending',channelPolicy:'sms_only',counts:{total:1,queued:1,sentSms:0,delivered:0,failed:0,optedOut:0,invalid:0}});
 docs.set('organizations/o/campaigns/m/recipients/rs',{status:'queued',preparedMessage:'Direct',preparedSegments:1,preparedPhoneHash:digestPhone('+22670000008')});
 docs.set('organizations/o/contacts/rs',{phoneE164:'+22670000008'});
 docs.set(taskOf('o','m','rs'),{orgId:'o',campaignId:'m',contactId:'rs',status:'failed',attempts:5,availableAt:0,leaseOwner:null,leaseId:null,leaseUntil:0});
 docs.set(resvOf('o','m'),{orgId:'o',campaignId:'m',total:1,remaining:1,claimed:0,consumed:0,status:'open'});
 const stuck=await retryFailedRecipients(db,{orgId:'o',campaignId:'m',actorUid:'u'});
 assert.deepEqual({retried:stuck.retried,reservedCredits:stuck.reservedCredits},{retried:1,reservedCredits:0}); // crédits déjà réservés
 assert.equal(docs.get(taskOf('o','m','rs')).status,'pending');
 assert.equal(docs.get('organizations/o/campaigns/m').counts.queued,1);
 console.log('PASS retry: queued coincé réouvert sans double réservation');

 /* ── Scénario D : états non reprises + rôle ── */
 docs.set('organizations/o/campaigns/x',{status:'done',counts:{total:1,queued:0,sentSms:1,delivered:1,failed:0,optedOut:0,invalid:0}});
 await assert.rejects(()=>retryFailedRecipients(db,{orgId:'o',campaignId:'x',actorUid:'u'}),err=>err.code==='INVALID_CAMPAIGN_STATE');
 docs.set('organizations/o/campaigns/y',{status:'cancelled',counts:{total:1,queued:0,sentSms:0,delivered:0,failed:0,optedOut:0,invalid:1,cancelled:1}});
 await assert.rejects(()=>retryFailedRecipients(db,{orgId:'o',campaignId:'y',actorUid:'u'}),err=>err.code==='INVALID_CAMPAIGN_STATE');
 await assert.rejects(()=>retryFailedRecipients(db,{orgId:'o',campaignId:'c',actorUid:'ghost'}),err=>err.code==='FORBIDDEN');
 console.log('PASS retry: done/cancelled → 409 ; non-membre → 403');

 console.log('Organization campaign retry: PASS (Firestore simulé, aucun envoi réel)');
})().catch(e=>{console.error(e);process.exitCode=1});
