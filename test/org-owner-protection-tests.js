'use strict';
/** Tests — Protection du compte propriétaire d'organisation lors de la
 *  suppression de compte (conformité Play). Firestore simulé + vraie route
 *  /api/account/delete (auth et cleanup externes stubbés).
 *  Couvre : refus propriétaire (409 + liste des organisations), suppression
 *  membre non propriétaire avec retrait des memberships, utilisateur sans
 *  organisation, transfert de propriété préalable, garde au niveau service. */
process.env.LOG_LEVEL='error';
process.env.JWT_SECRET='test-owner-protection';
const assert=require('assert'),path=require('path'),http=require('http');
const ROOT=path.join(__dirname,'..');

/* ── Firestore mémoire hiérarchique (avec collectionGroup) ── */
function makeDb(){
  const store=new Map();
  const snap=p=>({exists:store.has(p),id:p.split('/').at(-1),data:()=>store.has(p)?JSON.parse(JSON.stringify(store.get(p))):undefined});
  function docRef(p){return{path:p,id:p.split('/').at(-1),get ref(){return docRef(p);},get parent(){return collRef(p.split('/').slice(0,-1).join('/'));},collection:n=>collRef(p+'/'+n),data:()=>store.has(p)?JSON.parse(JSON.stringify(store.get(p))):undefined,get:async()=>snap(p),set:async(d,o)=>{store.set(p,Object.assign(o&&o.merge?store.get(p)||{}:{},JSON.parse(JSON.stringify(d))));},update:async d=>{store.set(p,Object.assign(store.get(p)||{},JSON.parse(JSON.stringify(d))));},delete:async()=>{store.delete(p);}};}
  function collRef(p){return{doc:id=>docRef(p+'/'+id),get parent(){return docRef(p.split('/').slice(0,-1).join('/'));},where(){return this;},orderBy(){return this;},startAfter(){return this;},limit(){return this;},get:async()=>({docs:children(p).map(docRef)})};}
  function children(p){return [...store.keys()].filter(k=>k.startsWith(p+'/')&&!k.slice(p.length+1).includes('/'));}
  const db={collection:p=>collRef(p),batch(){const ops=[];return{delete:r=>ops.push(r.path),commit:async()=>{ops.forEach(x=>store.delete(x));return ops.length;}};},runTransaction(fn){const task=(async()=>{const ops=[];const tx={get:async r=>snap(r.path||r._p),create:(r,v)=>ops.push(['create',r.path||r._p,v]),update:(r,v)=>ops.push(['update',r.path||r._p,v]),set:(r,v,o)=>ops.push(['set',r.path||r._p,v,o])};const result=await fn(tx);for(const [op,p,v,o] of ops){if(op==='create'&&store.has(p))throw Error('exists');if(op==='update'&&!store.has(p))throw Error('missing');store.set(p,Object.assign(op!=='create'&&o&&o.merge?store.get(p)||{}:{},JSON.parse(JSON.stringify(v))));}return result;})();return task;}};
  db.collectionGroup=name=>({where(){return this;},limit(){return this;},get:async()=>({docs:[...store.keys()].filter(k=>k.split('/').slice(-2)[0]===name).map(docRef)})});
  db._store=store;
  return db;
}
const memDb=makeDb();
require.cache[require.resolve(path.join(ROOT,'config','firebase.js'))]={id:'fb',filename:'fb',loaded:true,exports:memDb};
require.cache[require.resolve(path.join(ROOT,'middleware','firebaseAuth.js'))]={id:'auth',filename:'auth',loaded:true,exports:(req,res,next)=>{req.user={uid:req.headers['x-test-uid']};next();}};
require.cache[require.resolve(path.join(ROOT,'services','accountCleanup.js'))]={id:'ac',filename:'ac',loaded:true,exports:{cleanupAssociatedData:async()=>({anonymizedMessages:0,audioFilesDeleted:0,deviceTokensDeleted:0,groupsLeft:0,externalConversationsDeleted:0,transcriptionsDeleted:0,adRevenuesDeleted:0,otpCodesDeleted:0})}};

const express=require('express');
const app=express();
app.use(express.json());
app.use('/api/account',require(path.join(ROOT,'routes','accountDeletion.js')));
const server=http.createServer(app);
let base='';

function set(p,d){memDb._store.set(p,JSON.parse(JSON.stringify(d)));}
function get(p){return memDb._store.get(p);}

(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  base=`http://127.0.0.1:${server.address().port}`;

  /* ── Données : 2 propriétaires, 1 membre, 1 utilisateur sans org ── */
  set('organizations/Alpha',{name:'Alpha Org',ownerUid:'owner1'});
  set('organizations/Alpha/members/owner1',{uid:'owner1',role:'owner'});
  set('organizations/Beta',{name:'Beta Org',ownerUid:'boss'});
  set('organizations/Beta/members/boss',{uid:'boss',role:'owner'});
  set('organizations/Beta/members/member1',{uid:'member1',role:'sender'});
  set('organizations/Gamma',{name:'Gamma Org',ownerUid:'owner2'});
  set('organizations/Gamma/members/owner2',{uid:'owner2',role:'owner'});
  set('organizations/Gamma/members/owner3',{uid:'owner3',role:'admin'});
  set('users/owner1',{phone:'+22670000001',name:'O1'});
  set('users/owner2',{phone:'+22670000002',name:'O2'});
  set('users/member1',{phone:'+22670000003',name:'M1'});
  set('users/loner',{phone:'+22670000004',name:'L'});

  /* ── Garde au niveau service ── */
  const guard=require(path.join(ROOT,'services','orgAccountGuard.js'));
  assert.deepEqual(await guard.listOwnedOrganizations(memDb,'owner1'),[{orgId:'Alpha',name:'Alpha Org'}]);
  assert.deepEqual(await guard.listOwnedOrganizations(memDb,'member1'),[]);
  set('organizations/Alpha',{name:'Alpha Org',ownerUid:'someoneelse'});
  set('organizations/Alpha/members/owner1',{uid:'owner1',role:'owner'}); // rôle périmé
  assert.deepEqual(await guard.listOwnedOrganizations(memDb,'owner1'),[]); // ownerUid prime
  set('organizations/Alpha',{name:'Alpha Org',ownerUid:'owner1'});
  console.log('PASS guard: liste des organisations possédées (double vérification ownerUid)');

  /* ── 1. Propriétaire → 409 OWNER_TRANSFER_REQUIRED, compte intact ── */
  let r=await req('POST','/api/account/delete',null,{'x-test-uid':'owner1'});
  assert.equal(r.status,409);
  assert.equal(r.json.code,'OWNER_TRANSFER_REQUIRED');
  assert.equal(r.json.organizations[0].orgId,'Alpha');
  assert.equal(get('users/owner1').deleted,undefined);
  assert.equal(get('organizations/Alpha/members/owner1').role,'owner');
  console.log('PASS route: propriétaire refusé (409) avec liste des organisations');

  /* ── 2. Membre non propriétaire → 200, membership retirée, autres intactes ── */
  r=await req('POST','/api/account/delete',null,{'x-test-uid':'member1'});
  assert.equal(r.status,200);
  assert.equal(r.json.cleanup.orgMembershipsRemoved,1);
  assert.equal(get('organizations/Beta/members/member1'),undefined);
  assert.equal(get('organizations/Beta/members/boss').role,'owner');   // les autres membres ne bougent pas
  assert.equal(get('users/member1').deleted,true);
  console.log('PASS route: membre supprimé, membership retirée, org Beta intacte');

  /* ── 3. Utilisateur sans organisation → 200 ── */
  r=await req('POST','/api/account/delete',null,{'x-test-uid':'loner'});
  assert.equal(r.status,200);
  assert.equal(get('users/loner').deleted,true);
  console.log('PASS route: utilisateur sans organisation supprimé');

  /* ── 4. Propriétaire ayant TRANSFÉRÉ → 200, org vivante sous le nouveau owner ── */
  set('organizations/Gamma',{name:'Gamma Org',ownerUid:'owner3'});
  set('organizations/Gamma/members/owner2',{uid:'owner2',role:'admin'});
  set('organizations/Gamma/members/owner3',{uid:'owner3',role:'owner'});
  r=await req('POST','/api/account/delete',null,{'x-test-uid':'owner2'});
  assert.equal(r.status,200);
  assert.equal(get('users/owner2').deleted,true);
  assert.equal(get('organizations/Gamma/members/owner3').role,'owner');   // données des autres membres intactes
  assert.equal(get('organizations/Gamma').ownerUid,'owner3');
  console.log('PASS route: suppression après transfert — organisation vivante sous le nouveau propriétaire');

  server.close();
  console.log('Organization owner-account protection: PASS (Firestore simulé)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close());

function req(method,url,body,headers={}){
  return new Promise((resolve,reject)=>{
    const data=body?JSON.stringify(body):null;
    const r=http.request(base+url,{method,headers:{...(data?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}:{}),...headers}},res=>{
      let buf='';res.on('data',d=>buf+=d);res.on('end',()=>{let json=null;try{json=JSON.parse(buf);}catch(_){/**/}resolve({status:res.statusCode,json,buf});});
    });
    r.on('error',reject);if(data)r.write(data);r.end();
  });
}
