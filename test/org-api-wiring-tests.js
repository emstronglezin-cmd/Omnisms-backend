'use strict';
const assert=require('assert'),express=require('express'),http=require('http');
let visits=0;
function stub(path,exports){const id=require.resolve(path);require.cache[id]={id,filename:id,loaded:true,exports};}
stub('../middleware/firebaseAuth',(req,res,next)=>{if(req.headers.authorization!=='valid')return res.status(401).json({code:'UNAUTHENTICATED'});req.user={uid:'member'};next();});
for(const name of ['Contacts','Lists','Templates','Campaigns','Credits','Stats']){
 const r=express.Router({mergeParams:true});r.use((req,res)=>{visits++;res.json({route:name,orgId:req.params.orgId,uid:req.user.uid});});stub('../routes/org'+name,r);
}
const orgs=express.Router();orgs.use((req,res)=>{visits++;res.json({route:'orgs',uid:req.user.uid});});stub('../routes/orgs',orgs);
const app=express();app.use('/api/orgs',require('../routes/orgApi'));app.get('/api/sms/isolation',(_q,r)=>r.json({ok:true}));
const server=http.createServer(app);
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
 for(const [segment,name] of [['contacts','Contacts'],['lists','Lists'],['templates','Templates'],['campaigns','Campaigns'],['credits','Credits'],['stats','Stats']]){
  let r=await fetch(`${base}/api/orgs/org-one/${segment}`);assert.equal(r.status,401);assert.equal(visits,0);
  r=await fetch(`${base}/api/orgs/org-one/${segment}`,{headers:{authorization:'valid'}});const v=await r.json();assert.deepEqual(v,{route:name,orgId:'org-one',uid:'member'});visits=0;
 }
 let r=await fetch(`${base}/api/orgs`,{headers:{authorization:'valid'}});assert.equal((await r.json()).route,'orgs');
 r=await fetch(`${base}/api/sms/isolation`);assert.deepEqual(await r.json(),{ok:true});
 console.log('Organization API composition: PASS (mounts, authentication, parameters, separate SMS path; mocked)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());
