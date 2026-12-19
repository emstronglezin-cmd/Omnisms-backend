'use strict';
/** Tests — Mot de passe oublié (E2E serveur réel, Firestore simulé, transporteur SMS simulé).
 *  Couvre : demande neutre (numéro inconnu, aucune énumération, aucun SMS),
 *  envoi du code pour un compte réel (code jamais stocké en clair), cooldown,
 *  code incorrect (compteur d'essais), code correct → bcrypt mis à jour →
 *  CONNEXION avec le nouveau mot de passe via POST /api/auth/login,
 *  code déjà consommé, mot de passe trop court, compte Google (password défini). */
process.env.LOG_LEVEL='error';
process.env.JWT_SECRET='test-pwreset-secret';
process.env.ADMIN_KEY='test-admin-key';
const assert=require('assert'),path=require('path'),http=require('http'),crypto=require('crypto'),bcrypt=require('bcrypt');
const ROOT=path.join(__dirname,'..');

/* ── Firestore mémoire avec filtres where (users + codes) ── */
function makeDb(){
  const store=new Map();
  const snap=p=>({exists:store.has(p),id:p.split('/').at(-1),data:()=>store.has(p)?JSON.parse(JSON.stringify(store.get(p))):undefined});
  function docRef(p){return{path:p,id:p.split('/').at(-1),data:()=>snap(p).data(),get ref(){return docRef(p);},get parent(){return collRef(p.split('/').slice(0,-1).join('/'));},collection:n=>collRef(p+'/'+n),get:async()=>snap(p),set:async(d,o)=>{store.set(p,Object.assign(o&&o.merge?store.get(p)||{}:{},JSON.parse(JSON.stringify(d))));},update:async d=>{const cur=store.get(p)||{};Object.assign(cur,JSON.parse(JSON.stringify(d)));store.set(p,cur);},delete:async()=>{store.delete(p);}};}
  function collRef(p,filters=[]){return{
    doc:id=>docRef(p+'/'+id),
    where:(f,op,v)=>collRef(p,[...filters,[f,op,v]]),
    limit(){return this;},orderBy(){return this;},startAfter(){return this;},
    get:async()=>{let keys=[...store.keys()].filter(k=>k.startsWith(p+'/')&&!k.slice(p.length+1).includes('/'));
      keys=keys.filter(k=>filters.every(([f,op,v])=>{const d=store.get(k)||{};return op==='=='?d[f]===v:true;}));
      return{empty:keys.length===0,docs:keys.map(docRef),size:keys.length};},
  };}
  const db={collection:p=>collRef(p),batch(){const ops=[];return{delete:r=>ops.push(r.path),commit:async()=>{ops.forEach(x=>store.delete(x));return ops.length;}};},runTransaction(fn){return (async()=>{const ops=[];const tx={get:async r=>snap(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o]),delete:r=>ops.push(['delete',r.path])};const result=await fn(tx);for(const [op,p,v,o] of ops){if(op==='create'&&store.has(p))throw Error('exists');if(op==='update'&&!store.has(p))throw Error('missing');if(op==='delete'){store.delete(p);continue;}const merge=op==='update'||(o&&o.merge);store.set(p,Object.assign(merge?store.get(p)||{}:{},JSON.parse(JSON.stringify(v))));}return result;})();}};
  db.collectionGroup=()=>({where(){return this;},limit(){return this;},get:async()=>({docs:[]})});
  db._store=store;
  return db;
}
const memDb=makeDb();
require.cache[require.resolve(path.join(ROOT,'config','firebase.js'))]={id:'fb',filename:'fb',loaded:true,exports:memDb};

/* ── Transporteur SMS simulé (capture le code envoyé) ── */
const sent=[];
const otpService=require(path.join(ROOT,'services','otpService.js'));
otpService._setTransportForTests(async(phone,text)=>{const m=/([0-9]{6})/.exec(text);const captured=m?m[1]:null;sent.push({phone,text,code:captured});return{success:true,messageId:'test-'+sent.length};});

/* ── Données : 1 compte password, 1 compte Google, 1 supprimé ── */
function set(p,d){memDb._store.set(p,JSON.parse(JSON.stringify(d)));}
(async()=>{
  set('users/u-pw',{phone:'+22670000001',email:'a@x.bf',name:'Awa',password:await bcrypt.hash('ancien-mot-de-passe',4),phoneVerified:true});
  set('users/u-google',{phone:'+22670000002',email:'g@x.bf',name:'Google',password:null,phoneVerified:true});
  set('users/u-del',{phone:'+22670000003',email:'d@x.bf',name:'Supprime',password:'x',deleted:true});

  /* Boot du vrai serveur (server.js écoute lui-même sur PORT) */
  process.env.PORT='5078';process.env.WORKER_IN_WEB_PROCESS='false';
  require(path.join(ROOT,'server.js'));
  await new Promise(r=>setTimeout(r,2500)); // laissons le démarrage finir
  const base='http://127.0.0.1:5078';
  const req=(method,url,body,headers={})=>new Promise((resolve,reject)=>{
    const data=body?JSON.stringify(body):null;
    const r=http.request(base+url,{method,headers:{...(data?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}:{}),...headers}},res=>{
      let buf='';res.on('data',d=>buf+=d);res.on('end',()=>{let json=null;try{json=JSON.parse(buf);}catch(_){/**/}resolve({status:res.statusCode,headers:res.headers,json,buf});});
    });
    r.on('error',reject);if(data)r.write(data);r.end();
  });

  /* ── 1. Numéro inconnu → 200 neutre, AUCUN SMS, aucune trace stockée ── */
  let r=await req('POST','/api/auth/password/forgot',{phone:'+22670999999'});
  assert.equal(r.status,200);assert.equal(r.json.success,true);
  assert.equal(sent.length,0);
  assert.ok(![...memDb._store.keys()].some(k=>k.startsWith('password_reset_codes/')));
  console.log('PASS forgot: numéro inconnu → réponse neutre, 0 SMS, 0 stockage (anti-énumération)');

  /* ── 2. Compte supprimé → neutre, aucun SMS ── */
  r=await req('POST','/api/auth/password/forgot',{phone:'+22670000003'});
  assert.equal(r.status,200,'compte supprimé: '+JSON.stringify(r.json));assert.equal(sent.length,0);
  console.log('PASS forgot: compte supprimé → aucun code');

  /* ── 3. Compte réel → 200, 1 SMS, code stocké HACHÉ ── */
  r=await req('POST','/api/auth/password/forgot',{phone:'+226 70 00 00 01'});
  assert.equal(r.status,200,'compte réel: '+JSON.stringify(r.json));assert.equal(r.json.success,true);
  assert.equal(sent.length,1);assert.equal(sent[0].phone,'+22670000001');
  const code=sent[0].code;assert.ok(code&&/^\d{6}$/.test(code));
  const docPath='password_reset_codes/h:'+crypto.createHmac('sha256','test-pwreset-secret').update('+22670000001').digest('hex');
  const stored=memDb._store.get(docPath);
  assert.ok(stored&&stored.codeHmac&&!stored.code);      // jamais en clair
  assert.equal(stored.purpose,'password_reset');
  console.log('PASS forgot: code envoyé par SMS, stocké haché (jamais en clair), numéro normalisé E.164');

  /* ── 4. Cooldown de renvoi → 429, toujours 1 SMS ── */
  r=await req('POST','/api/auth/password/forgot',{phone:'+22670000001'});
  assert.equal(r.status,429);assert.equal(r.json.code,'RESET_COOLDOWN');assert.equal(sent.length,1);
  console.log('PASS forgot: cooldown 60s (anti spam)');

  /* ── 5. Réinitialisation : mot de passe trop court → 400 ── */
  r=await req('POST','/api/auth/password/reset',{phone:'+22670000001',code:'123456'});
  assert.equal(r.status,400);
  r=await req('POST','/api/auth/password/reset',{phone:'+22670000001',code:'123456',newPassword:'court'});
  assert.equal(r.status,400);assert.equal(r.json.code,'VALIDATION_ERROR');
  console.log('PASS reset: validation mot de passe (8-128)');

  /* ── 6. Code incorrect → 400, essai compté ; code correct après ── */
  r=await req('POST','/api/auth/password/reset',{phone:'+22670000001',code:'000000',newPassword:'nouveau-mot-de-passe'});
  assert.equal(r.status,400,'wrong-code: '+JSON.stringify(r.json));assert.equal(r.json.code,'RESET_INVALID');assert.equal(r.json.triesRemaining,4);
  r=await req('POST','/api/auth/password/reset',{phone:'+22670000001',code,newPassword:'nouveau-mot-de-passe'});
  assert.equal(r.status,200,'correct-code: '+JSON.stringify(r.json)+' | ratelimit-headers: '+JSON.stringify({'RL-Limit':r.headers['ratelimit-limit'],'RL-Remaining':r.headers['ratelimit-remaining'],'RL-Reset':r.headers['ratelimit-reset']}));assert.equal(r.json.success,true);
  const updated=memDb._store.get('users/u-pw');
  assert.ok(await bcrypt.compare('nouveau-mot-de-passe',updated.password));
  assert.ok(!(await bcrypt.compare('ancien-mot-de-passe',updated.password)));
  assert.ok(updated.passwordChangedAt);
  console.log('PASS reset: code correct → bcrypt(12) mis à jour, passwordChangedAt horodaté');

  /* ── 7. Code consommé → réutilisation refusée (doc supprimé après succès) ── */
  r=await req('POST','/api/auth/password/reset',{phone:'+22670000001',code,newPassword:'autre-mot-de-passe'});
  assert.equal(r.status,400);
  assert.ok(['RESET_CONSUMED','RESET_NOT_FOUND'].includes(r.json.code),'rejeu: '+JSON.stringify(r.json));
  console.log('PASS reset: code à usage unique');

  /* ── 8. CONNEXION avec le nouveau mot de passe (E2E complet) ── */
  r=await req('POST','/api/auth/login',{phone:'+22670000001',password:'nouveau-mot-de-passe'});
  assert.equal(r.status,200);assert.ok(r.json.token||r.json.accessToken||(r.json.data&&r.json.data.token),'jeton de session attendu');
  r=await req('POST','/api/auth/login',{phone:'+22670000001',password:'ancien-mot-de-passe'});
  assert.equal(r.status,401);
  console.log('PASS login: connexion avec le NOUVEAU mot de passe OK, ancien refusé');

  /* ── 9. Compte Google : définition d'un mot de passe possible ── */
  r=await req('POST','/api/auth/password/forgot',{phone:'+22670000002'});
  assert.equal(r.status,200);assert.equal(sent.length,2);
  const gcode=sent[1].code;
  r=await req('POST','/api/auth/password/reset',{phone:'+22670000002',code:gcode,newPassword:'mot-de-passe-google'});
  assert.equal(r.status,200);
  r=await req('POST','/api/auth/login',{phone:'+22670000002',password:'mot-de-passe-google'});
  assert.equal(r.status,200);
  console.log('PASS google: mot de passe défini puis connexion OK');

  console.log('Password reset E2E: PASS (serveur réel, Firestore et SMS simulés)');
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
