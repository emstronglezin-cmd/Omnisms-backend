'use strict';
/**
 * OmniSMS — Tests V13 : sécurisation des montants Premium (C-01)
 * ════════════════════════════════════════════════════════════════
 *
 * Vérifie que le backend reste SEUL juge du prix :
 *   M1  offre inconnue (offerId arbitraire)            → 400 UNKNOWN_OFFER
 *   M2  montant client falsifié (100 au lieu de 2000)  → 400 INVALID_AMOUNT
 *   M3  montant client invalide (chaîne, négatif, 0)   → 400 INVALID_AMOUNT
 *   M4  devise falsifiée (XXX)                          → 400 INVALID_AMOUNT
 *   M5  montant correct envoyé par le client            → accepté, tarif serveur
 *   M6  aucun montant envoyé (compat frontend actuel)   → accepté, tarif serveur
 *   M7  le checkout fournisseur reçoit EXACTEMENT le tarif serveur
 *   M8  webhook signé payé au bon montant               → Premium activé
 *   M9  double confirmation (même webhook 2×)           → idempotent, 1 seule activation
 *   M10 webhook signé avec montant annoncé insuffisant  → activation refusée
 *   M11 webhook NON signé + fournisseur confirme 100 F  → activation refusée
 *       (montant réellement payé ≠ prix prévu)
 *   M12 poll : fournisseur payé mais montant insuffisant → activation refusée
 *   M13 compat LEGACY : enregistrement d'avant correctif (sans expectedAmount)
 *       + fournisseur confirme le tarif serveur         → activation OK
 *   M14 LEGACY + fournisseur confirme 100 F (fraude d'avant correctif)
 *       → activation refusée (le tarif serveur fait foi, pas le montant stocké)
 *   M15 webhook sur un checkoutId sans enregistrement serveur → refusé
 *   M16 l'enregistrement serveur n'est jamais écrasé par la notification
 *       (userId/orderId/montant d'origine préservés)
 *
 * Aucun réseau, aucune credential, aucun paiement réel :
 * Firestore et le fournisseur SaaSPay sont des mocks en mémoire.
 *
 * Usage : node test/payment-amount-v13-tests.js
 */

const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ ${name}\n     ↳ ${err.message}`);
    failed++;
    failures.push({ name, message: err.message });
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'Assertion échouée'); }
function assertEqual(a, e, msg) {
  if (a !== e) throw new Error(`${msg || 'Valeur inattendue'} — attendu ${JSON.stringify(e)}, reçu ${JSON.stringify(a)}`);
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* ── ENV ── */
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET='unit-test-secret-not-for-production-123456789';
process.env.ADMIN_KEY = 'test-admin-key-1234';

/* ── MOCK Firestore (sans _stub : les routes testent !db._stub) ── */
function createFirestoreMock() {
  const store = new Map();
  const col = (n) => { if (!store.has(n)) store.set(n, new Map()); return store.get(n); };
  const docApi = (name, id) => ({
    async get() {
      const obj = col(name).get(id);
      return { id, exists: obj !== undefined, data: () => (obj ? { ...obj } : undefined) };
    },
    async set(obj, opts) {
      const cur = col(name).get(id) || {};
      col(name).set(id, opts && opts.merge ? { ...cur, ...obj } : { ...obj });
    },
    async update(obj) {
      if (!col(name).has(id)) throw new Error('no entity: ' + id);
      col(name).set(id, { ...col(name).get(id), ...obj });
    },
    async delete() { col(name).delete(id); },
  });
  const queryApi = (name, state) => ({
    where(f, _op, v) { state.filters.push({ f, v }); return queryApi(name, state); },
    limit(n) { state.lim = n; return queryApi(name, state); },
    async get() {
      let rows = [...col(name).entries()].map(([id, o]) => ({ id, ...o }));
      for (const flt of state.filters) rows = rows.filter(r => r[flt.f] === flt.v);
      if (state.lim) rows = rows.slice(0, state.lim);
      const docs = rows.map(r => ({ id: r.id, data: () => { const { id, ...rest } = r; return rest; } }));
      return { empty: docs.length === 0, docs, size: docs.length };
    },
  });
  return {
    _store: store,
    collection(name) {
      const api = queryApi(name, { filters: [], lim: null });
      api.add = async (obj) => {
        const id = 'auto-' + Math.random().toString(36).slice(2, 10);
        col(name).set(id, { ...obj });
        return { id };
      };
      api.doc = (id) => docApi(name, String(id));
      return api;
    },
    runTransaction: async (fn) => fn({ get: async (r) => r.get(), set: (r, o, p) => r.set(o, p), update: (r, o) => r.update(o) }),
  };
}

/* ── MOCK fournisseur SaaSPay ── */
const provider = {
  configured: true,
  created   : [],       // checkouts créés (payloads exacts envoyés au « fournisseur »)
  checkouts : {},       // checkoutId → { status, amount, currency, metadata }
  seq       : 0,
  isConfigured: () => provider.configured,
  createCheckout: async ({ amount, currency, metadata }) => {
    const id = `ck_v13_${++provider.seq}`;
    provider.created.push({ checkoutId: id, amount, currency, metadata });
    provider.checkouts[id] = { status: 'pending', amount, currency, metadata: metadata || {} };
    return { checkoutId: id, paymentUrl: `https://pay.saspay.me/checkout/${id}`, status: 'pending', expiresAt: null, amount, currency };
  },
  getCheckoutStatus: async (checkoutId) => {
    const e = provider.checkouts[checkoutId];
    if (!e) throw new Error(`SaaSPay status error (404): checkout inconnu ${checkoutId}`);
    return {
      checkoutId, status: e.status, amount: e.amount, currency: e.currency,
      paidAt: e.status === 'paid' ? '2026-12-02T12:00:00Z' : null,
      paymentMethod: 'mobile_money', metadata: e.metadata || {}, customer: {},
      isPaid: e.status === 'paid',
    };
  },
  verifyWebhookSignature: (rawBody, signature) => signature === 'valid-hmac-signature',
  validateAmount: (amount, currency) => {
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0) throw new Error(`Montant invalide : ${amount}.`);
    if (!['XOF', 'EUR', 'USD'].includes(String(currency || '').toUpperCase())) throw new Error('Devise non supportée.');
  },
  getConfigStatus: () => ({ configured: true }),
  maskSensitiveFields: (o) => o,
  PREMIUM_AMOUNT  : 2000,
  PREMIUM_CURRENCY: 'XOF',
};

/* ── HTTP helpers ── */
let server = null;
let baseUrl = '';
function req(method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const uid=p==='/api/payment/leekpay'?body?.userId:null;
    const auth=uid?{authorization:'Bearer '+require('jsonwebtoken').sign({uid},process.env.JWT_SECRET)}:{};
    const r = http.request(baseUrl + p, {
      method,
      headers: { 'content-type': 'application/json', ...(data ? { 'content-length': Buffer.byteLength(data) } : {}), ...auth, ...headers },
    }, (res) => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => { res.bodyText = buf; res.status = res.statusCode; resolve(res); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
const postJson = (p, body, headers) => req('POST', process.env.TEST_LEGACY_PAYMENT ? p.replace('/webhook/saaspay', '/webhook/leekpay') : p, body, headers);
const jsonOf = async (res) => JSON.parse(res.bodyText);

const SIGNED = { 'x-saaspay-signature': 'valid-hmac-signature', 'x-saaspay-event': 'payment.completed' };
const db = createFirestoreMock();
const userDoc = (uid) => db._store.get('users')?.get(uid);
const payDoc  = (id)  => db._store.get('leekpay_payments')?.get(id);

async function main() {
  console.log('\n━━━ V13 — SÉCURISATION DES MONTANTS PREMIUM (C-01) ━━━\n');

  /* Injection des mocks AVANT tout require applicatif */
  require.cache[require.resolve(path.join(ROOT, 'config/firebase'))] = {
    id: 'mock-firebase', filename: 'mock-firebase', loaded: true, exports: db,
  };
  require.cache[require.resolve(path.join(ROOT, 'services/saaspay'))] = {
    id: 'mock-saaspay', filename: 'mock-saaspay', loaded: true, exports: provider,
  };
  require.cache[require.resolve(path.join(ROOT, 'services/leekpay'))] = {
    id: 'mock-leekpay', filename: 'mock-leekpay', loaded: true, exports: provider,
  };

  const express = require(path.join(ROOT, 'node_modules/express'));
  const app = express();
  app.use(express.json({ verify: (rq, _rs, buf) => { rq.rawBody = buf.toString('utf8'); } }));
  app.use('/api/payment', require(path.join(ROOT, process.env.TEST_LEGACY_PAYMENT ? 'routes/payment.leekpay' : 'routes/payment.saaspay')));

  server = http.createServer(app);
  server.unref();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  /* ═══ Création : offres et montants ═══ */
  await test('M1 — offerId inconnu → 400 UNKNOWN_OFFER (aucun checkout créé)', async () => {
    const before = provider.created.length;
    const res = await postJson('/api/payment/leekpay', { userId: 'u-m1', offerId: 'pack_diamant_99' });
    const body = await jsonOf(res);
    assertEqual(res.status, 400, 'statut HTTP');
    assertEqual(body.code, 'UNKNOWN_OFFER', 'code erreur');
    assertEqual(provider.created.length, before, 'aucun checkout fournisseur créé');
  });

  await test('M2 — montant client falsifié (100 F) → 400 INVALID_AMOUNT', async () => {
    const before = provider.created.length;
    const res = await postJson('/api/payment/leekpay', { userId: 'u-m2', amount: 100 });
    const body = await jsonOf(res);
    assertEqual(res.status, 400, 'statut HTTP');
    assertEqual(body.code, 'INVALID_AMOUNT', 'code erreur (contrat conservé)');
    assertEqual(body.expectedAmount, 2000, 'tarif serveur indiqué');
    assertEqual(provider.created.length, before, 'aucun checkout créé');
  });

  await test('M3 — montants invalides (chaîne, négatif, zéro, booléen) → 400 INVALID_AMOUNT', async () => {
    for (const amount of ['abc', -5, 0, true, {}]) {
      const res = await postJson('/api/payment/leekpay', { userId: 'u-m3', amount });
      assertEqual(res.status, 400, `statut pour amount=${JSON.stringify(amount)}`);
      assertEqual((await jsonOf(res)).code, 'INVALID_AMOUNT', `code pour amount=${JSON.stringify(amount)}`);
    }
  });

  await test('M4 — devise falsifiée (XXX) → 400 INVALID_AMOUNT', async () => {
    const res = await postJson('/api/payment/leekpay', { userId: 'u-m4', currency: 'XXX' });
    const body = await jsonOf(res);
    assertEqual(res.status, 400, 'statut HTTP');
    assertEqual(body.code, 'INVALID_AMOUNT', 'code erreur');
  });

  await test('M5 — montant correct (2000) accepté ; tarif appliqué = tarif serveur', async () => {
    db.collection('users').doc('u-m5').set({ isSubscribed: false });
    const res = await postJson('/api/payment/leekpay', { userId: 'u-m5', amount: 2000, currency: 'XOF' });
    const body = await jsonOf(res);
    assertEqual(res.status, 200, 'statut HTTP');
    assertEqual(body.amount, 2000, 'montant de la réponse');
    assertEqual(body.currency, 'XOF', 'devise de la réponse');
  });

  await test('M6 — sans montant (frontend actuel) → accepté, tarif serveur 2000 XOF', async () => {
    db.collection('users').doc('u-m6').set({ isSubscribed: false });
    const res = await postJson('/api/payment/leekpay', { userId: 'u-m6' });
    const body = await jsonOf(res);
    assertEqual(res.status, 200, 'statut HTTP');
    assertEqual(body.amount, 2000, 'montant serveur appliqué');
    assertEqual(body.currency, 'XOF', 'devise serveur appliquée');
  });

  await test('M7 — le checkout fournisseur reçoit EXACTEMENT le tarif serveur', async () => {
    const last = provider.created[provider.created.length - 1];
    assertEqual(last.amount, 2000, 'montant envoyé au fournisseur');
    assertEqual(last.currency, 'XOF', 'devise envoyée au fournisseur');
    const rec = payDoc(last.checkoutId);
    assert(rec, 'enregistrement serveur présent');
    assertEqual(rec.expectedAmount, 2000, 'snapshot expectedAmount');
    assertEqual(rec.expectedCurrency, 'XOF', 'snapshot expectedCurrency');
    assertEqual(rec.offerId, 'premium', 'snapshot offerId');
  });

  /* ═══ Confirmation : bon montant, doubles, montants insuffisants ═══ */
  await test('M8 — webhook signé payé au bon montant → Premium activé', async () => {
    db.collection('users').doc('u-m8').set({ isSubscribed: false });
    const create = await postJson('/api/payment/leekpay', { userId: 'u-m8' });
    const { checkout_id: checkoutId } = await jsonOf(create);
    provider.checkouts[checkoutId].status = 'paid';
    await postJson('/api/payment/webhook/saaspay', {
      event: 'payment.completed',
      data : { checkout_id: checkoutId, status: 'paid', amount: 2000, currency: 'XOF', metadata: { userId: 'u-m8' } },
    }, SIGNED);
    await sleep(400);
    assertEqual(userDoc('u-m8').isSubscribed, true, 'Premium activé');
    assertEqual(payDoc(checkoutId).premiumActivated, true, 'paiement marqué activé');
  });

  await test('M9 — double confirmation (même webhook rejoué) → idempotent, 1 seule activation', async () => {
    db.collection('users').doc('u-m9').set({ isSubscribed: false });
    const create = await postJson('/api/payment/leekpay', { userId: 'u-m9' });
    const { checkout_id: checkoutId } = await jsonOf(create);
    provider.checkouts[checkoutId].status = 'paid';
    const payload = {
      event: 'payment.completed',
      data : { checkout_id: checkoutId, status: 'paid', amount: 2000, currency: 'XOF', metadata: { userId: 'u-m9' } },
    };
    await postJson('/api/payment/webhook/saaspay', payload, SIGNED);
    await sleep(400);
    const subsBefore = [...db._store.get('subscriptions').values()].filter(s => s.userId === 'u-m9').length;
    await postJson('/api/payment/webhook/saaspay', payload, SIGNED);   // replay
    await postJson('/api/payment/webhook/saaspay', payload, SIGNED);   // replay 2
    await sleep(400);
    const subsAfter = [...db._store.get('subscriptions').values()].filter(s => s.userId === 'u-m9').length;
    assertEqual(subsBefore, 1, 'une seule souscription après le 1er webhook');
    assertEqual(subsAfter, 1, 'aucune souscription supplémentaire après replay');
  });

  await test('M10 — webhook signé avec montant annoncé insuffisant (500) → activation refusée', async () => {
    db.collection('users').doc('u-m10').set({ isSubscribed: false });
    const create = await postJson('/api/payment/leekpay', { userId: 'u-m10' });
    const { checkout_id: checkoutId } = await jsonOf(create);
    provider.checkouts[checkoutId].status = 'paid';
    await postJson('/api/payment/webhook/saaspay', {
      event: 'payment.completed',
      data : { checkout_id: checkoutId, status: 'paid', amount: 500, currency: 'XOF', metadata: { userId: 'u-m10' } },
    }, SIGNED);
    await sleep(400);
    assertEqual(userDoc('u-m10').isSubscribed, false, 'Premium NON activé');
    assertEqual(payDoc(checkoutId).premiumActivated, false, 'activation marquée refusée');
  });

  await test('M11 — webhook NON signé + fournisseur confirme un paiement de 100 F → refusé', async () => {
    db.collection('users').doc('u-m11').set({ isSubscribed: false });
    const create = await postJson('/api/payment/leekpay', { userId: 'u-m11' });
    const { checkout_id: checkoutId } = await jsonOf(create);
    // Le fraudeur a réellement payé… 100 F sur une session détournée
    provider.checkouts[checkoutId].status = 'paid';
    provider.checkouts[checkoutId].amount = 100;
    await postJson('/api/payment/webhook/saaspay', {
      event: 'payment.completed',
      data : { checkout_id: checkoutId, status: 'paid', amount: 100, currency: 'XOF', metadata: { userId: 'u-m11' } },
    }, { 'x-saaspay-event': 'payment.completed' });   // aucune signature
    await sleep(400);
    assertEqual(userDoc('u-m11').isSubscribed, false, 'Premium NON activé (montant réel ≠ prix prévu)');
    assertEqual(payDoc(checkoutId).premiumActivated, false, 'activation refusée');
  });

  await test('M12 — poll : fournisseur payé mais montant insuffisant → activation refusée', async () => {
    db.collection('users').doc('u-m12').set({ isSubscribed: false });
    const create = await postJson('/api/payment/leekpay', { userId: 'u-m12' });
    const { checkout_id: checkoutId } = await jsonOf(create);
    provider.checkouts[checkoutId].status = 'paid';
    provider.checkouts[checkoutId].amount = 250;   // session payée à rabais
    const res = await postJson(`/api/payment/poll/${checkoutId}`, { userId: 'u-m12' });
    const body = await jsonOf(res);
    assertEqual(res.status, 200, 'statut HTTP');
    assertEqual(body.isPaid, true, 'session payée vue');
    assertEqual(body.callerPremium, false, 'compte NON Premium');
    assert(body.activationState !== 'activated', `activation refusée (${body.activationState})`);
    assertEqual(userDoc('u-m12').isSubscribed, false, 'Premium NON activé en base');
  });

  await test('M13 — LEGACY : enregistrement d’avant correctif + fournisseur confirme 2000 → activé', async () => {
    // Simule un paiement créé AVANT le déploiement (pas de expectedAmount/offerId)
    db.collection('users').doc('u-m13').set({ isSubscribed: false });
    db.collection('leekpay_payments').doc('ck_v13_legacy_ok').set({
      checkoutId: 'ck_v13_legacy_ok', orderId: 'OMNI-LP-LEGACY-1', userId: 'u-m13',
      status: 'pending', amount: 2000, currency: 'XOF', premiumActivated: false,
    });
    provider.checkouts['ck_v13_legacy_ok'] = { status: 'paid', amount: 2000, currency: 'XOF', metadata: { userId: 'u-m13' } };
    const res = await postJson('/api/payment/poll/ck_v13_legacy_ok', { userId: 'u-m13' });
    const body = await jsonOf(res);
    assertEqual(body.callerPremium, true, 'utilisateur legacy crédité (compatibilité préservée)');
    assertEqual(userDoc('u-m13').isSubscribed, true, 'Premium activé en base');
  });

  await test('M14 — LEGACY frauduleux (montant stocké 100) + fournisseur confirme 100 → refusé', async () => {
    // Un enregistrement legacy créé avec un montant client falsifié ne doit JAMAIS
    // servir de référence : le tarif serveur (2000) fait foi.
    db.collection('users').doc('u-m14').set({ isSubscribed: false });
    db.collection('leekpay_payments').doc('ck_v13_legacy_fraud').set({
      checkoutId: 'ck_v13_legacy_fraud', orderId: 'OMNI-LP-LEGACY-2', userId: 'u-m14',
      status: 'pending', amount: 100, currency: 'XOF', premiumActivated: false,
    });
    provider.checkouts['ck_v13_legacy_fraud'] = { status: 'paid', amount: 100, currency: 'XOF', metadata: { userId: 'u-m14' } };
    const res = await postJson('/api/payment/poll/ck_v13_legacy_fraud', { userId: 'u-m14' });
    const body = await jsonOf(res);
    assertEqual(body.callerPremium, false, 'compte NON Premium');
    assertEqual(userDoc('u-m14').isSubscribed, false, 'Premium NON activé (tarif serveur fait foi)');
  });

  await test('M15 — sans enregistrement serveur : montant falsifié refusé, tarif serveur confirmé accepté (contrat v6)', async () => {
    // (a) Confirmation authentifiée mais montant annoncé falsifié → refusé
    db.collection('users').doc('u-m15a').set({ isSubscribed: false });
    provider.checkouts['ck_v13_orph_fraud'] = { status: 'paid', amount: 99999, currency: 'XOF', metadata: { userId: 'u-m15a' } };
    await postJson('/api/payment/webhook/saaspay', {
      event: 'payment.completed',
      data : { checkout_id: 'ck_v13_orph_fraud', status: 'paid', amount: 99999, currency: 'XOF', metadata: { userId: 'u-m15a' } },
    }, SIGNED);
    await sleep(400);
    assertEqual(userDoc('u-m15a').isSubscribed, false, 'montant annoncé ≠ tarif serveur → refusé');
    // (b) Contrat v6 : signature valide + tarif serveur → activation même sans enregistrement local
    db.collection('users').doc('u-m15b').set({ isSubscribed: false });
    provider.checkouts['ck_v13_orph_ok'] = { status: 'paid', amount: 2000, currency: 'XOF', metadata: { userId: 'u-m15b' } };
    await postJson('/api/payment/webhook/saaspay', {
      event: 'payment.completed',
      data : { checkout_id: 'ck_v13_orph_ok', status: 'paid', amount: 2000, currency: 'XOF', metadata: { userId: 'u-m15b' } },
    }, SIGNED);
    await sleep(400);
    assertEqual(userDoc('u-m15b').isSubscribed, true, 'confirmation authentifiée au tarif serveur → activé (contrat v6)');
  });

  await test('M17 — webhook non signé sans identité fournisseur ni commande serveur ne peut attribuer le paiement', async () => {
    await db.collection('users').doc('u-m17').set({ isSubscribed: false });
    provider.checkouts['ck_v13_unattributed'] = { status: 'paid', amount: 2000, currency: 'XOF' };
    await postJson('/api/payment/webhook/saaspay', {
      event: 'payment.completed', data: { checkout_id: 'ck_v13_unattributed', status: 'paid', amount: 2000, currency: 'XOF', metadata: { userId: 'u-m17' } },
    });
    await sleep(400);
    assertEqual(userDoc('u-m17').isSubscribed, false, 'identité du payload non signée refusée');
  });

  await test('M16 — la notification n’écrase jamais l’enregistrement serveur (userId/orderId/montant)', async () => {
    db.collection('users').doc('u-m16-real').set({ isSubscribed: false });
    const create = await postJson('/api/payment/leekpay', { userId: 'u-m16-real' });
    const { checkout_id: checkoutId, orderId } = await jsonOf(create);
    provider.checkouts[checkoutId].status = 'paid';
    // Notification signée mais prétendant un autre utilisateur / montant
    await postJson('/api/payment/webhook/saaspay', {
      event: 'payment.completed',
      data : { checkout_id: checkoutId, status: 'paid', amount: 99999, currency: 'XOF',
               metadata: { userId: 'u-m16-impostor', orderId: 'OMNI-LP-FORGE' } },
    }, SIGNED);
    await sleep(400);
    const rec = payDoc(checkoutId);
    assertEqual(rec.userId, 'u-m16-real', 'userId serveur préservé');
    assertEqual(rec.orderId, orderId, 'orderId serveur préservé');
    assertEqual(rec.amount, 2000, 'montant serveur préservé');
    assertEqual(rec.expectedAmount, 2000, 'snapshot intact');
    assertEqual(rec.premiumActivated, false, 'activation refusée');
    assertEqual(rec.activationError, 'UNTRUSTED_PAYMENT_RECORD', 'refus tracé (orderId forgé ≠ enregistrement)');
    assertEqual(userDoc('u-m16-impostor')?.isSubscribed, undefined, 'imposteur jamais créé/crédité');
    assertEqual(userDoc('u-m16-real').isSubscribed, false, 'pas d’activation');
  });

  await test('M18 — rejeu après rechargement du contrôleur → marqueur Firestore conservé', async () => {
    await db.collection('users').doc('u-m18').set({ isSubscribed: false });
    const create = await postJson('/api/payment/leekpay', { userId: 'u-m18' });
    const { checkout_id: checkoutId } = await jsonOf(create);
    const payload = { event: 'payment.completed', data: { checkout_id: checkoutId, status: 'paid', amount: 2000, currency: 'XOF', metadata: { userId: 'u-m18' } } };
    await postJson('/api/payment/webhook/saaspay', payload, SIGNED);
    await sleep(400);
    assertEqual(db._store.get('payment_intents').get(checkoutId).processed, true, 'marqueur durable présent');
    const mod = require.resolve(path.join(ROOT, process.env.TEST_LEGACY_PAYMENT ? 'controllers/leekpayController' : 'controllers/saaspayController'));
    delete require.cache[mod];
    const fresh = require(mod);
    assertEqual(fresh.processedCheckouts.size, 0, 'mémoire du contrôleur vide');
    await fresh.processWebhookPayload(payload, JSON.stringify(payload), '', 'payment.completed', { signatureValid: true });
    assertEqual([...db._store.get('subscriptions').values()].filter(s => s.userId === 'u-m18').length, 1, 'une seule souscription après redémarrage simulé');
  });

  /* ── Bilan ── */
  console.log(`\n  Résultats : ${passed} PASS / ${failed} FAIL / ${passed + failed} total`);
  if (failed > 0) {
    console.log('  Échecs :');
    for (const f of failures) console.log(`   - ${f.name}: ${f.message}`);
  }
  try { server.close(); } catch (_) {}
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error('Harness error:', err); process.exit(2); });
