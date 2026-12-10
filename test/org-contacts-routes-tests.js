'use strict';
const assert=require('assert');const express=require('express');const http=require('http');const crypto=require('crypto');
const docs=new Map();let counter=0,queue=Promise.resolve();
function ref(path){return {path,id:path.split('/').pop(),collection:name=>collection(path+'/'+name),get:async()=>snap(path)};}
function collection(path){return {doc:id=>ref(path+'/'+(id||'id'+(++counter)))};}
function snap(path){return {exists:docs.has(path),id:path.split('/').pop(),data:()=>structuredClone(docs.get(path))};}
const db={collection,runTransaction(fn){const job=queue.then(async()=>{
 const writes=[];const tx={get:async r=>snap(r.path),set:(r,v,o)=>writes.push(['set',r.path,structuredClone(v),o]),create:(r,v)=>writes.push(['create',r.path,structuredClone(v)]),delete:r=>writes.push(['delete',r.path])};
 const result=await fn(tx);const next=new Map(docs);
 for(const [op,p,v,o] of writes){if(op==='delete'){next.delete(p);continue;}if(op==='create'&&next.has(p))throw Error('exists');next.set(p,o?.merge?{...next.get(p),...v}:v);}
 docs.clear();for(const [p,v] of next)docs.set(p,v);return result;});queue=job.catch(()=>{});return job;}};
const auth=()=> (req,res,next)=>{if(!req.headers.authorization)return res.status(401).json({code:'UNAUTHENTICATED'});if(req.headers.authorization==='stranger')return res.status(404).json({code:'NOT_FOUND'});req.orgRef=ref('organizations/'+req.params.orgId);next();};
for(const [p,exports] of [['../config/firebase',db],['../middleware/requireOrgRole',auth]]){const id=require.resolve(p);require.cache[id]={id,filename:id,loaded:true,exports};}
const app=express();app.use(express.json());app.use('/api/orgs/:orgId/contacts',require('../routes/orgContacts'));const server=http.createServer(app);
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}/api/orgs/o/contacts`;
 async function call(method,path,data,user='member'){const res=await fetch(base+path,{method,headers:{'content-type':'application/json',...(user?{authorization:user}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:res.status,data:await res.json()};}
 assert.equal((await call('POST','',{displayName:'Awa',phoneE164:'70000000'},null)).status,401);
 assert.equal((await call('POST','',{displayName:'Awa',phoneE164:'bad'})).status,400);
 assert.equal((await call('POST','',{displayName:'Awa',phoneE164:'70000000',linkedUserUid:'attacker'})).status,400);
 const c=await call('POST','',{displayName:'Awa',phoneE164:'70000000'});assert.equal(c.status,201);assert.equal(c.data.phoneE164,'+22670000000');const id=c.data.id;
 assert.equal((await call('POST','',{displayName:'duplicate',phoneE164:'+22670000000'})).status,409);
 assert.equal((await call('GET','/'+id,null,'stranger')).status,404);
 assert.equal((await call('PATCH','/'+id,{optedOut:true})).data.optedOut,true);
 assert.equal((await call('PATCH','/'+id,{optedOut:false})).status,409);
 assert.equal((await call('DELETE','/'+id)).status,200);
 const again=await call('POST','',{displayName:'Awa',phoneE164:'70000000'});assert.equal(again.data.optedOut,true,'deletion cannot erase opt-out');
 const hash=crypto.createHash('sha256').update('+22670000001').digest('hex');docs.set('org_phone_optouts/'+hash,{optedOut:true});
 const global=await call('POST','',{displayName:'B',phoneE164:'70000001'});assert.equal(global.data.optedOut,true,'global stop preserved');
 const form=new FormData();form.append('file',new Blob(['name,phone,tags\nOne,70000003,parents\nDuplicate,+22670000003,parents\nInvalid,notaphone,\n'],{type:'text/csv'}),'contacts.csv');
 let imported=await fetch(base+'/import',{method:'POST',headers:{authorization:'member'},body:form});let report=await imported.json();assert.equal(imported.status,200);assert.equal(report.imported,1);assert.equal(report.duplicates,1);assert.equal(report.invalid.length,1);
 const before=docs.size;const large=new FormData();large.append('file',new Blob(['name,phone\n'+Array.from({length:501},()=>`Repeat,70000004`).join('\n')],{type:'text/csv'}),'large.csv');
 imported=await fetch(base+'/import',{method:'POST',headers:{authorization:'member'},body:large});report=await imported.json();assert.equal(imported.status,503);assert.equal(report.code,'ASYNC_IMPORT_UNAVAILABLE');assert.equal(docs.size,before);
 console.log('Org contacts: PASS (authentication, dedup, validation, opt-out, CSV and safe large-import refusal; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close(()=>process.exit(process.exitCode||0)));
