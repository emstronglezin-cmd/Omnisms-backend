'use strict';
/**
 * OmniSMS — Tests ciblés du correctif « notifications silencieuses ».
 *
 * Cause prouvée par lecture du payload (services/pushService.js) :
 *   android: { priority: 'high' } sans channel_id ni sound → sur Android 8+,
 *   le son dépend du CANAL de notification ; sans canal cible, FCM livre dans
 *   le canal par défaut « Miscellaneous », souvent silencieux.
 *
 * Correctif : le payload FCM cible le canal créé par l'app
 * (défaut « omnism_s_messages » → « omnisms_messages », surchargeable via
 * FCM_ANDROID_CHANNEL_ID) + son par défaut, et l'APNs reçoit aps.sound.
 *
 * Mocks : Firestore en mémoire + firebase-admin (messaging) capturé —
 * aucun envoi réel, aucun token réel.
 */
process.env.LOG_LEVEL = 'error';
const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');

/* ── Firestore en mémoire (users + device_tokens) ─────────────────────────── */
const store = new Map();
store.set('users/u1', { notificationsEnabled: true });
store.set('device_tokens/tok-a', { uid: 'u1', token: 'fcm-token-A', platform: 'android' });
function dbMock() {
  const snap = (p) => ({
    exists: store.has(p),
    id: p.split('/').at(-1),
    data: () => (store.has(p) ? JSON.parse(JSON.stringify(store.get(p))) : undefined),
  });
  return {
    collection: (c) => ({
      doc: (id) => {
        const p = `${c}/${id}`;
        return {
          get: async () => snap(p),
          update: async (f) => { store.set(p, Object.assign(store.get(p) || {}, f)); },
          set: async (d) => { store.set(p, JSON.parse(JSON.stringify(d))); },
          delete: async () => { store.delete(p); },
        };
      },
      where: (f, op, v) => ({
        limit: (n) => ({
          get: async () => ({
            docs: [...store.entries()]
              .filter(([k, d]) => k.startsWith(`${c}/`) && d[f] === v)
              .map(([k, d]) => ({ id: k.split('/').at(-1), data: () => d })),
          }),
        }),
      }),
    }),
    runTransaction: async (fn) => fn({
      get: async (r) => snap(r.path),
      delete: async (r) => { store.delete(r.path); },
      update: async (r, f) => { const p = r.path; store.set(p, Object.assign(store.get(p) || {}, f)); },
    }),
    batch: () => ({ commit: async () => 0 }),
    _stub: false,
  };
}
require.cache[require.resolve(path.join(ROOT, 'config', 'firebase.js'))] = {
  id: 'fb', filename: 'fb', loaded: true, exports: dbMock(),
};

/* ── firebase-admin : capture des payloads FCM ────────────────────────────── */
let captured = { multicast: [], send: [] };
require.cache[require.resolve(path.join(ROOT, 'firebase-admin', 'index.js'))] = {
  id: 'fa', filename: 'fa', loaded: true,
  exports: {
    _stub: false,
    messaging: () => ({
      sendEachForMulticast: async (msg) => {
        captured.multicast.push(msg);
        return { successCount: msg.tokens.length, failureCount: 0, responses: msg.tokens.map(() => ({ success: true })) };
      },
      send: async (msg) => { captured.send.push(msg); return 'ok'; },
    }),
  },
};

const pushService = require(path.join(ROOT, 'services', 'pushService.js'));

(async () => {
  let failed = 0;
  const run = async (label, fn) => {
    try { await fn(); console.log('PASS', label); }
    catch (err) { failed++; console.log('FAIL', label, '—', err.message); }
  };

  /* 1. Canal Android ciblé + son dans sendEachForMulticast */
  await run('canal Android omnisms_messages + sound default', async () => {
    captured.multicast.length = 0;
    const r = await pushService.sendPushToUser('u1', { title: 'OmniSMS', body: 'Nouveau message', data: { type: 'new_message' } });
    assert.equal(r.sent, 1, '1 envoi simulé');
    const msg = captured.multicast[0];
    assert.ok(msg, 'payload capturé');
    assert.equal(msg.android.priority, 'high');
    assert.equal(msg.android.notification.channel_id, 'omnisms_messages');
    assert.equal(msg.android.notification.sound, 'default');
    assert.ok(msg.android.notification.default_vibrate_timings === true);
    assert.equal(msg.apns.payload.aps.sound, 'default', 'APNs : son configuré');
    assert.equal(msg.apns.headers['apns-priority'], '10');
    assert.ok(msg.notification.title && msg.notification.body, 'notification conservée (affichage système)');
  });

  /* 2. Non-régression : data intacte + token + branche send() alternative */
  await run('data préservée + branche send() identique', async () => {
    assert.equal(captured.multicast[0].tokens[0], 'fcm-token-A', 'tokens passés à FCM');
    assert.equal(captured.multicast[0].data.type, 'new_message', 'payload data préservé');
    captured.send.length = 0;
    const push2 = require(path.join(ROOT, 'services', 'pushService.js'));
    // Forcer la branche send() : envoi avec sendEachForMulticast ABSENT
    const fa = require.cache[require.resolve(path.join(ROOT, 'firebase-admin', 'index.js'))].exports;
    const original = fa.messaging;
    fa.messaging = () => ({ send: async (msg) => { captured.send.push(msg); return 'ok'; } });
    await push2.sendPushToUser('u1', { title: 'T', body: 'B' });
    fa.messaging = original;
    assert.equal(captured.send.length, 1, 'branche send() empruntée');
    assert.equal(captured.send[0].android.notification.channel_id, 'omnisms_messages', 'canal aussi dans send()');
    assert.equal(captured.send[0].apns.payload.aps.sound, 'default', 'son aussi dans send()');
  });

  /* 3. Non-régression : préférence utilisateur toujours respectée */
  await run('notificationsEnabled=false → aucun push', async () => {
    store.set('users/u2', { notificationsEnabled: false });
    store.set('device_tokens/tok-b', { uid: 'u2', token: 'fcm-token-B', platform: 'android' });
    captured.multicast.length = 0;
    const r = await pushService.sendPushToUser('u2', { title: 'X', body: 'Y' });
    assert.equal(r.skipped, 'disabled_by_user');
    assert.equal(captured.multicast.length, 0);
  });

  console.log(`\nPush sound/channel : ${3 - failed}/3 PASS`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
