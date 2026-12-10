'use strict';
const assert = require('assert');
const express = require('express');
const http = require('http');
const documents = new Map(); let counter = 0;
function doc(path) {
 return { id:path.split('/').pop(), path, collection:n => collection(path+'/'+n),
  async get() { return { id:this.id, exists:documents.has(path), data:()=>documents.get(path) }; },
  async create(value) { if(documents.has(path))throw Error('exists');documents.set(path,structuredClone(value)); },
  async update(obj) { const current=documents.get(path); for (const [key,value] of Object.entries(obj)) { const parts=key.split('.'); if (parts.length===2) current[parts[0]][parts[1]]=value; else current[key]=value; } } };
}
function collection(path) { return { doc:id => doc(path+'/'+(id || 'id'+(++counter))), where:(field,_op,value)=>({limit:n=>({get:async()=>({docs:[...documents.entries()].filter(([p,d])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&d[field]===value).slice(0,n).map(([p])=>({id:p.split('/').pop(),data:()=>documents.get(p),ref:doc(p)}))})})}) }; }
const db = { collection, async runTransaction(fn) { const writes=[]; const result=await fn({get:r=>r.get(),create:(r,d)=>writes.push(['create',r.path,structuredClone(d)]),update:(r,d)=>writes.push(['update',r.path,structuredClone(d)]),set:(r,d,o)=>writes.push(['set',r.path,structuredClone(d),o]),delete:r=>writes.push(['delete',r.path])});for (const [op,p,d,o] of writes) {if(op==='delete')documents.delete(p);else if(op==='update'||(op==='set'&&o?.merge))documents.set(p,{...documents.get(p),...d});else documents.set(p,d);}return result; } };
const auth=(req,res,next)=>{if (!req.headers.authorization) return res.status(401).json({error:'auth'});req.user={uid:req.headers.authorization};next();};
for (const [p,exports] of [['../config/firebase',db],['../middleware/firebaseAuth',auth]]) {const id=require.resolve(p);require.cache[id]={id,filename:id,loaded:true,exports};}
const app=express();app.use(express.json());app.use('/api/orgs',require('../routes/orgApi'));const server=http.createServer(app);
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const root=`http://127.0.0.1:${server.address().port}/api/orgs`;
 async function req(method,path,body,user) {const r=await fetch(root+path,{method,headers:{'content-type':'application/json',...(user?{authorization:user}:{})},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,data:await r.json()};}
 assert.equal((await req('POST','',{name:'School',type:'school'})).status,401);
 assert.equal((await req('POST','',{name:'School',type:'wrong'},'owner')).status,400);
 const created=await req('POST','',{name:'School',type:'school'},'owner');assert.equal(created.status,201);
 const id=created.data.id;assert.equal(documents.get(`organizations/${id}/members/owner`).role,'owner');
 assert.equal((await req('GET','/'+id,null,'stranger')).status,404);
 documents.set(`organizations/${id}/members/sender`,{role:'sender'});
 // Real composition: authenticated role checks must cover every sub-router,
 // including endpoints that are intentionally unavailable.
 assert.equal((await req('GET','/'+id+'/templates',null,'stranger')).status,404);
 const template=await req('POST','/'+id+'/templates',{name:'Greeting',body:'Bonjour'},'owner');
 assert.equal(template.status,201);assert.equal((await req('GET','/'+id+'/templates/'+template.data.id,null,'sender')).status,200);
 const contact=await req('POST','/'+id+'/contacts',{displayName:'Awa',phoneE164:'70000003'},'owner');
 assert.equal(contact.status,201);assert.equal((await req('GET','/'+id+'/contacts/'+contact.data.id,null,'stranger')).status,404);
 assert.equal((await req('POST','/'+id+'/campaigns/example/send',{},'owner')).data.code,'CAMPAIGN_DELIVERY_UNAVAILABLE');
 assert.equal((await req('POST','/'+id+'/credits/checkout',{packId:'no-price'},'owner')).data.code,'CHECKOUT_UNAVAILABLE');

 assert.equal((await req('PATCH','/'+id,{name:'No'},'sender')).status,403);
 assert.equal((await req('PATCH','/'+id,{name:'Updated'},'owner')).data.name,'Updated');
 // An active status alone is not evidence of phone ownership.
 documents.set('users/unverified',{phone:'+22670000004',status:'active'});
 assert.equal((await req('POST','/'+id+'/members/invite',{phoneE164:'+22670000004',role:'sender'},'owner')).data.code,'INVITATION_SMS_UNAVAILABLE');
 assert(!documents.has(`organizations/${id}/members/unverified`));
 documents.set('users/newuser',{phone:'+22670000000',phoneVerified:true});
 assert.equal((await req('POST','/'+id+'/members/invite',{phoneE164:'+22670000000',role:'sender'},'sender')).status,403);
 assert.equal((await req('POST','/'+id+'/members/invite',{phoneE164:'+22670000000',role:'sender'},'owner')).status,200);
 assert.equal(documents.get(`organizations/${id}/members/newuser`).role,'sender');
 assert.equal((await req('POST','/'+id+'/members/invite',{phoneE164:'+22670000000',role:'sender'},'owner')).status,409);
 assert.equal((await req('DELETE','/'+id+'/members/owner',null,'owner')).data.code,'OWNER_TRANSFER_REQUIRED');
 assert.equal((await req('POST','/'+id+'/members/newuser/transfer-ownership',{},'sender')).status,403);
 assert.equal((await req('POST','/'+id+'/members/no-one/transfer-ownership',{},'owner')).status,404);
 assert.equal((await req('POST','/'+id+'/members/owner/transfer-ownership',{},'owner')).status,409);
 assert.equal((await req('POST','/'+id+'/members/newuser/transfer-ownership',{},'owner')).status,200);
 assert.equal(documents.get(`organizations/${id}`).ownerUid,'newuser');
 assert.equal(documents.get(`organizations/${id}/members/newuser`).role,'owner');
 assert.equal(documents.get(`organizations/${id}/members/owner`).role,'admin');
 assert.equal((await req('DELETE','/'+id+'/members/newuser',null,'owner')).data.code,'OWNER_TRANSFER_REQUIRED');
 assert.equal((await req('POST','/'+id+'/members/owner/transfer-ownership',{},'newuser')).status,200);
 assert.equal((await req('DELETE','/'+id+'/members/newuser',null,'owner')).status,200);
 assert.equal((await req('POST','/'+id+'/members/invite',{phoneE164:'+22670000001',role:'sender'},'owner')).data.code,'INVITATION_SMS_UNAVAILABLE');
 console.log('Org API: PASS (real route composition, auth, RBAC, CRUD and fail-closed SMS/checkout; simulated database)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close(()=>process.exit(process.exitCode||0)));
