'use strict';
const assert=require('assert');const express=require('express');const http=require('http');let nextId=0,queue=Promise.resolve();const docs=new Map();
function snap(path){return {id:path.split('/').pop(),exists:docs.has(path),data:()=>structuredClone(docs.get(path))};}
function ref(path){return {path,id:path.split('/').pop(),collection:name=>col(path+'/'+name),get:async()=>snap(path),create:async data=>{if(docs.has(path))throw Error('exists');docs.set(path,structuredClone(data));}};}
function col(path){return {doc:id=>ref(path+'/'+(id||'t'+(++nextId)))};}
const db={collection:col,runTransaction(fn){const task=queue.then(async()=>{const ops=[];const result=await fn({get:async r=>snap(r.path),update:(r,v)=>ops.push(['update',r.path,structuredClone(v)]),delete:r=>ops.push(['delete',r.path])});for(const [op,p,v] of ops){if(op==='delete')docs.delete(p);else docs.set(p,{...docs.get(p),...v});}return result;});queue=task.catch(()=>{});return task;}};
const role=()=> (req,res,next)=>{if(!req.headers.authorization)return res.status(401).json({code:'UNAUTHENTICATED'});if(req.headers.authorization==='other')return res.status(404).json({code:'NOT_FOUND'});req.orgRef=ref('organizations/'+req.params.orgId);next();};
for(const [p,exports] of [['../config/firebase',db],['../middleware/requireOrgRole',role]]){const id=require.resolve(p);require.cache[id]={id,filename:id,loaded:true,exports};}
const app=express();app.use(express.json());app.use('/api/orgs/:orgId/templates',require('../routes/orgTemplates'));const server=http.createServer(app);
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const root=`http://127.0.0.1:${server.address().port}/api/orgs/o/templates`;async function call(method,path,data,user='member'){const r=await fetch(root+path,{method,headers:{'content-type':'application/json',...(user?{authorization:user}:{})},...(data?{body:JSON.stringify(data)}:{})});return {status:r.status,data:await r.json()};}
 assert.equal((await call('POST','',{name:'n',body:'hi'},null)).status,401);assert.equal((await call('POST','',{name:'',body:'hi'})).status,400);
 const created=await call('POST','',{name:'Bienvenue',body:'Bonjour {prenom}'});assert.equal(created.status,201);const id=created.data.id;
 assert.equal((await call('GET','/'+id,null,'other')).status,404);assert.equal((await call('PATCH','/'+id,{body:'Nouveau'})).data.body,'Nouveau');assert.equal((await call('DELETE','/'+id)).status,200);assert.equal((await call('GET','/'+id)).status,404);
 console.log('Organization templates: PASS (auth, CRUD, validation; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close(()=>process.exit(process.exitCode||0)));
