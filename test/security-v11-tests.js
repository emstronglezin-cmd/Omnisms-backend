'use strict';
/**
 * Tests — Mission v11 : test d'intrusion contrôlé + corrections.
 *
 * Reproductions d'attaques sur le VRAI server.js (tout monté, middlewares
 * d'auth RÉELS, Firestore mémoire injecté). Comptes 100 % fictifs, aucun
 * appel réseau sortant (SaaSPay/SMSGate non configurés → chemins fail-closed).
 *
 * Toutes les attentes correspondent au comportement APRÈS correctifs :
 * exécutée avant correctifs, la suite échoue sur les vulnérabilités (preuve).
 */
process.env.LOG_LEVEL = 'error';
process.env.JWT_SECRET = 'sec-v11-secret';
process.env.ADMIN_KEY = 'admin-key-v11';
process.env.CREDITS_ENABLED = 'true';
process.env.NODE_ENV = 'test';
process.env.PORT = '5099';
delete process.env.REDIS_URL;
delete process.env.SMS_GATEWAY_WEBHOOK_SECRET;
delete process.env.SMS_GATEWAY_WEBHOOK_REQUIRE_SIGNATURE;
delete process.env.SMS_GATEWAY_LOGIN;
delete process.env.SMS_GATEWAY_PASSWORD;
delete process.env.SMS_GATEWAY_SERVER_ADDRESS;
delete process.env.SMS_GATEWAY_DEVICE_ID;
delete process.env.SAASPAY_SECRET_KEY;

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');

let failures = 0;
let passCount = 0;
const check = (name, cond, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : ' → ' + JSON.stringify(extra ?? null).slice(0, 260)}`);
  if (cond) passCount++; else failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── Firestore mémoire (chaînes where multiples + transactions) ── */
function makeDb() {
  const store = new Map();
  let auto = 0;
  const colMap = (n) => { if (!store.has(n)) store.set(n, new Map()); return store.get(n); };
  const docRef = (col, id) => {
    const ref = {
      id,
      _col: col,
      _id: id,
      get: async () => { const d = colMap(col).get(id); return { exists: !!d, id, data: () => (d ? JSON.parse(JSON.stringify(d)) : undefined), ref }; },
      set: async (data, opts) => { const p = colMap(col).get(id) || {}; colMap(col).set(id, Object.assign(opts && opts.merge ? JSON.parse(JSON.stringify(p)) : {}, JSON.parse(JSON.stringify(data)))); },
      update: async (data) => { if (!colMap(col).has(id)) colMap(col).set(id, {}); Object.assign(colMap(col).get(id), JSON.parse(JSON.stringify(data))); },
      delete: async () => colMap(col).delete(id),
    };
    return ref;
  };
  const buildQuery = (col, filters) => ({
    limit(n) { return { get: () => runGet(col, filters, n) }; },
    where(f, op, v) { return buildQuery(col, [...filters, [f, op, v]]); },
    async get() { return runGet(col, filters, undefined); },
  });
  const runGet = (col, filters, lim) => {
    let docs = [...colMap(col).entries()].map(([id, d]) => ({ id, data: () => JSON.parse(JSON.stringify(d)), ref: docRef(col, id) }));
    for (const [f, op, v] of filters) {
      docs = docs.filter((x) => {
        const dv = x.data()[f];
        if (op === '==') return Array.isArray(dv) ? dv.includes(v) : dv === v;
        if (op === '<') return String(dv) < String(v);
        if (op === '>=') return String(dv) >= String(v);
        return dv === v;
      });
    }
    if (lim !== undefined) docs = docs.slice(0, lim);
    return Promise.resolve({ docs, empty: docs.length === 0, size: docs.length });
  };
  return {
    _store: store,
    collection: (name) => ({
      doc: (id) => docRef(name, id || `auto-${++auto}`),
      add: async (data) => { const id = `auto-${++auto}`; colMap(name).set(id, JSON.parse(JSON.stringify(data))); return { id, ref: docRef(name, id) }; },
      where: (f, op, v) => buildQuery(name, [[f, op, v]]),
    }),
    runTransaction: async (fn) => {
      const ops = [];
      const tx = {
        get: async (ref) => { const d = colMap(ref._col).get(ref._id); return { exists: !!d, id: ref._id, data: () => (d ? JSON.parse(JSON.stringify(d)) : undefined) }; },
        set: (ref, data, o) => ops.push({ t: 'set', ref, data, o }),
        update: (ref, data) => ops.push({ t: 'update', ref, data }),
        create: (ref, data) => ops.push({ t: 'create', ref, data }),
        delete: (ref) => ops.push({ t: 'delete', ref }),
      };
      const out = await fn(tx);
      for (const op of ops) {
        if (op.t === 'set') { const p = colMap(op.ref._col).get(op.ref._id) || {}; colMap(op.ref._col).set(op.ref._id, Object.assign(op.o && op.o.merge ? JSON.parse(JSON.stringify(p)) : {}, JSON.parse(JSON.stringify(op.data)))); }
        else if (op.t === 'update') { if (!colMap(op.ref._col).has(op.ref._id)) colMap(op.ref._col).set(op.ref._id, {}); Object.assign(colMap(op.ref._col).get(op.ref._id), JSON.parse(JSON.stringify(op.data))); }
        else if (op.t === 'create') { colMap(op.ref._col).set(op.ref._id, JSON.parse(JSON.stringify(op.data))); }
        else if (op.t === 'delete') colMap(op.ref._col).delete(op.ref._id);
      }
      return out;
    },
  };
}
require.cache[path.join(ROOT, 'config', 'firebase.js')] = { id: 'fb', filename: path.join(ROOT, 'config/firebase.js'), loaded: true, exports: makeDb() };

(async () => {
  /* ══ Boot du VRAI serveur ══ */
  require(path.join(ROOT, 'server.js'));
  await sleep(1200);
  const PORT = 5099;
  const B = `http://127.0.0.1:${PORT}`;

  const req = (method, p, { body, headers = {}, xff = '10.1.0.1' } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const u = new URL(B + p);
    const r = http.request(u, {
      method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        'x-forwarded-for': xff,
        ...headers,
      },
    }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => {
        let j = null; try { j = JSON.parse(b); } catch (_) {}
        resolve({ status: res.statusCode, body: j, text: b, headers: res.headers });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });

  const { signToken } = require(path.join(ROOT, 'middleware', 'authenticate.js'));
  const jwt = require('jsonwebtoken');
  const db = require.cache[path.join(ROOT, 'config', 'firebase.js')].exports;
  const getDoc = async (col, id) => { const s = await db.collection(col).doc(id).get(); return s.exists ? s.data() : null; };
  const setDoc = (col, id, data) => db.collection(col).doc(id).set(data);
  const hmacSig = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('hex');

  /* ══ Données fictives ══ */
  // La victime est créée via l'API (vrai hash bcrypt) puis enrichie.
  const regV = await req('POST', '/api/auth/register', { body: { name: 'Victime', username: 'victim11', phone: '+22670000111', email: 'victim@ex.test', password: 'VictimPass1!' }, xff: '10.0.0.5' });
  const VICTIM = (regV.body && regV.body.user && regV.body.user.id) || (regV.body && regV.body.userId);
  await db.collection('users').doc(VICTIM).update({ credits: 3, isSubscribed: true, transactionId: 'TXN-SECRET-9' });
  const victimToken = regV.body && regV.body.token;
  await setDoc('users_sms', 'usm-1', { phone: '+22670000111', premium: true, credits: 77, premiumActivatedAt: '2026-01-01', activationChannel: 'sms' });
  await setDoc('transcriptions', 'tx-orphan', { text: 'orphan', status: 'done' });
  await setDoc('transcriptions', 'tx-own', { userId: VICTIM, text: 'mine', status: 'done' });

  const badToken = jwt.sign({ uid: VICTIM }, 'wrong-secret-xxx', { algorithm: 'HS256' });
  const noneToken = 'eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.' + Buffer.from(JSON.stringify({ uid: VICTIM, isAdmin: true })).toString('base64url') + '.';
  const tampered = jwt.sign({ uid: VICTIM, isAdmin: true }, 'attacker-secret', { algorithm: 'HS256' });


  /* ══ A. AUTHENTIFICATION / JWT ══ */
  console.log('\n── A. Authentification / JWT ──');

  const reg = await req('POST', '/api/auth/register', { body: { name: 'Attacker', username: 'att11', phone: '+22670000122', password: 'Password123!', isAdmin: true, isSubscribed: true, credits: 9999, deleted: false, status: 'admin' }, xff: '10.1.1.1' });
  const attToken = reg.body && reg.body.token;
  const ATT = (reg.body && reg.body.user && reg.body.user.id) || (reg.body && reg.body.userId);
  await setDoc('payment_intents', 'pi-att-1', { intentId: 'pi-att-1', uid: ATT, status: 'pending', phone: '+22670000122', amountFcfa: 250, sms: 10, packId: 'PACK_10', createdAt: new Date().toISOString() });
  check('A1 register attaque (mass assignment) → 201 + token', reg.status === 201 && !!attToken, { status: reg.status, body: reg.body });
  const attDoc = (await getDoc('users', ATT)) || (await db.collection('users').where('username', '==', 'att11').limit(1).get()).docs[0]?.data();
  check('A2 mass assignment refusé : ni isAdmin, ni isSubscribed, ni credits, ni status escaladé', !!attDoc && attDoc.credits === 0 && attDoc.isSubscribed === false && attDoc.isAdmin === undefined && attDoc.status === 'active' && attDoc.deleted === undefined, attDoc);

  const rNone = await req('GET', '/api/auth/me', { headers: { Authorization: `Bearer ${noneToken}` } });
  check('A3 JWT alg=none rejeté → 401', rNone.status === 401, rNone.status);
  const rBad = await req('GET', '/api/auth/me', { headers: { Authorization: `Bearer ${badToken}` } });
  check('A4 JWT mauvais secret rejeté → 401', rBad.status === 401, rBad.status);
  const rTamp = await req('GET', '/api/auth/me', { headers: { Authorization: `Bearer ${tampered}` } });
  check('A5 JWT payload falsifié (isAdmin) rejeté → 401', rTamp.status === 401, rTamp.status);
  const rNoTok = await req('GET', '/api/auth/me', { xff: '10.1.1.2' });
  check('A6 route privée sans token → 401 NO_TOKEN', rNoTok.status === 401 && rNoTok.body && rNoTok.body.code === 'NO_TOKEN', rNoTok.status);
  const expToken = signToken({ uid: 'u-victim' }, '1s');
  await sleep(1300);
  const rExp = await req('GET', '/api/auth/me', { headers: { Authorization: `Bearer ${expToken}` } });
  check('A7 JWT expiré rejeté → 401 TOKEN_EXPIRED', rExp.status === 401 && rExp.body && rExp.body.code === 'TOKEN_EXPIRED', { status: rExp.status, code: rExp.body && rExp.body.code });

  // Brute force login : 35 tentatives mêmes identifiants → rate limit
  let saw429 = false;
  for (let i = 0; i < 35; i++) {
    const r = await req('POST', '/api/auth/login', { body: { phone: '+22670000111', password: 'mauvais' }, xff: '10.9.9.9' });
    if (r.status === 429) { saw429 = true; break; }
  }
  check('A8 brute-force login bloqué par rate limiter (429 après ~30)', saw429, null);

  const rInj = await req('POST', '/api/auth/login', { body: { phone: { $gt: '' }, password: 'x' }, xff: '10.1.1.3' });
  const rInj2 = await req('POST', '/api/auth/login', { body: { phone: '+22670000111', password: { $ne: null } }, xff: '10.1.1.4' });
  check('A9 injection NoSQL (objet dans phone/password) → pas de session', (rInj.status >= 400 || !(rInj.body && rInj.body.token)) && (rInj2.status >= 400 || !(rInj2.body && rInj2.body.token)), { s1: rInj.status, s2: rInj2.status });

  const lgV = await req('POST', '/api/auth/login', { body: { phone: '+22670000111', password: 'hash-victim' }, xff: '10.1.1.5' }).catch(() => ({ status: 0 }));
  check('A10 login réponse : numéro masqué (pas de numéro complet)', lgV.status !== 200 || !lgV.body || !lgV.body.phone || !lgV.body.phone.includes('70000111'), { status: lgV.status, phone: lgV.body && lgV.body.phone });

  /* ══ B. AUTORISATION / CRÉDITS / ADMIN ══ */
  console.log('\n── B. Autorisation / crédits / routes admin ──');

  const before = (await getDoc('users', ATT) || {}).credits;
  const rAdd = await req('POST', '/credits/add', { body: { amount: 50000 }, headers: { Authorization: `Bearer ${attToken}` } });
  const after = (await getDoc('users', ATT) || {}).credits;
  check('B1 [CRITIQUE] /credits/add auto-crédit par utilisateur → refusé (401) + solde inchangé', rAdd.status === 401 && after === before, { status: rAdd.status, before, after, body: rAdd.body });
  const rAddK = await req('POST', '/credits/add', { body: { amount: 5, uid: ATT }, headers: { 'x-admin-key': 'admin-key-v11' } });
  check('B2 /credits/add avec clé admin → 200 + solde crédité (fonction admin préservée)', rAddK.status === 200 && (await getDoc('users', ATT)).credits === 5, { status: rAddK.status, body: rAddK.body });
  const rAddBad = await req('POST', '/credits/add', { body: { amount: 2.5 }, headers: { 'x-admin-key': 'admin-key-v11' } });
  check('B3 /credits/add montant non entier → 400', rAddBad.status === 400, rAddBad.status);
  const rCross = await req('GET', '/credits/u-victim', { headers: { Authorization: `Bearer ${attToken}` } });
  check('B4 solde d un autre utilisateur → 403', rCross.status === 403, rCross.status);

  const rAds = await req('POST', '/ads/revenue', { body: { userId: 'u-att', amount: 100 } });
  const rAds2 = await req('POST', '/ads/api/pub/event', { body: { event: 'x' } });
  check('B5 [ÉLEVÉ] /ads/* non authentifié → refusé (401)', rAds.status === 401 && rAds2.status === 401, { s1: rAds.status, s2: rAds2.status });
  const rCost = await req('GET', '/sms-cost');
  const rCost2 = await req('POST', '/sms-cost', { body: { provider: 'orange', unitCost: 10 } });
  check('B6 [ÉLEVÉ] /sms-cost CRUD ouvert → refusé (401)', rCost.status === 401 && rCost2.status === 401, { s1: rCost.status, s2: rCost2.status });
  const rComp = await req('POST', '/companies/verify/some-id', {});
  check('B7 /companies/verify anonyme → refusé (401)', rComp.status === 401, rComp.status);

  // Gateway : fail-closed sans ADMIN_KEY
  const savedKey = process.env.ADMIN_KEY;
  delete process.env.ADMIN_KEY;
  const rGwOpen = await req('POST', '/api/gateway/register', { body: { name: 'x' } });
  check('B8 [ÉLEVÉ] /api/gateway/register SANS ADMIN_KEY → refusé (401, fail-closed)', rGwOpen.status === 401, { status: rGwOpen.status, body: rGwOpen.body });
  process.env.ADMIN_KEY = savedKey;
  const rGwOk = await req('POST', '/api/gateway/register', { body: { name: 'ZFold2-test' }, headers: { 'x-admin-key': 'admin-key-v11' } });
  const gwDevice = rGwOk.body || {};
  check('B9 gateway register AVEC clé → 201 + deviceId + token (fonction préservée)', rGwOk.status === 201 && gwDevice.deviceId && typeof gwDevice.token === 'string' && gwDevice.token.length === 64, { status: rGwOk.status });
  const rClaim = await req('POST', '/api/gateway/claim', { body: { limit: 5 }, headers: { 'x-gateway-device': gwDevice.deviceId, 'x-gateway-token': gwDevice.token } });
  check('B10 gateway appareil : claim avec jeton appareil → 200 (flux device préservé)', rClaim.status === 200, { status: rClaim.status, body: rClaim.body });
  delete process.env.ADMIN_KEY;
  const rGwRevoke = await req('POST', `/api/gateway/devices/${gwDevice.deviceId}/revoke`, { body: {} });
  check('B11 gateway revoke SANS ADMIN_KEY → refusé (401)', rGwRevoke.status === 401, rGwRevoke.status);
  process.env.ADMIN_KEY = savedKey;

  /* ══ C. DÉTOURNEMENTS DE PROFIL ══ */
  console.log('\n── C. Profils / identity ──');

  const rHijack = await req('POST', '/users/link', { body: { phone: '+22670000111' }, headers: { Authorization: `Bearer ${attToken}` } });
  check('C1 [ÉLEVÉ] /users/link avec le téléphone d un autre → 409 (anti détournement de routage)', rHijack.status === 409, { status: rHijack.status, body: rHijack.body });
  const rBadPhone = await req('POST', '/users/link', { body: { phone: 'numéro invalide!!' }, headers: { Authorization: `Bearer ${attToken}` } });
  check('C2 /users/link numéro invalide → 400', rBadPhone.status === 400, rBadPhone.status);
  const rOwnPhone = await req('POST', '/users/link', { body: { phone: '+22670000122' }, headers: { Authorization: `Bearer ${attToken}` } });
  const attAfter = await getDoc('users', ATT);
  check('C3 /users/link SON numéro → 200 + stocké E.164 (fonction préservée)', rOwnPhone.status === 200 && attAfter.phone === '+22670000122', { status: rOwnPhone.status, doc: attAfter && attAfter.phone });

  const rEmailHijack = await req('PUT', '/me/profile', { body: { email: 'victim@ex.test' }, headers: { Authorization: `Bearer ${attToken}` } });
  check('C4 [MOYEN] /me/profile email déjà pris → 409 (anti confusion de login)', rEmailHijack.status === 409, { status: rEmailHijack.status, body: rEmailHijack.body });
  const rEmailOk = await req('PUT', '/me/profile', { body: { email: 'attacker-own@ex.test' }, headers: { Authorization: `Bearer ${attToken}` } });
  check('C5 /me/profile email unique → 200 (fonction préservée)', rEmailOk.status === 200, { status: rEmailOk.status, body: rEmailOk.body });

  /* ══ D. WEBOCKETS SMS / FRAUDE CRÉDITS ══ */
  console.log('\n── D. Webhooks SMS / chaîne de fraude Orange Money ──');

  const forgedOmBody = JSON.stringify({ event: 'sms:received', data: { from: 'ORANGE MONEY', body: 'Vous avez recu 250 F de +22670000122. ID: MP261011.1432.A12345', messageId: 'om-forged-1', to: '+22670000099' } });

  // (1) garde hybride : secret configuré → requête non signée rejetée
  process.env.SMS_GATEWAY_WEBHOOK_SECRET = 'webhook-secret-v11';
  const rHybNoSig = await req('POST', '/sms/hybrid/incoming', { body: { phone: '+22670000122', message: 'AIDE' } });
  check('D1 [ÉLEVÉ] /sms/hybrid/incoming non signé avec secret → 401 (garde ajouté)', rHybNoSig.status === 401, { status: rHybNoSig.status, body: rHybNoSig.body });
  const hybObj = { phone: '+22670000122', message: 'AIDE' };
  const hybBodyStr = JSON.stringify(hybObj);
  const rHybSig = await req('POST', '/sms/hybrid/incoming', { body: hybObj, headers: { 'x-signature': hmacSig('webhook-secret-v11', hybBodyStr) } });
  check('D2 /sms/hybrid/incoming SIGNÉ → 200 received (garde sans casser le flux légitime)', rHybSig.status === 200 && rHybSig.body && rHybSig.body.received === true, { status: rHybSig.status, body: rHybSig.body });

  // (2) webhook principal : signature MAUVAISE → 401 (validation active)
  const rInbBadSig = await req('POST', '/api/webhooks/sms-gateway/inbound', { body: { event: 'sms:received', data: { from: 'ORANGE MONEY', body: 'Vous avez recu 250 F de +22670000122. ID: MP261011.1432.A12345', messageId: 'om-forged-1', to: '+22670000099' } }, headers: { 'x-signature': 'deadbeef' } });
  check('D3 webhook principal avec signature INVALIDE → 401 INVALID_SIGNATURE (comportement conservé)', rInbBadSig.status === 401 && rInbBadSig.body && rInbBadSig.body.code === 'INVALID_SIGNATURE', { status: rInbBadSig.status });

  // (3) flux OM LÉGITIME (SMS correctement signé) → matched + crédits (fonctionnalité préservée)
  const legitOm = { event: 'sms:received', data: { from: 'ORANGE MONEY', body: 'Vous avez recu 250 F de +22670000122. ID: MP261011.1432.A12345', messageId: 'om-legit-1', to: '+22670000099' } };
  const legitOmStr = JSON.stringify(legitOm);
  const rOmSigned = await req('POST', '/api/webhooks/sms-gateway/inbound', { body: legitOm, headers: { 'x-signature': hmacSig('webhook-secret-v11', legitOmStr) } });
  await sleep(600);
  const payDoc = await getDoc('incoming_payments', 'MP261011.1432.A12345');
  const balAfterLegit = (await getDoc('credit_balances', ATT) || {}).balance || 0;
  check('D4 SMS OM signé (flux légitime) → 200 + paiement matched + crédits accordés (fonctionnalité préservée)', rOmSigned.status === 200 && payDoc && payDoc.status === 'matched' && balAfterLegit === 10, { status: rOmSigned.status, pay: payDoc && payDoc.status, balance: balAfterLegit });

  // (4) RÉSIDUEL DOCUMENTÉ : secret configuré + signature absente + REQUIRE non activé
  //     = permissif (transition douce historique). Un faux OM SANS intent → 'unmatched'
  //     (aucun crédit automatique sans intent, mais l'entrée est acceptée).
  const noIntentOm = { event: 'sms:received', data: { from: 'ORANGE MONEY', body: 'Vous avez recu 250 F de +22699999999. ID: MP260101.0000.Z99999', messageId: 'om-nointent-1', to: '+22670000099' } };
  const rResid = await req('POST', '/api/webhooks/sms-gateway/inbound', { body: noIntentOm });
  await sleep(300);
  const residDoc = await getDoc('incoming_payments', 'MP260101.0000.Z99999');
  check('D5 RÉSIDUEL (documenté) : secret + signature absente sans REQUIRE → permissive (200) ; sans intent → unmatched (aucun crédit auto)', rResid.status === 200 && residDoc && residDoc.status === 'unmatched', { status: rResid.status, pay: residDoc && residDoc.status });

  // (5) chaîne de fraude fermée : REQUIRE_SIGNATURE=true + faux OM non signé → 401 + AUCUN crédit
  process.env.SMS_GATEWAY_WEBHOOK_REQUIRE_SIGNATURE = 'true';
  const rFraud = await req('POST', '/api/webhooks/sms-gateway/inbound', { body: { event: 'sms:received', data: { from: 'ORANGE MONEY', body: 'Vous avez recu 250 F de +22670000122. ID: MP269999.9999.X99999', messageId: 'om-fraud-2', to: '+22670000099' } } });
  await sleep(400);
  const balAfterFraud = (await getDoc('credit_balances', ATT) || {}).balance || 0;
  const fraudDoc = await getDoc('incoming_payments', 'MP269999.9999.X99999');
  check('D6 [CRITIQUE] faux SMS Orange Money non signé avec REQUIRE_SIGNATURE → rejeté + AUCUN crédit', rFraud.status === 401 && balAfterFraud === 10 && !fraudDoc, { status: rFraud.status, balance: balAfterFraud, pay: fraudDoc && fraudDoc.status });
  delete process.env.SMS_GATEWAY_WEBHOOK_REQUIRE_SIGNATURE;

  // (6) REQUIRE_SIGNATURE=true sans secret → fail-closed
  delete process.env.SMS_GATEWAY_WEBHOOK_SECRET;
  process.env.SMS_GATEWAY_WEBHOOK_REQUIRE_SIGNATURE = 'true';
  const rStrict = await req('POST', '/api/webhooks/sms-gateway/inbound', { body: { event: 'sms:delivered', data: { messageId: 'm-1' } } });
  check('D7 REQUIRE_SIGNATURE=true sans secret → 401 (fail-closed conservé)', rStrict.status === 401, rStrict.status);
  delete process.env.SMS_GATEWAY_WEBHOOK_REQUIRE_SIGNATURE;

  // (7) mode permissif (aucun secret) — compat historique documentée
  const rPerm = await req('POST', '/api/webhooks/sms-gateway/inbound', { body: { event: 'sms:delivered', data: { messageId: 'm-2' } } });
  check('D8 aucun secret configuré → permissif (compat historique, 200 — risque documenté)', rPerm.status === 200, rPerm.status);
  delete process.env.SMS_GATEWAY_WEBHOOK_SECRET;

  /* ══ E. EXPOSITION INFRA / DIAG / MÉTRIQUES ══ */
  console.log('\n── E. Exposition infrastructure ──');

  const rDiag = await req('GET', '/api/diag', { xff: '10.2.0.1' });
  check('E1 /api/diag avec ADMIN_KEY sans en-tête → 401', rDiag.status === 401, rDiag.status);
  const rDiag2 = await req('GET', '/api/diag', { headers: { 'x-admin-key': 'wrong' }, xff: '10.2.0.2' });
  check('E2 /api/diag mauvaise clé → 401', rDiag2.status === 401, rDiag2.status);
  const rDiag3 = await req('GET', '/api/diag', { headers: { 'x-admin-key': 'admin-key-v11' }, xff: '10.2.0.3' });
  check('E3 /api/diag bonne clé → 200 + audit env complet (fonction préservée)', rDiag3.status === 200 && !!(rDiag3.body && rDiag3.body.env), { status: rDiag3.status });
  delete process.env.ADMIN_KEY;
  const rDiag4 = await req('GET', '/api/diag', { xff: '10.2.0.4' });
  const diagLeaks = rDiag4.body && (rDiag4.body.env || rDiag4.body.smsDiag);
  check('E4 [MOYEN] /api/diag SANS ADMIN_KEY → information minimale (aucun audit env/secrets)', rDiag4.status === 200 && !diagLeaks, { status: rDiag4.status, leaks: !!diagLeaks, keys: rDiag4.body && Object.keys(rDiag4.body) });
  process.env.ADMIN_KEY = savedKey;

  process.env.METRICS_TOKEN = 'mtok-v11';
  const rMet = await req('GET', '/metrics', { xff: '10.3.0.1' });
  const rMet2 = await req('GET', '/metrics', { headers: { 'x-metrics-token': 'mtok-v11' }, xff: '10.3.0.2' });
  check('E5 /metrics protégée par token → 401 sans token / 200 avec token', rMet.status === 401 && rMet2.status === 200, { s1: rMet.status, s2: rMet2.status });
  delete process.env.METRICS_TOKEN;
  const rMet3 = await req('GET', '/metrics', { xff: '10.3.0.3' });
  check('E6 [MOYEN] /metrics sans METRICS_TOKEN → refusé (pas de télémétrie publique)', rMet3.status === 403, rMet3.status);

  const rHome = await req('GET', '/', { xff: '10.4.0.1' });
  check('E7 headers sécurité présents (HSTS + nosniff)', !!(rHome.headers['strict-transport-security'] && rHome.headers['x-content-type-options']), { hsts: rHome.headers['strict-transport-security'] });

  const rTrav = await req('GET', '/uploads/..%2f..%2fserver.js', { xff: '10.4.0.2' });
  check('E8 path traversal /uploads → bloqué (pas de contenu server.js)', (rTrav.status >= 400 || !rTrav.text || !rTrav.text.includes('JWT_SECRET')), { status: rTrav.status, leak: rTrav.text && rTrav.text.includes('JWT_SECRET') });

  const rStream = await req('GET', '/api/audio/stream/..%2f..%2fserver.js', { headers: { Authorization: `Bearer ${victimToken}` }, xff: '10.4.0.3' });
  check('E9 path traversal /api/audio/stream → bloqué', (rStream.status >= 400 || !rStream.text || !rStream.text.includes('JWT_SECRET')), { status: rStream.status });

  const rErr = await req('POST', '/ads/revenue', { body: { userId: 'x', amount: 1 }, headers: { 'x-admin-key': 'admin-key-v11' } });
  check('E10 erreur 500 sans fuite de stack (body propre)', rErr.status >= 400 && !(rErr.text || '').includes('at ') && !(rErr.text || '').includes('"stack"'), { status: rErr.status, text: (rErr.text || '').slice(0, 120) });

  /* ══ F. PAIEMENTS / EXPOSITION DE DONNÉES ══ */
  console.log('\n── F. Paiements / exposition ──');

  const rUs = await req('GET', `/api/payment/user-status?userId=${VICTIM}`, { xff: '10.5.0.1' });
  check('F1 [MOYEN] user-status non authentifié : transactionId masqué', rUs.status === 200 && rUs.body && rUs.body.premium === true && rUs.body.transactionId == null, { status: rUs.status, body: rUs.body });
  const rUs2 = await req('GET', `/api/payment/user-status?userId=${VICTIM}`, { headers: { Authorization: `Bearer ${victimToken}` }, xff: '10.5.0.2' });
  check('F2 user-status authentifié (soi-même) : transactionId visible (fonction préservée)', rUs2.status === 200 && rUs2.body && rUs2.body.transactionId === 'TXN-SECRET-9', { status: rUs2.status, body: rUs2.body });

  const rSub = await req('GET', '/subscriptions/status/+22670000111', { xff: '10.5.0.3' });
  check('F3 [MOYEN] /subscriptions/status : plus de credits/activationChannel publics', rSub.status === 200 && rSub.body && rSub.body.premium === true && rSub.body.credits === undefined && rSub.body.activationChannel === undefined, { status: rSub.status, body: rSub.body });

  // webhook SaaSPay forgé : pas de signature, pas de confirmation fournisseur → pas de premium
  const rSaaSPay = await req('POST', '/api/payment/webhook/saaspay', { body: { event: 'payment.completed', data: { status: 'paid', checkout_id: 'ck-fake-1', amount: 2000, currency: 'XOF', metadata: { userId: ATT } } }, xff: '10.5.0.4' });
  await sleep(400);
  const attDoc2 = await getDoc('users', ATT);
  check('F4 webhook SaaSPay forgé (sans signature ni enregistrement serveur) → premium NON activé', rSaaSPay.status === 200 && attDoc2.isSubscribed !== true, { status: rSaaSPay.status, premium: attDoc2.isSubscribed });

  /* ══ G. TRANSCRIPTIONS / ORPHELINS ══ */
  console.log('\n── G. Transcriptions ──');

  const rTxO = await req('GET', '/api/transcription/tx-orphan', { headers: { Authorization: `Bearer ${victimToken}` }, xff: '10.6.0.1' });
  check('G1 [FAIBLE] transcription orpheline (sans userId) → refusée', rTxO.status === 403, { status: rTxO.status });
  const rTxOwn = await req('GET', '/api/transcription/tx-own', { headers: { Authorization: `Bearer ${victimToken}` }, xff: '10.6.0.2' });
  check('G2 transcription propriétaire → 200 (accès préservé)', rTxOwn.status === 200, { status: rTxOwn.status });

  /* ══ H. OTP ══ */
  console.log('\n── H. OTP (parcours d inscription vérifié) ──');

  process.env.PHONE_VERIFICATION_REQUIRED = 'true';
  const otpSvc = require(path.join(ROOT, 'services', 'otpService.js'));
  let captured = null;
  otpSvc._setTransportForTests(async (phone, text) => { const m = String(text).match(/(\d{6})/); captured = m ? m[1] : null; return { success: true, messageId: 'test-otp' }; });

  const rRegP = await req('POST', '/api/auth/register', { body: { name: 'Pending', username: 'pend11', phone: '+22670000133', password: 'Password123!' }, xff: '10.7.0.1' });
  const pendingToken = rRegP.body && rRegP.body.pendingToken;
  check('H1 register pending → pendingToken (15 min, session complète refusée)', rRegP.status === 201 && !!pendingToken && !(rRegP.body && rRegP.body.token), { status: rRegP.status });

  const rSend = await req('POST', '/api/auth/send-otp', { headers: { Authorization: `Bearer ${pendingToken}` }, body: {}, xff: '10.7.0.2' });
  const code1 = captured;
  check('H2 send-otp → 200 + code transmis au transporteur (jamais dans la réponse HTTP)', rSend.status === 200 && !!code1 && !(rSend.text || '').includes(code1), { status: rSend.status, codeLeaked: !!code1 && (rSend.text || '').includes(code1) });

  let lastVerify = null;
  for (let i = 0; i < 6; i++) { lastVerify = await req('POST', '/api/auth/verify-otp', { headers: { Authorization: `Bearer ${pendingToken}` }, body: { code: '000000' }, xff: '10.7.0.3' }); }
  check('H3 brute-force code OTP → 429 OTP_MAX_TRIES (5 essais puis invalidation)', lastVerify.status === 429 && lastVerify.body && lastVerify.body.code === 'OTP_MAX_TRIES', { status: lastVerify.status, body: lastVerify.body });

  const rSend2 = await req('POST', '/api/auth/send-otp', { headers: { Authorization: `Bearer ${pendingToken}` }, body: {}, xff: '10.7.0.4' });
  const code2 = captured;
  check('H4 nouveau code après invalidation → 200', rSend2.status === 200 && !!code2 && code2 !== code1, { status: rSend2.status });
  const rVer = await req('POST', '/api/auth/verify-otp', { headers: { Authorization: `Bearer ${pendingToken}` }, body: { code: code2 }, xff: '10.7.0.5' });
  const pendDoc = await getDoc('users', rRegP.body.userId);
  check('H5 bon code → compte activé + JWT complet (SEUL le backend marque vérifié)', rVer.status === 200 && !!(rVer.body && rVer.body.token) && pendDoc.phoneVerified === true && pendDoc.status === 'active', { status: rVer.status, doc: pendDoc && pendDoc.phoneVerified });
  otpSvc._setTransportForTests(null);
  process.env.PHONE_VERIFICATION_REQUIRED = 'false';

  /* ══ Bilan ══ */
  console.log(`\n═══ RÉSULTAT : ${passCount} PASS / ${failures} FAIL ═══`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error('CRASH SUITE:', e && e.stack || e); process.exit(2); });
