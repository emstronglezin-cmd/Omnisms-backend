'use strict';
const assert=require('assert'),express=require('express'),http=require('http');const docs=new Map();let seq=0,queue=Promise.resolve();
function snap(path){return {id:path.split('/').pop(),exists:docs.has(path),data:()=>structuredClone(docs.get(path))};}
function ref(path){return {path,id:path.split('/').pop(),collection:name=>collection(path+'/'+name),get:async()=>snap(path),create:async value=>{if(docs.has(path))throw Error('exists');docs.set(path,structuredClone(value));}};}
function collection(path){return {doc:id=>ref(path+'/'+(id||'L'+(++seq))),where:(_field,_op,tags)=>({limit:n=>({get:async()=>({docs:[...docs.entries()].filter(([p,d])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&Array.isArray(d.tags)&&d.tags.some(t=>tags.includes(t))).slice(0,n).map(([p])=>snap(p))})})})};}
const db={collection,getAll:async(...refs)=>refs.map(r=>snap(r.path)),runTransaction(fn){const task=queue.then(async()=>{const ops=[];const result=await fn({get:async r=>snap(r.path),set:(r,v)=>ops.push(['set',r.path,structuredClone(v)]),delete:r=>ops.push(['delete',r.path])});for(const [op,p,v]of ops){if(op==='delete')docs.delete(p);else docs.set(p,v);}return result;});queue=task.catch(()=>{});return task;}};
const requireOrgRole=()=> (req,res,next)=>{if(!req.headers.authorization)return res.status(401).json({code:'UNAUTHENTICATED'});if(req.headers.authorization==='other')return res.status(404).json({code:'NOT_FOUND'});req.orgRef=ref('organizations/'+req.params.orgId);next();};
for(const [p,exports]of [['../config/firebase',db],['../middleware/requireOrgRole',requireOrgRole]]){const id=require.resolve(p);require.cache[id]={id,filename:id,loaded:true,exports};}
const app=express();app.use(express.json());app.use('/api/orgs/:orgId/lists',require('../routes/orgLists'));const server=http.createServer(app);
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const root=`http://127.0.0.1:${server.address().port}/api/orgs/o/lists`;
 async function call(method,path,body,user='u'){const r=await fetch(root+path,{method,headers:{'content-type':'application/json',...(user?{authorization:user}:{})},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,data:await r.json()};}
 docs.set('organizations/o/contacts/c1',{displayName:'A',tags:['school']});docs.set('organizations/o/contacts/c2',{displayName:'B',tags:['school','club']});docs.set('organizations/other/contacts/c3',{displayName:'C',tags:['school']});
 assert.equal((await call('POST','',{name:'x',contactIds:[]},null)).status,401);
 assert.equal((await call('POST','',{name:'x',contactIds:['missing']})).status,400);
 assert.equal((await call('POST','',{name:'x',contactIds:[],tagFilter:['school']})).status,400);
 const made=await call('POST','',{name:'Classe',contactIds:['c1','c2']});assert.equal(made.status,201);assert.equal(made.data.count,2);const id=made.data.id;
 const page=await call('GET','/'+id+'/contacts?limit=1');assert.equal(page.data.items.length,1);assert(page.data.nextCursor);
 const next=await call('GET','/'+id+'/contacts?limit=1&cursor='+page.data.nextCursor);assert.equal(next.data.items.length,1);assert.notEqual(next.data.items[0].id,page.data.items[0].id);
 const dynamic=await call('PATCH','/'+id,{tagFilter:['school']});assert.equal(dynamic.data.count,2);assert(!('contactIds' in dynamic.data));
 assert.equal((await call('GET','/'+id,null,'other')).status,404);
 assert.equal((await call('DELETE','/'+id)).status,200);assert.equal((await call('GET','/'+id)).status,404);
 assert(docs.has('organizations/o/contacts/c1'),'deleting list must preserve contacts');
 console.log('Organization lists: PASS (roles, static and tag filters, pagination, data preservation; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close(()=>process.exit(process.exitCode||0)));
