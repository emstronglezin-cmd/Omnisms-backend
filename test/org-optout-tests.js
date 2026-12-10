'use strict';
const assert=require('assert');
const {isStop,markOptOut}=require('../services/orgOptOut');
const phone='+22670000000'; const docs=new Map([
 ['organizations/a/contacts/1',{phoneE164:phone,optedOut:false}],
 ['organizations/b/contacts/2',{phoneE164:phone,optedOut:true}],
 ['other/a/contacts/3',{phoneE164:phone,optedOut:false}],
]);
let marker=null;
const db={
 collection:()=>({doc:id=>({set:async val=>{marker={id,...val}}})}),
 collectionGroup:()=>({where:(_f,_op,v)=>({orderBy:()=>({limit:()=>({get:async()=>({docs:[...docs.entries()].filter(([,d])=>d.phoneE164===v).map(([path,data])=>({ref:{path},data:()=>data}))})})})})}),
 batch:()=>{const writes=[];return {update:(ref,data)=>writes.push([ref.path,data]),commit:async()=>{for(const [p,d] of writes) docs.set(p,{...docs.get(p),...d});}};}
};
(async()=>{
 for(const x of ['STOP',' stop ','ARRÊT','arret'])assert(isStop(x));
 for(const x of ['stop now','',null,'redemarrer'])assert(!isStop(x));
 const r=await markOptOut(db,phone);assert.equal(r.updated,1);assert.equal(marker.optedOut,true);assert(!JSON.stringify(marker).includes(phone));
 assert.equal(docs.get('organizations/a/contacts/1').optedOut,true);
 assert.equal(docs.get('other/a/contacts/3').optedOut,false);
 assert.equal((await markOptOut(db,phone)).updated,0);
 await assert.rejects(markOptOut(db,'not a phone'),e=>e.code==='INVALID_PHONE');
 console.log('Opt-out primitives: PASS (exact STOP, org-only propagation, idempotence; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1});
