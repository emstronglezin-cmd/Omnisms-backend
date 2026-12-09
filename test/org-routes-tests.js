'use strict';
const assert = require('assert');
const express = require('express');
const http = require('http');
const documents = new Map(); let counter = 0;
function doc(path) {
 return { id:path.split('/').pop(), path, collection:n => collection(path+'/'+n),
  async get() { return { id:this.id, exists:documents.has(path), data:()=>documents.get(path) }; },
  async update(obj) { const current=documents.get(path); for (const [key,value] of Object.entries(obj)) { const parts=key.split('.'); if (parts.length===2) current[parts[0]][parts[1]]=value; else current[key]=value; } } };
}
function collection(path) { return { doc:id => doc(path+'/'+(id || 'id'+(++counter))) }; }
const db = { collection, async runTransaction(fn) { const writes=[]; await fn({ create:(r,d)=>writes.push([r.path,structuredClone(d)]) }); for (const [p,d] of writes) documents.set(p,d); } };
const auth=(req,res,next)=>{if (!req.headers.authorization) return res.status(401).json({error:'auth'});req.user={uid:req.headers.authorization};next();};
for (const [p,exports] of [['../config/firebase',db],['../middleware/firebaseAuth',auth]]) {const id=require.resolve(p);require.cache[id]={id,filename:id,loaded:true,exports};}
const app=express();app.use(express.json());app.use('/api/orgs',require('../routes/orgs'));const server=http.createServer(app);
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const root=`http://127.0.0.1:${server.address().port}/api/orgs`;
 async function req(method,path,body,user) {const r=await fetch(root+path,{method,headers:{'content-type':'application/json',...(user?{authorization:user}:{})},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,data:await r.json()};}
 assert.equal((await req('POST','',{name:'School',type:'school'})).status,401);
 assert.equal((await req('POST','',{name:'School',type:'wrong'},'owner')).status,400);
 const created=await req('POST','',{name:'School',type:'school'},'owner');assert.equal(created.status,201);
 const id=created.data.id;assert.equal(documents.get(`organizations/${id}/members/owner`).role,'owner');
 assert.equal((await req('GET','/'+id,null,'stranger')).status,404);
 documents.set(`organizations/${id}/members/sender`,{role:'sender'});
 assert.equal((await req('PATCH','/'+id,{name:'No'},'sender')).status,403);
 assert.equal((await req('PATCH','/'+id,{name:'Updated'},'owner')).data.name,'Updated');
 console.log('Org routes : PASS (auth, validation, création atomique, isolation et rôles)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close(()=>process.exit(process.exitCode||0)));
