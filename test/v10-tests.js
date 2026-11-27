'use strict';
/**
 * Tests — Mission v10 : suppression de compte fiable (scrub étendu, données
 * associées, purge idempotente, blocage re-login). Firestore mémoire + fichiers
 * audio réels sous uploads/ (nettoyés par le test) — aucune donnée réelle.
 */
process.env.LOG_LEVEL = 'error';
process.env.JWT_SECRET = 'test-secret-v10';
process.env.ADMIN_KEY = 'admin-key-v10';
delete process.env.REDIS_URL;

const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const ROOT = path.join(__dirname, '..');

let failures = 0;
const check = (name, cond, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : ' → ' + JSON.stringify(extra ?? null).slice(0, 220)}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeDb() {
  const store = new Map();
  let auto = 0;
  const colMap = (n) => { if (!store.has(n)) store.set(n, new Map()); return store.get(n); };
  const docRef = (col, id) => ({
    id,
    get: async () => { const d = colMap(col).get(id); return { exists: !!d, id, data: () => (d ? JSON.parse(JSON.stringify(d)) : undefined), ref: docRef(col, id) }; },
    set: async (data, opts) => { const p = colMap(col).get(id) || {}; colMap(col).set(id, Object.assign(opts && opts.merge ? p : {}, JSON.parse(JSON.stringify(data)))); },
    update: async (data) => { Object.assign(colMap(col).get(id) || {}, JSON.parse(JSON.stringify(data))); },
    delete: async () => colMap(col).delete(id),
  });
  return {
    _store: store,
    collection: (name) => ({
      doc: (id) => docRef(name, id || `auto-${++auto}`),
      add: async (data) => { const id = `auto-${++auto}`; colMap(name).set(id, JSON.parse(JSON.stringify(data))); return { id, ref: docRef(name, id) }; },
      where(f1, _op, v1) { return { limit(n) { return { async get() {
        const docs = [...colMap(name).entries()].filter(([, d]) => {
          if (f1 === 'members') return (d[f1] || []).includes(v1);
          return d[f1] === v1;
        }).map(([id, d]) => ({ id, data: () => JSON.parse(JSON.stringify(d)), ref: docRef(name, id) }));
        return { docs: docs.slice(0, n), empty: docs.length === 0 };
      } }; }, async get() { return { empty: true, docs: [] }; } }; },
    }),
  };
}
const db = makeDb();
require.cache[path.join(ROOT, 'config', 'firebase.js')] = { id: 'fb', filename: path.join(ROOT, 'config/firebase.js'), loaded: true, exports: db };
// Les deux middlewares d'auth sont stubbés (uid injecté) — la LOGIQUE de
// suppression est ce qui est testé ici.
require.cache[path.join(ROOT, 'middleware', 'firebaseAuth.js')] = { id: 'fa', filename: path.join(ROOT, 'middleware/firebaseAuth.js'), loaded: true, exports: (req, _res, next) => { req.user = { uid: global.__AUTH_UID || 'u-del' }; next(); } };
require.cache[path.join(ROOT, 'middleware', 'authenticate.js')] = { id: 'au', filename: path.join(ROOT, 'middleware/authenticate.js'), loaded: true, exports: (req, _res, next) => { req.user = { uid: 'u-me' }; next(); } };

const otpHmac = (v) => crypto.createHmac('sha256', String(process.env.JWT_SECRET || 'omnisms-otp')).update(String(v)).digest('hex');

(async () => {
  const { cleanupAssociatedData } = require(path.join(ROOT, 'services', 'accountCleanup.js'));

  /* ══ Données de départ ══ */
  await db.collection('users').doc('u-del').set({
    name: 'Ali', username: 'ali', phone: '+22670000090', phoneRaw: '70 00 00 90',
    email: 'ali@ex.test', password: 'hash-ancien', fcmTokens: ['tk'], status: 'active',
  });
  await db.collection('users').doc('u-other').set({ name: 'Bob', phone: '+22670000091', status: 'active' });
  await db.collection('users').doc('u-me').set({ phone: '+22670000092', phoneRaw: '70 00 00 92', password: 'hash', status: 'active' });

  // Fichier audio RÉEL du compte supprimé (référencé par son message)
  const audioDir = path.join(ROOT, 'uploads', 'audio');
  fs.mkdirSync(audioDir, { recursive: true });
  const audioPath = path.join(audioDir, 'v10-audio.wav');
  fs.writeFileSync(audioPath, Buffer.alloc(2048));

  // messages : 2 envoyés par u-del (1 avec audio), 1 envoyé par u-other
  await db.collection('messages').doc('msg1').set({ senderId: 'u-del', senderName: 'Ali', receiverId: 'u-other', content: 'salut Bob', audioUrl: `/uploads/audio/v10-audio.wav`, transcription: 'salut Bob (vocal)' });
  await db.collection('messages').doc('msg2').set({ senderId: 'u-del', senderName: 'Ali', receiverId: 'u-other', content: 're Bob', audioUrl: null });
  await db.collection('messages').doc('msg3').set({ senderId: 'u-other', senderName: 'Bob', receiverId: 'u-del', content: 'message de Bob' });
  // conversations externes : 1 au compte supprimé, 1 à l'autre utilisateur
  await db.collection('external_conversations').doc('conv-del').set({ ownerUid: 'u-del', externalPhone: '+22670000100', lastMessage: 'sensitive' });
  await db.collection('external_conversations').doc('conv-other').set({ ownerUid: 'u-other', externalPhone: '+22670000101' });
  // audio_messages / transcriptions / device_tokens / adRevenues
  await db.collection('audio_messages').doc('am1').set({ uploaderId: 'u-del', url: `/uploads/audio/v10-audio.wav` });
  await db.collection('transcriptions').doc('tx1').set({ userId: 'u-del', text: 'x' });
  await db.collection('device_tokens').doc('tok-del').set({ uid: 'u-del', token: 'fcm-token' });
  await db.collection('device_tokens').doc('tok-other').set({ uid: 'u-other', token: 'keep' });
  await db.collection('adRevenues').doc('ad1').set({ userId: 'u-del', amount: 5 });
  // otp_codes : doc du numéro du compte (hashé) + doc d'un autre numéro
  await db.collection('otp_codes').doc(`h:${otpHmac('+22670000090')}`).set({ code: '123456' });
  await db.collection('otp_codes').doc(`h:${otpHmac('+22670000091')}`).set({ code: '654321' });
  // groupe avec les deux utilisateurs
  await db.collection('groups').doc('grp1').set({ name: 'g', members: ['u-del', 'u-other'], ownerId: 'u-other' });
  // FINANCIER (doit être conservé)
  await db.collection('leekpay_payments').doc('ck-fin').set({ userId: 'u-del', amount: 2000, currency: 'XOF', status: 'paid' });
  await db.collection('credit_ledger').doc('led1').set({ userId: 'u-del', delta: -5, reason: 'sms' });

  /* ══ 1. POST /api/account/delete (auth stubbée uid=u-del) ══ */
  const accountRouter = require(path.join(ROOT, 'routes', 'accountDeletion.js'));
  const meRouter = require(path.join(ROOT, 'routes', 'me.js'));
  const authRouter = require(path.join(ROOT, 'routes', 'auth.js'));
  const app = express();
  app.use(express.json());
  app.use('/api/account', accountRouter);
  app.use('/api/me', meRouter);
  app.use('/api/auth', authRouter);
  const apiServer = http.createServer(app);
  const apiPort = await new Promise((r) => apiServer.listen(0, '127.0.0.1', () => r(apiServer.address().port)));
  const post = (p, body, headers = {}) => fetch(`http://127.0.0.1:${apiPort}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const del = (p) => fetch(`http://127.0.0.1:${apiPort}${p}`, { method: 'DELETE' });
  const getDoc = async (col, id) => { const s = await db.collection(col).doc(id).get(); return s.exists ? s.data() : null; };

  const resp = await post('/api/account/delete', {});
  const respBody = await resp.json();
  check('suppression : 200 + résumé de nettoyage renvoyé', resp.status === 200 && respBody.cleanup && typeof respBody.cleanup.anonymizedMessages === 'number', { status: resp.status, body: respBody });

  const u = await getDoc('users', 'u-del');
  check('scrub : phone, phoneRaw, password, fcmTokens, email anonymisés', u.phone === null && u.phoneRaw === null && u.password === null && Array.isArray(u.fcmTokens) && u.fcmTokens.length === 0 && /deleted_/.test(u.email), u);
  check('scrub : deleted=true + purgeDueAt ~30 jours', u.deleted === true && !!u.purgeDueAt, u);

  const m1 = await getDoc('messages', 'msg1');
  check('messages du compte : identité anonymisée + audioUrl null', m1.senderId === null && m1.senderName === 'Utilisateur supprimé' && m1.audioUrl === null, m1);
  check('messages du compte : contenu et transcription CONSERVÉS (historique du destinataire)', m1.content === 'salut Bob' && m1.transcription === 'salut Bob (vocal)', m1);
  check('message de l AUTRE utilisateur : intact', (await getDoc('messages', 'msg3')).content === 'message de Bob' && (await getDoc('messages', 'msg3')).senderId === 'u-other', null);
  check('fichier audio réel supprimé du disque', !fs.existsSync(audioPath), audioPath);
  check('conversations externes : celle du compte supprimée, celle de l autre conservée', !(await getDoc('external_conversations', 'conv-del')) && !!(await getDoc('external_conversations', 'conv-other')), null);
  check('audio_messages + transcriptions du compte supprimés', !(await getDoc('audio_messages', 'am1')) && !(await getDoc('transcriptions', 'tx1')), null);
  check('device_tokens du compte supprimé (celui de l autre conservé)', !(await getDoc('device_tokens', 'tok-del')) && !!(await getDoc('device_tokens', 'tok-other')), null);
  check('adRevenues du compte supprimés', !(await getDoc('adRevenues', 'ad1')), null);
  check('otp_codes du numéro supprimé (celui du autre numéro conservé)', !(await getDoc('otp_codes', `h:${otpHmac('+22670000090')}`)) && !!(await getDoc('otp_codes', `h:${otpHmac('+22670000091')}`)), null);
  check('groupes : le compte quitté, les autres membres conservés', (await getDoc('groups', 'grp1')).members.includes('u-del') === false && (await getDoc('groups', 'grp1')).members.includes('u-other') === true, null);
  check('FINANCIER conservé (leekpay_payments + credit_ledger)', !!(await getDoc('leekpay_payments', 'ck-fin')) && !!(await getDoc('credit_ledger', 'led1')), null);
  check('audit écrit (compteurs sans PII)', !!(await getDoc('account_deletions', 'u-del')), null);

  /* ══ 2. Re-login impossible ══ */
  // (a) Après le scrub, le téléphone n'existe plus → aucun login possible (401).
  const lg0 = await post('/api/auth/login', { phone: '+22670000090', password: 'x' });
  check('re-login après scrub → 401 (compte introuvable — téléphone supprimé)', lg0.status === 401, lg0.status);
  // (b) Compte legacy soft-deleted AVEC téléphone encore présent (créé avant le
  // correctif) → le garde ACCOUNT_DELETED doit le bloquer explicitement.
  await db.collection('users').doc('u-legacy-del').set({
    deleted: true, phone: '+22670000095', password: 'hash-legacy', status: 'active', name: 'Legacy',
  });
  const lg = await post('/api/auth/login', { phone: '+22670000095', password: 'x' });
  const lgBody = await lg.json().catch(() => ({}));
  check('re-login compte legacy supprimé → 403 ACCOUNT_DELETED (garde)', lg.status === 403 && lgBody.code === 'ACCOUNT_DELETED', { status: lg.status, body: lgBody });

  /* ══ 3. DELETE /me (2ᵉ chemin) : même nettoyage + scrub étendu ══ */
  global.__AUTH_UID = 'u-me';
  const respMe = await del('/api/me');
  const uMe = await getDoc('users', 'u-me');
  check('DELETE /me → 200 + scrub étendu (phoneRaw/password null)', respMe.status === 200 && uMe.phoneRaw === null && uMe.password === null && uMe.deleted === true, { status: respMe.status, uMe });

  /* ══ 4. Purge définitive idempotente ══ */
  const cutoffIso = new Date(Date.now() - 40 * 86400 * 1000).toISOString();
  await db.collection('users').doc('u-old').set({ deleted: true, deletedAt: cutoffIso, name: 'Old' });
  await db.collection('users').doc('u-young').set({ deleted: true, deletedAt: new Date(Date.now() - 86400 * 1000).toISOString(), name: 'Young' });
  const p1 = await post('/api/account/admin/purge-expired', {}, { 'x-admin-key': 'admin-key-v10' });
  const p1Body = await p1.json();
  check('purge : 200, 1 compte expiré purgé', p1.status === 200 && p1Body.purged === 1, p1Body);
  check('purge : doc users supprimé pour u-old, u-young conservé (rétention)', !(await getDoc('users', 'u-old')) && !!(await getDoc('users', 'u-young')), null);
  const p2 = await post('/api/account/admin/purge-expired', {}, { 'x-admin-key': 'admin-key-v10' });
  const p2Body = await p2.json();
  check('purge répétée → 0 purgé, AUCUNE erreur (idempotente)', p2.status === 200 && p2Body.purged === 0, p2Body);
  const p3 = await post('/api/account/admin/purge-expired', {}, { 'x-admin-key': 'mauvaise-cle' });
  check('purge sans bonne clé admin → 401 (protégée)', p3.status === 401, p3.status);
  check('comptes des AUTRES jamais touchés par la purge', !!(await getDoc('users', 'u-other')) && !!(await getDoc('users', 'u-del')), null);

  apiServer.close();
  console.log(failures === 0 ? '\nMISSION V10 OK' : `\n${failures} ÉCHEC(S)`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('FATALE:', e); process.exit(1); });
