'use strict';
const assert=require('assert'),express=require('express'),http=require('http');const docs=new Map();
function snap(path){return{id:path.split('/').pop(),exists:docs.has(path),data:()=>docs.get(path)};}
function query(state={}){return{where:(key,_op,value)=>query({...state,[key]:value}),orderBy:()=>query(state),limit:n=>query({...state,limit:n}),startAfter:(time,id)=>query({...state,cursor:[time,id]}),get:async()=>{let rows=[...docs.entries()].filter(([p,d])=>p.startsWith('credit_ledger/')&&d.ownerType===state.ownerType&&d.ownerId===state.ownerId).map(([p])=>snap(p));rows.sort((a,b)=>b.data().createdAt.localeCompare(a.data().createdAt)||b.id.localeCompare(a.id));if(state.cursor)rows=rows.filter(d=>d.data().createdAt<state.cursor[0]||(d.data().createdAt===state.cursor[0]&&d.id<state.cursor[1]));return{docs:rows.slice(0,state.limit)}}};}
const db={collection:name=>name==='credit_ledger'?query():({doc:id=>({get:async()=>snap(name+'/'+id)})})};
const role=roles=>(req,res,next)=>{const r=req.headers.authorization;if(!r)return res.status(401).json({code:'UNAUTHENTICATED'});if(r==='other')return res.status(404).json({code:'NOT_FOUND'});if(roles.includes('admin')&&r!=='admin')return res.status(403).json({code:'INSUFFICIENT_ORG_ROLE'});req.org={id:req.params.orgId};next();};
for(const [p,exports]of [['../config/firebase',db],['../middleware/requireOrgRole',role]]){const id=require.resolve(p);require.cache[id]={id,filename:id,loaded:true,exports};}
const app=express();app.use(express.json());app.use('/api/orgs/:orgId/credits',require('../routes/orgCredits'));const server=http.createServer(app);
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const root=`http://127.0.0.1:${server.address().port}/api/orgs/o/credits`;
 async function call(method,path,body,user='sender'){const r=await fetch(root+path,{method,headers:{'content-type':'application/json',...(user?{authorization:user}:{})},...(body?{body:JSON.stringify(body)}:{})});return{status:r.status,data:await r.json()};}
 docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:8,reserved:2});
 docs.set('credit_ledger/e1',{ownerType:'org',ownerId:'o',type:'RESERVATION',delta:-2,createdAt:'2026-01-02T00:00:00Z'});
 docs.set('credit_ledger/e2',{ownerType:'org',ownerId:'o',type:'PURCHASE',delta:10,createdAt:'2026-01-01T00:00:00Z'});
 docs.set('credit_ledger/private',{ownerType:'org',ownerId:'other',type:'PURCHASE',delta:999,createdAt:'2026-01-03T00:00:00Z'});
 assert.equal((await call('GET','',null,null)).status,401);const page=await call('GET','?limit=1');assert.equal(page.data.balance,8);assert.equal(page.data.reserved,2);assert.equal(page.data.history[0].amount,-2);assert(page.data.nextCursor);
 const next=await call('GET','?limit=1&cursor='+page.data.nextCursor);assert.equal(next.data.history[0].id,'e2');assert.equal(next.data.nextCursor,null);
 assert.equal((await call('GET','?cursor=invalid!')).status,400);
 assert.equal((await call('POST','/checkout',{packId:'x'})).status,403);
 assert.equal((await call('POST','/checkout',{packId:'x'},'admin')).data.code,'CHECKOUT_UNAVAILABLE');
 docs.set('credit_balances/org:o',{uid:'org:o',balance:999});assert.equal((await call('GET','')).data.code,'ACCOUNT_CONFLICT');
 console.log('Organization credits: PASS (isolation, paging, roles, disabled checkout; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close(()=>process.exit(process.exitCode||0)));
