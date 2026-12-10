'use strict';
const assert=require('assert'),crypto=require('crypto'),express=require('express'),http=require('http');
process.env.NODE_ENV='test';process.env.BACKEND_URL='https://backend.test';process.env.FRONTEND_URL='https://frontend.test';process.env.SAASPAY_WEBHOOK_SECRET='fake-organization-test-signing-secret';delete process.env.ORG_CREDIT_PACKS_JSON;
const docs=new Map();let lock=Promise.resolve();
function snapshot(path){return{exists:docs.has(path),id:path.split('/').at(-1),data:()=>structuredClone(docs.get(path))};}
function ref(path){return{path,id:path.split('/').at(-1),collection:n=>collection(path+'/'+n),get:async()=>snapshot(path)};}
function collection(path,filters=[],max=100){
 return{doc:id=>ref(path+'/'+id),where:(field,op,value)=>collection(path,[...filters,[field,op,value]],max),orderBy:()=>collection(path,filters,max),limit:n=>collection(path,filters,n),get:async()=>({docs:[...docs.entries()].filter(([p,v])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&filters.every(([k,op,x])=>op==='=='?v[k]===x:op==='<='?v[k]<=x:false)).slice(0,max).map(([p])=>snapshot(p))})};
}
function apply(path,patch,merge){const d=merge?structuredClone(docs.get(path)||{}):{};for(const [key,v] of Object.entries(patch)){const bits=key.split('.');let target=d;for(const p of bits.slice(0,-1))target=target[p]??={};const k=bits.at(-1);target[k]=v?.constructor?.name==='NumericIncrementTransform'?(target[k]||0)+v.operand:structuredClone(v);}docs.set(path,d);}
const db={collection,runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>snapshot(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o])};const result=await fn(tx);for(const [op,path,v,o] of ops){if(op==='create'&&docs.has(path))throw Error('exists');if(op==='update'&&!docs.has(path))throw Error('missing');apply(path,v,op==='update'||o?.merge);}return result;});lock=task.catch(()=>{});return task;}};

let created=0,lookups=0,actual={status:'pending',amount:100,currency:'XOF',providerCheckoutId:'ck_test1'};
const provider={isConfigured:()=>true,createCheckout:async p=>{created++;assert.equal(p.amount,100);assert.equal(p.currency,'XOF');return{checkoutId:'ck_test1',paymentUrl:'https://pay.example.test/ck_test1',amount:100,currency:'XOF'};},getCheckoutStatus:async id=>{lookups++;return{checkoutId:id,...actual};}};
function role(roles){return(req,res,next)=>{const who=req.headers.authorization;if(!who)return res.status(401).json({code:'UNAUTHENTICATED'});if(who==='outsider')return res.status(404).json({code:'ORG_NOT_FOUND'});if(roles.includes('admin')&&who!=='admin')return res.status(403).json({code:'FORBIDDEN'});req.org={id:req.params.orgId};req.user={uid:who};next();};}
for(const [p,e] of [['../config/firebase',db],['../middleware/requireOrgRole',role],['../services/saaspay',provider]]){const id=require.resolve(p);require.cache[id]={id,filename:id,loaded:true,exports:e};}
const app=express();app.use(express.json({verify:(req,_res,buf)=>{req.rawBody=buf.toString('utf8');}}));app.use('/api/orgs/:orgId/credits',require('../routes/orgCredits'));app.use('/api/payment',require('../routes/orgPaymentWebhook'));const server=http.createServer(app);
(async()=>{
 docs.set('organizations/o',{name:'Org'});docs.set('organizations/o/members/admin',{role:'admin'});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
 async function checkout(body,who='admin'){return fetch(base+'/api/orgs/o/credits/checkout',{method:'POST',headers:{'content-type':'application/json',authorization:who},body:JSON.stringify(body)});}
 assert.equal((await checkout({packId:'test'},'sender')).status,403);assert.equal((await checkout({packId:'test'},'outsider')).status,404);assert.equal((await checkout({packId:'test'})).status,503);assert.equal(created,0);
 process.env.ORG_CREDIT_PACKS_JSON=JSON.stringify([{id:'test',credits:10,amount:100,currency:'XOF'}]);assert.equal((await checkout({packId:'test',amount:1})).status,400);assert.equal(created,0);
 const createdRes=await checkout({packId:'test'});assert.equal(createdRes.status,201);const order=await createdRes.json();assert.equal(order.credits,10);assert.equal(order.amount,100);assert.equal(created,1);
 const raw=JSON.stringify({event:'payment.completed',data:{checkout_id:order.checkoutId,amount:1,orgId:'attacker'}}),sig=crypto.createHmac('sha256',process.env.SAASPAY_WEBHOOK_SECRET).update(raw).digest('hex');
 async function webhook(signature){return fetch(base+'/api/payment/webhook/org-credits',{method:'POST',headers:{'content-type':'application/json',...(signature?{'x-saaspay-signature':signature}:{})},body:raw});}
 assert.equal((await webhook()).status,401);assert.equal(lookups,0);assert.equal((await webhook(sig)).status,409);assert.equal(docs.has('credit_balances/org:o'),false);
 actual={...actual,status:'paid',amount:99};assert.equal((await webhook(sig)).status,503);assert.equal(docs.has('credit_balances/org:o'),false);
 actual={...actual,amount:100,providerCheckoutId:null};assert.equal((await webhook(sig)).status,409);
 actual={...actual,providerCheckoutId:'ck_test1'};const results=await Promise.all(Array.from({length:8},()=>webhook(sig)));assert(results.every(r=>r.status===200));assert.equal(docs.get('credit_balances/org:o').balance,10);assert.equal([...docs.values()].filter(d=>d.type==='PURCHASE').length,1);assert(!docs.has('credit_balances/org:attacker'));
 console.log('Organization checkout and webhook: PASS (RBAC, server prices, authenticated provider lookup, replay; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
