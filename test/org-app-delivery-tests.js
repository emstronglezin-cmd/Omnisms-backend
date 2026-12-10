'use strict';
const assert=require('assert'),{deliverApp,messageId,fallbackMinutes}=require('../services/orgAppDelivery'),{digestPhone}=require('../services/orgCampaignDispatch');
const docs=new Map();let lock=Promise.resolve();
function snapshot(path){return{exists:docs.has(path),id:path.split('/').at(-1),data:()=>structuredClone(docs.get(path))};}
function ref(path){return{path,id:path.split('/').at(-1),collection:n=>collection(path+'/'+n),get:async()=>snapshot(path)};}
function collection(path,filters=[],max=100){
 return{doc:id=>ref(path+'/'+id),where:(field,op,value)=>collection(path,[...filters,[field,op,value]],max),orderBy:()=>collection(path,filters,max),limit:n=>collection(path,filters,n),get:async()=>({docs:[...docs.entries()].filter(([p,v])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&filters.every(([k,op,x])=>op==='=='?v[k]===x:op==='<='?v[k]<=x:false)).slice(0,max).map(([p])=>snapshot(p))})};
}
function apply(path,patch,merge){const d=merge?structuredClone(docs.get(path)||{}):{};for(const [key,v] of Object.entries(patch)){const bits=key.split('.');let target=d;for(const p of bits.slice(0,-1))target=target[p]??={};const k=bits.at(-1);target[k]=v?.constructor?.name==='NumericIncrementTransform'?(target[k]||0)+v.operand:structuredClone(v);}docs.set(path,d);}
const db={collection,runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>snapshot(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o])};const result=await fn(tx);for(const [op,path,v,o] of ops){if(op==='create'&&docs.has(path))throw Error('exists');if(op==='update'&&!docs.has(path))throw Error('missing');apply(path,v,op==='update'||o?.merge);}return result;});lock=task.catch(()=>{});return task;}};

(async()=>{
 assert.equal(fallbackMinutes(),30);assert.throws(()=>fallbackMinutes('0'),e=>e.code==='INVALID_FALLBACK_PERIOD');
 const root='organizations/o',camp=root+'/campaigns/c',person=root+'/contacts/p',recipient=camp+'/recipients/p';
 docs.set(root,{name:'École'});docs.set(camp,{status:'sending',channelPolicy:'app_then_sms',createdBy:'owner',counts:{sentApp:0}});
 docs.set(person,{phoneE164:'+22670000000',linkedUserUid:'user',optedOut:false});docs.set('users/user',{phone:'+22670000000',phoneVerified:true});docs.set(recipient,{status:'queued'});
 let pushes=0;const input={db,orgId:'o',campaignId:'c',contactId:'p',message:'Bonjour',now:100000,sendPush:async()=>{pushes++;}};
 const results=await Promise.all(Array.from({length:8},()=>deliverApp(input)));
 assert.equal(results.filter(x=>x.state==='sent').length,1);assert.equal(pushes,1);const id=messageId('o','c','p');
 assert.equal(docs.get('messages/'+id).receiverId,'user');assert.equal(docs.get(camp).counts.sentApp,1);assert.equal(docs.get(recipient).fallbackAt,1900000);
 docs.set(root+'/contacts/q',{phoneE164:'+22670000001',linkedUserUid:'other'});docs.set('users/other',{phone:'+22670000001',phoneVerified:true});docs.set(camp+'/recipients/q',{status:'queued'});
 docs.set('org_phone_optouts/'+digestPhone('+22670000001'),{optedOut:true});assert.equal((await deliverApp({...input,contactId:'q'})).state,'opted_out');assert.equal(pushes,1);
 docs.delete('org_phone_optouts/'+digestPhone('+22670000001'));docs.set('users/other',{phone:'+22670000001',phoneVerified:false});assert.equal((await deliverApp({...input,contactId:'q'})).state,'unlinked');assert.equal(pushes,1);
 console.log('Organization in-app delivery: PASS (one message/push, opt-out, verified linkage; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1});
