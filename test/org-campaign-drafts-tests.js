'use strict';
const assert=require('assert'),express=require('express'),http=require('http'),crypto=require('crypto');const docs=new Map();let seq=0,queue=Promise.resolve();
function snap(path){return{id:path.split('/').pop(),exists:docs.has(path),data:()=>structuredClone(docs.get(path))};}
function ref(path){return{path,id:path.split('/').pop(),collection:name=>col(path+'/'+name),get:async()=>snap(path)};}
function col(path){return{doc:id=>ref(path+'/'+(id||'doc'+(++seq)))};}
const db={collection:col,getAll:async(...refs)=>refs.map(r=>snap(r.path)),runTransaction(fn){const task=queue.then(async()=>{const ops=[];const result=await fn({get:async r=>snap(r.path),create:(r,v)=>ops.push(['create',r.path,structuredClone(v)]),set:(r,v,opt)=>ops.push(['set',r.path,structuredClone(v),opt])});for(const [op,p,v,opt]of ops){if(op==='create'&&docs.has(p))throw Error('exists');docs.set(p,opt?.merge?{...docs.get(p),...v}:v);}return result;});queue=task.catch(()=>{});return task;}};
const role=()=> (req,res,next)=>{if(!req.headers.authorization)return res.status(401).json({code:'UNAUTHENTICATED'});if(req.headers.authorization==='other')return res.status(404).json({code:'NOT_FOUND'});req.user={uid:req.headers.authorization};req.org={id:req.params.orgId};req.orgRef=ref('organizations/'+req.params.orgId);next();};
for(const [p,exports]of [['../config/firebase',db],['../middleware/requireOrgRole',role]]){const id=require.resolve(p);require.cache[id]={id,filename:id,loaded:true,exports};}
const app=express();app.use(express.json());app.use('/api/orgs/:orgId/campaigns',require('../routes/orgCampaigns'));const server=http.createServer(app);
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const root=`http://127.0.0.1:${server.address().port}/api/orgs/o/campaigns`;async function call(path,body,user='u'){const r=await fetch(root+path,{method:'POST',headers:{'content-type':'application/json',...(user?{authorization:user}:{})},body:JSON.stringify(body)});return {status:r.status,data:await r.json()};}
 docs.set('organizations/o',{plan:'free'});docs.set('organizations/o/members/u',{role:'sender'});
 docs.set('organizations/o/contacts/a',{phoneE164:'+22670000000',displayName:'A',optedOut:false});
 docs.set('organizations/o/contacts/b',{phoneE164:'+22670000001',displayName:'B',optedOut:false});
 docs.set('organizations/o/lists/L',{name:'list',contactIds:['a','b']});
 docs.set('org_phone_optouts/'+crypto.createHash('sha256').update('+22670000001').digest('hex'),{optedOut:true});
 const input={title:'News',body:'Hello',listIds:['L'],channelPolicy:'sms_only'};
 assert.equal((await call('/estimate',input,null)).status,401);
 const estimate=await call('/estimate',input);assert.equal(estimate.status,200);assert.equal(estimate.data.uniqueRecipients,1);assert.equal(estimate.data.optedOut,1);assert.equal(estimate.data.worstCaseCredits,1);
 assert.equal((await call('',input)).data.code,'INSUFFICIENT_CREDITS');
 docs.set('credit_balances/org:o',{ownerType:'org',ownerId:'o',balance:10,reserved:0});
 assert.equal((await call('',{...input,scheduledAt:'2027-01-01T00:00:00Z'})).data.code,'SCHEDULING_UNAVAILABLE');
 const made=await call('',input);assert.equal(made.status,201);assert.equal(made.data.status,'draft');assert.equal(made.data.estimatedCredits,1);
 const fetched=await fetch(root+'/'+made.data.id,{headers:{authorization:'u'}});assert.equal(fetched.status,200);assert.equal((await fetched.json()).status,'draft');
 assert.equal((await call('/'+made.data.id+'/send',{})).data.code,'CAMPAIGN_DELIVERY_UNAVAILABLE');
 const results=await Promise.all(Array.from({length:10},()=>call('',input)));assert.equal(results.filter(r=>r.status===201).length,9);assert.equal(results.filter(r=>r.status===429).length,1);
 assert.equal([...docs.values()].filter(x=>x.status==='sending').length,0,'no job or SMS triggered');
 console.log('Campaign drafts: PASS (global opt-out, cost, balance, concurrent rate limit; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close(()=>process.exit(process.exitCode||0)));
