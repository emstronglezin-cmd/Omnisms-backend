'use strict';
/** Tests — Console d'administration : maintenance, annonces, audit, organisations.
 *  Reprend les tests d'acceptation de la spec
 *  Omnisms-frontend/docs/PROMPT_BACKEND_ADMIN_MAINTENANCE.md (§8) en serveur
 *  réel avec Firestore simulé. Couvre aussi : org désactivée → 403 sur les
 *  routes org (requireOrgRole), annonces actives dans /api/status, audit des
 *  mutations ET des refus 422. */
process.env.LOG_LEVEL='error';
process.env.JWT_SECRET='test-console-admin';
process.env.ADMIN_KEY='test-console-key';
const assert=require('assert'),path=require('path'),http=require('http'),crypto=require('crypto'),jwt=require('jsonwebtoken');
const ROOT=path.join(__dirname,'..');

/* ── Firestore mémoire (collections plates + where/orderBy/limit/add/count) ── */
function makeDb(){
  const store=new Map();
  const snap=p=>({exists:store.has(p),id:p.split('/').at(-1),data:()=>store.has(p)?JSON.parse(JSON.stringify(store.get(p))):undefined});
  function docRef(p){return{path:p,id:p.split('/').at(-1),data:()=>snap(p).data(),get:async()=>snap(p),
    set:async(d,o)=>{store.set(p,Object.assign(o&&o.merge?store.get(p)||{}:{},JSON.parse(JSON.stringify(d))));},
    update:async d=>{const c=store.get(p)||{};Object.assign(c,JSON.parse(JSON.stringify(d)));store.set(p,c);},
    delete:async()=>{store.delete(p);},
    collection:n=>collRef(p+'/'+n)};}
  function collRef(p,parts=[]){const R={_p:p,_parts:parts,doc:id=>docRef(p+'/'+id),add:async d=>{const id='a-'+Math.random().toString(36).slice(2,10);store.set(p+'/'+id,JSON.parse(JSON.stringify(d)));return{id};},
    where:(f,op,v)=>collRef(p,[...R._parts,{type:'where',f,op,v}]),orderBy:(f,dir)=>collRef(p,[...R._parts,{type:'orderBy',f,dir}]),limit:n=>collRef(p,[...R._parts,{type:'limit',n}]),
    count(){return{get:async()=>{let keys=[...store.keys()].filter(k=>k.startsWith(p+'/')&&!k.slice(p.length+1).includes('/'));return{data:()=>({count:keys.length})};}};},
    get:async()=>{let keys=[...store.keys()].filter(k=>k.startsWith(p+'/')&&!k.slice(p.length+1).includes('/'));
      let rows=keys.map(k=>({id:k.split('/').at(-1),doc:docRef(k),data:store.get(k)}));
      for(const part of R._parts){
        if(part.type==='where'&&part.op==='==')rows=rows.filter(r=>r.data[part.f]===part.v);
        if(part.type==='orderBy')rows.sort((a,b)=>part.dir==='desc'?String(b.data[part.f]||'').localeCompare(String(a.data[part.f]||'')):String(a.data[part.f]||'').localeCompare(String(b.data[part.f]||'')));
        if(part.type==='limit')rows=rows.slice(0,part.n);
      }
      return{empty:rows.length===0,size:rows.length,docs:rows.map(r=>({id:r.id,exists:true,data:()=>JSON.parse(JSON.stringify(r.data))}))};}};
  return R;}
  const db={collection:p=>collRef(p),batch(){const ops=[];return{delete:r=>ops.push(r.path),commit:async()=>{ops.forEach(x=>store.delete(x));return ops.length;}};},
    runTransaction(fn){return (async()=>{const ops=[];const tx={get:async r=>snap(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o]),delete:r=>ops.push(['delete',r.path])};const result=await fn(tx);for(const [op,p,v,o] of ops){if(op==='create'&&store.has(p))throw Error('exists');if(op==='update'&&!store.has(p))throw Error('missing');if(op==='delete'){store.delete(p);continue;}store.set(p,Object.assign(op!=='create'&&o&&o.merge?store.get(p)||{}:{},JSON.parse(JSON.stringify(v))));}return result;})();}};
  db._store=store;
  return db;
}
const memDb=makeDb();
require.cache[require.resolve(path.join(ROOT,'config','firebase.js'))]={id:'fb',filename:'fb',loaded:true,exports:memDb};

function set(p,d){memDb._store.set(p,JSON.parse(JSON.stringify(d)));}
function get(p){return memDb._store.get(p);}

(async()=>{
  /* Boot du vrai serveur (il écoute lui-même sur PORT) */
  process.env.PORT='5076';process.env.WORKER_IN_WEB_PROCESS='false';
  process.env.ORG_CAMPAIGN_SEND_ENABLED='true';process.env.ORG_CAMPAIGN_WORKER_ENABLED='false';
  require(path.join(ROOT,'server.js'));
  await new Promise(r=>setTimeout(r,2500));
  const BASE='http://127.0.0.1:5076';
  const KEY='test-console-key';
  const H={'x-admin-key':KEY,'Content-Type':'application/json'};
  const req=(method,url,body,headers={})=>new Promise((resolve,reject)=>{
    const data=body?JSON.stringify(body):null;
    const r=http.request(BASE+url,{method,headers:{...(data?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}:{}),...headers}},res=>{
      let buf='';res.on('data',d=>buf+=d);res.on('end',()=>{let json=null;try{json=JSON.parse(buf);}catch(_){/**/}resolve({status:res.statusCode,headers:res.headers,json,buf});});
    });
    r.on('error',reject);if(data)r.write(data);r.end();
  });

  /* ── 1. État public enrichi (additif, régression inchangée) ── */
  let r=await req('GET','/api/status');
  assert.equal(r.status,200);
  assert.equal(r.json.maintenance.enabled,false,'maintenance false par défaut');
  assert.equal(r.json.maintenance.message,'');
  assert.deepEqual(r.json.maintenance.blockedSurfaces,[]);
  assert.equal(r.json.announcement.active,false);
  assert.ok(r.json.status.startsWith('OmniSMS Backend'),'champs historiques inchangés');
  assert.ok(r.json.orgs,'champs orgs existants préservés');
  console.log('PASS status: maintenance + announcement publics (fail-open), historique intact');

  /* ── 2. Clé absente / invalide ── */
  r=await req('GET','/api/admin/maintenance');
  assert.equal(r.status,401,'clé absente → 401');
  r=await req('GET','/api/admin/maintenance',null,{'x-admin-key':'faux'});
  assert.equal(r.status,403,'clé invalide → 403');
  r=await req('PUT','/api/admin/announcements',{},{'x-admin-key':'faux'});
  assert.equal(r.status,403,'méthode inattendue protégée aussi');
  console.log('PASS auth: 401 sans clé, 403 clé invalide (toutes méthodes)');

  /* ── 3. Cycle de maintenance (console pilote) ── */
  r=await req('GET','/api/admin/maintenance',null,H);
  assert.equal(r.status,200);assert.equal(r.json.success,true);
  assert.equal(r.json.data.enabled,false);
  r=await req('PUT','/api/admin/maintenance',{enabled:true,message:'Mise à jour en cours',startsAt:null,endsAt:null,blockedSurfaces:['android','web']},H);
  assert.equal(r.status,200);assert.equal(r.json.success,true);
  assert.deepEqual(r.json.data.blockedSurfaces,['android','web']);
  assert.ok(r.json.data.updatedAt&&r.json.data.updatedBy);
  r=await req('GET','/api/status');
  assert.equal(r.json.maintenance.enabled,true,'status reflète la maintenance');
  assert.equal(r.json.maintenance.message,'Mise à jour en cours');
  assert.deepEqual(r.json.maintenance.blockedSurfaces,['android','web']);
  assert.equal(r.json.maintenance.updatedBy,null,'updatedBy jamais exposé publiquement');
  r=await req('PUT','/api/admin/maintenance',{enabled:false,message:'',startsAt:null,endsAt:null,blockedSurfaces:[]},H);
  assert.equal(r.status,200);
  r=await req('GET','/api/status');
  assert.equal(r.json.maintenance.enabled,false,'retour à la normale');
  console.log('PASS maintenance: cycle complet console → /api/status');

  /* ── Maintenance planifiée (fenêtre future → enabled, pas de message si vide) ── */
  const inFuture=new Date(Date.now()+3600000).toISOString(),later=new Date(Date.now()+7200000).toISOString();
  await req('PUT','/api/admin/maintenance',{enabled:false,startsAt:inFuture,endsAt:later},H);
  r=await req('GET','/api/status');
  assert.equal(r.json.maintenance.enabled,false,'fenêtre future → pas encore active');
  await req('PUT','/api/admin/maintenance',{enabled:false,startsAt:new Date(Date.now()-3600000).toISOString(),endsAt:new Date(Date.now()+3600000).toISOString()},H);
  r=await req('GET','/api/status');
  assert.equal(r.json.maintenance.enabled,true,'fenêtre en cours → enabled sans drapeau');
  await req('PUT','/api/admin/maintenance',{startsAt:null,endsAt:null},H);
  console.log('PASS maintenance: planification par fenêtre (calcul à la requête)');

  /* ── 4. Validation 422 (message > 400) + refus audité ── */
  r=await req('PUT','/api/admin/maintenance',{enabled:true,message:'x'.repeat(500)},H);
  assert.equal(r.status,422);assert.equal(r.json.code,'VALIDATION');
  r=await req('PUT','/api/admin/maintenance',{enabled:true,endsAt:new Date(Date.now()-86400000).toISOString(),startsAt:new Date().toISOString()},H);
  assert.equal(r.status,422,'endsAt <= startsAt refusé');
  r=await req('PUT','/api/admin/maintenance',{enabled:true,blockedSurfaces:['fridge']},H);
  assert.equal(r.status,422,'surface inconnue refusée');
  r=await req('GET','/api/admin/audit',null,H);
  assert.ok(r.json.data.items.some(i=>i.action==='maintenance.update.rejected'),'refus 422 audité');
  console.log('PASS validation: 422 + audit des refus');

  /* ── 5. Annonces (CRUD + annonce active dans /api/status) ── */
  r=await req('POST','/api/admin/announcements',{title:'Bienvenue',message:'Nouvelle version disponible',level:'info',active:true},H);
  assert.equal(r.status,201);assert.ok(r.json.data.id);
  const annId=r.json.data.id;
  r=await req('GET','/api/status');
  assert.equal(r.json.announcement.active,true);
  assert.equal(r.json.announcement.title,'Bienvenue');
  assert.equal(r.json.announcement.id,annId);
  r=await req('POST','/api/admin/announcements',{title:'x'.repeat(121),message:'m'},H);
  assert.equal(r.status,422,'title > 120 refusé');
  r=await req('POST','/api/admin/announcements',{title:'T',message:'m',level:'panic'},H);
  assert.equal(r.status,422,'level inconnu refusé');
  r=await req('PATCH','/api/admin/announcements/'+annId,{level:'warning',active:true},H);
  assert.equal(r.status,200);
  r=await req('GET','/api/admin/announcements?limit=25&page=1',null,H);
  assert.equal(r.json.data.total>=1,true);
  assert.ok(r.json.data.items.some(i=>i.id===annId&&i.level==='warning'));
  r=await req('DELETE','/api/admin/announcements/'+annId,null,H);
  assert.equal(r.status,200);
  r=await req('GET','/api/status');
  assert.equal(r.json.announcement.active,false,'annonce supprimée → plus d\'annonce');
  r=await req('DELETE','/api/admin/announcements/'+annId,null,H);
  assert.equal(r.status,404,'double delete → 404');
  console.log('PASS annonces: CRUD 201/200/404, active dans /api/status, validation');

  /* ── 6. Audit (journal + pagination + aucun secret) ── */
  r=await req('GET','/api/admin/audit?page=1&limit=50',null,H);
  assert.equal(r.status,200);
  assert.ok(r.json.data.items.length>=3,'audit alimenté (mutations + refus)');
  assert.ok(r.json.data.items.every(i=>i.id&&i.action&&i.createdAt),'forme des lignes');
  assert.ok(r.json.data.items.every(i=>i.payload&&typeof i.payload==='object'));
  const rawAudit=JSON.stringify(r.json);
  assert.ok(!rawAudit.includes(KEY),'la clé admin n\'apparaît dans aucun payload');
  console.log('PASS audit: journal complet, pagination, aucun secret');

  /* ── 7. Organisations (liste, disable → 403 sur les routes org) ── */
  const uid='org-owner-uid';
  set('organizations/org1',{name:'École Sabou',ownerUid:uid,createdAt:'2026-12-01T00:00:00.000Z'});
  set('organizations/org1/members/'+uid,{role:'owner'});
  set('organizations/org2',{name:'Association Benda',ownerUid:uid,createdAt:'2026-12-02T00:00:00.000Z'});
  set('organizations/org2/members/'+uid,{role:'owner'});
  const token=jwt.sign({uid},process.env.JWT_SECRET,{algorithm:'HS256',expiresIn:'1h'});
  r=await req('GET','/api/admin/organizations?search=sabou&page=1&limit=25',null,H);
  assert.equal(r.status,200);
  assert.equal(r.json.data.items.length,1);
  assert.equal(r.json.data.items[0].name,'École Sabou');
  assert.equal(r.json.data.items[0].ownerId,uid);
  assert.equal(r.json.data.items[0].disabled,false);
  r=await req('PATCH','/api/admin/organizations/org1',{action:'disable'},H);
  assert.equal(r.status,200);
  r=await req('GET','/api/orgs/org1',null,{authorization:'Bearer '+token});
  assert.equal(r.status,403,'org désactivée → 403 sur ses propres routes');
  assert.equal(r.json.code,'ORGANIZATION_DISABLED');
  r=await req('GET','/api/orgs/org2',null,{authorization:'Bearer '+token});
  assert.equal(r.status,200,'org non désactivée fonctionne normalement');
  r=await req('GET','/api/admin/organizations',null,H);
  assert.ok(r.json.data.items.find(o=>o.id==='org1').disabled===true);
  r=await req('PATCH','/api/admin/organizations/org1',{action:'enable'},H);
  assert.equal(r.status,200);
  r=await req('GET','/api/orgs/org1',null,{authorization:'Bearer '+token});
  assert.equal(r.status,200,'réactivation → routes org de nouveau OK');
  r=await req('PATCH','/api/admin/organizations/org1',{action:'rename',name:'École Sabou Nord'},H);
  assert.equal(r.status,200);
  assert.equal(get('organizations/org1').name,'École Sabou Nord');
  r=await req('PATCH','/api/admin/organizations/org1',{action:'disable'},H);
  r=await req('GET','/api/admin/audit',null,H);
  assert.ok(r.json.data.items.some(i=>i.action==='organization.disable'),'mutations org auditées');
  console.log('PASS organisations: liste/recherche, disable→403, enable, rename, audit');

  /* ── 8. Non-régression des routes existantes ── */
  r=await req('GET','/api/admin/stats',null,H);
  assert.equal(r.status,200,'stats existantes intactes');
  r=await req('GET','/api/admin/health',null,H);
  assert.equal(r.status,200,'health existant intact');
  console.log('PASS non-régression: stats + health existants');

  console.log('Admin console (maintenance/annonces/audit/orgs): PASS');
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
