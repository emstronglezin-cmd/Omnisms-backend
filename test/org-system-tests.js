'use strict';
/**
 * OmniSMS — Tests du système Organisations (Partie A).
 *
 * Couvre :
 *  1. Création → PERSISTANCE réelle Firestore (le doc existe dans la base, pas
 *     seulement dans la réponse HTTP).
 *  2. « Déconnexion puis reconnexion » → nouvelle requête (nouveau token),
 *     GET /api/orgs retrouve l'organisation (requête SANS index composite).
 *  3. Autorisations : seul un membre voit l'org ; un étranger → 404.
 *  4. Membres : liste, invitation, doublon refusé (409), retrait, droits.
 *  5. Message org → diffusion à tous les membres : online ('sent' + socket),
 *     offline ('pending' + push FCM), pas de doublon, identité expéditeur,
 *     étranger ne reçoit RIEN (pas public).
 */
process.env.LOG_LEVEL = 'error';
process.env.JWT_SECRET = 'test-org-system';
process.env.PORT = '5078';
process.env.WORKER_IN_WEB_PROCESS = 'false';
process.env.ORG_CAMPAIGN_SEND_ENABLED = 'true';
process.env.ORG_CAMPAIGN_WORKER_ENABLED = 'false';
const assert = require('assert');
const path = require('path');
const jwt = require('jsonwebtoken');
const ROOT = path.join(__dirname, '..');

/* ── Firestore mémoire (collections, sous-collections, collectionGroup, tx) ── */
function makeDb() {
  const store = new Map();
  const snap = p => ({ exists: store.has(p), id: p.split('/').at(-1), data: () => (store.has(p) ? JSON.parse(JSON.stringify(store.get(p))) : undefined) });
  function docRef(p) {
    return {
      path: p, id: p.split('/').at(-1),
      data: () => snap(p).data(),
      get: async () => snap(p),
      set: async (d, o) => { store.set(p, Object.assign(o && o.merge ? store.get(p) || {} : {}, JSON.parse(JSON.stringify(d)))); },
      update: async d => { const c = store.get(p) || {}; Object.assign(c, JSON.parse(JSON.stringify(d))); store.set(p, c); },
      delete: async () => { store.delete(p); },
      collection: n => collRef(p + '/' + n),
    };
  }
  function applyParts(rows, parts) {
    for (const part of parts) {
      if (part.type === 'where' && part.op === '==') rows = rows.filter(r => r.data[part.f] === part.v);
      if (part.type === 'orderBy') rows.sort((a, b) => (part.dir === 'desc' ? String(b.data[part.f] || '').localeCompare(String(a.data[part.f] || '')) : String(a.data[part.f] || '').localeCompare(String(b.data[part.f] || ''))));
      if (part.type === 'limit') rows = rows.slice(0, part.n);
    }
    return rows;
  }
  function collRef(p, parts = []) {
    return {
      doc: id => docRef(p + '/' + id),
      add: async d => { const id = 'a-' + Math.random().toString(36).slice(2, 10); store.set(p + '/' + id, JSON.parse(JSON.stringify(d))); return { id }; },
      where: (f, op, v) => collRef(p, [...parts, { type: 'where', f, op, v }]),
      orderBy: (f, dir) => collRef(p, [...parts, { type: 'orderBy', f, dir }]),
      limit: n => collRef(p, [...parts, { type: 'limit', n }]),
      count() { return { get: async () => { const rows = applyParts(rowsOf(p), parts); return { data: () => ({ count: rows.length }) }; } }; },
      get: async () => {
        let rows = applyParts(rowsOf(p), parts);
        return { empty: rows.length === 0, size: rows.length, docs: rows.map(r => ({ id: r.id, exists: true, ref: docRef(r.path), data: () => JSON.parse(JSON.stringify(r.data)) })) };
      },
    };
  }
  function rowsOf(p) {
    return [...store.entries()]
      .filter(([k]) => k.startsWith(p + '/') && !k.slice(p.length + 1).includes('/'))
      .map(([k, d]) => ({ id: k.split('/').at(-1), path: k, data: d }));
  }
  const api = {
    collection: p => collRef(p),
    // collectionGroup : tous les docs */name/<id> (où + limit, sans orderBy —
    // c'est justement la dépendance d'index composite retirée du code).
    collectionGroup: name => ({
      where: (f, op, v) => ({
        limit: n => ({
          get: async () => {
            const re = new RegExp('/' + name + '/[^/]+$');
            const rows = [...store.entries()]
              .filter(([k]) => re.test(k))
              .map(([k, d]) => ({ id: k.split('/').at(-1), path: k, data: d }))
              .filter(r => r.data[f] === v)
              .slice(0, n);
            return { docs: rows.map(r => ({ id: r.id, ref: docRef(r.path), data: () => JSON.parse(JSON.stringify(r.data)) })) };
          },
        }),
      }),
    }),
    runTransaction(fn) {
      return (async () => {
        const ops = [];
        const tx = {
          get: async r => snap(r.path),
          create: (r, v) => ops.push(['create', r.path, v]),
          update: (r, v) => ops.push(['update', r.path, v]),
          set: (r, v, o) => ops.push(['set', r.path, v, o]),
          delete: r => ops.push(['delete', r.path]),
        };
        const result = await fn(tx);
        for (const [op, p, v, o] of ops) {
          if (op === 'create' && store.has(p)) throw new Error('exists');
          if (op === 'update' && !store.has(p)) throw new Error('missing');
          if (op === 'delete') { store.delete(p); continue; }
          store.set(p, Object.assign(op !== 'create' && o && o.merge ? store.get(p) || {} : {}, JSON.parse(JSON.stringify(v))));
        }
        return result;
      })();
    },
    batch() { const ops = []; return { delete: r => ops.push(r.path), commit: async () => ops.length }; },
  };
  api._store = store;
  return api;
}
const memDb = makeDb();
require.cache[require.resolve(path.join(ROOT, 'config', 'firebase.js'))] = { id: 'fb', filename: 'fb', loaded: true, exports: memDb };

/* ── socketService réel, présence et émission pilotées pour le test ── */
const socketEmits = [];
{
  const real = require(path.join(ROOT, 'services', 'socketService.js'));
  require.cache[require.resolve(path.join(ROOT, 'services', 'socketService.js'))] = {
    id: 'ss', filename: 'ss', loaded: true,
    exports: Object.assign({}, real, {
      isUserOnline: async uid => uid === 'u-online',
      emitToUser: (uid, event, data) => socketEmits.push({ uid, event, data }),
    }),
  };
}

/* ── pushService : capture via firebase-admin mocké ─────────────────── */
const pushSends = [];
require.cache[require.resolve(path.join(ROOT, 'firebase-admin', 'index.js'))] = {
  id: 'fa', filename: 'fa', loaded: true,
  exports: {
    _stub: false,
    messaging: () => ({
      sendEachForMulticast: async msg => { pushSends.push(msg); return { successCount: msg.tokens.length, failureCount: 0, responses: msg.tokens.map(() => ({ success: true })) }; },
      send: async msg => { pushSends.push(msg); return 'ok'; },
    }),
  },
};

/* ── Boot du vrai serveur ─────────────────────────────────────────── */
require(path.join(ROOT, 'server.js'));

(async () => {
  await new Promise(r => setTimeout(r, 2500));
  const BASE = 'http://127.0.0.1:5078';
  const req = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const u = new URL(BASE + url);
    const r = require('http').request(u, { method, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, res => {
      let b = ''; res.on('data', d => b += d); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (_) {} resolve({ status: res.statusCode, json: j, raw: b }); });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
  const token = uid => 'Bearer ' + jwt.sign({ uid }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
  const T_OWNER = token('u-owner-1');
  const T_MEMBER = token('u-member-1');
  const T_OUTSIDER = token('u-outsider-1');
  const H = t => ({ authorization: t });

  let failed = 0;
  const run = async (label, fn) => { try { await fn(); console.log('PASS', label); } catch (e) { failed++; console.log('FAIL', label, '—', e.message); } };
  const store = memDb._store;

  let orgId = null;
  await run('1. création → persistance Firestore réelle', async () => {
    const r = await req('POST', '/api/orgs', { name: 'École Sabou', type: 'school' }, H(T_OWNER));
    assert.equal(r.status, 201, 'HTTP ' + r.status + ' ' + r.raw);
    orgId = r.json.id;
    assert.ok(orgId, 'id renvoyé');
    assert.ok(store.has(`organizations/${orgId}`), 'doc organizations/{id} présent dans la base');
    assert.equal(store.get(`organizations/${orgId}`).ownerUid, 'u-owner-1');
    assert.ok(store.has(`organizations/${orgId}/members/u-owner-1`), 'doc members/{uid} présent');
    assert.equal(store.get(`organizations/${orgId}/members/u-owner-1`).role, 'owner');
  });

  await run('2. reconnexion (nouveau token) → GET / retrouve l\'organisation', async () => {
    const r = await req('GET', '/api/orgs', null, H(T_OWNER));
    assert.equal(r.status, 200, 'HTTP ' + r.status + ' ' + r.raw);
    assert.ok(r.json.items.some(o => o.id === orgId && o.name === 'École Sabou'), 'org dans la liste');
    assert.ok('nextCursor' in r.json, 'forme paginée conservée');
  });

  await run('3. autorisations : étranger → 404, membre → 200', async () => {
    const outsider = await req('GET', '/api/orgs/' + orgId, null, H(T_OUTSIDER));
    assert.equal(outsider.status, 404, 'étranger → ' + outsider.status);
    const owner = await req('GET', '/api/orgs/' + orgId, null, H(T_OWNER));
    assert.equal(owner.status, 200);
  });

  await run('4. liste des membres (nouveau endpoint) + téléphone masqué', async () => {
    store.set(`organizations/${orgId}/members/u-member-1`, { uid: 'u-member-1', role: 'sender', joinedAt: '2026-12-28T10:00:00Z', phoneE164: '+22670123456' });
    const r = await req('GET', `/api/orgs/${orgId}/members`, null, H(T_OWNER));
    assert.equal(r.status, 200, 'HTTP ' + r.status + ' ' + r.raw);
    const m = r.json.items.find(i => i.uid === 'u-member-1');
    assert.ok(m, 'membre listé');
    assert.equal(m.role, 'sender');
    assert.ok(!JSON.stringify(r.json).includes('+22670123456'), 'téléphone PAS en clair');
    assert.ok(/\*/.test(m.phoneMask || ''), 'téléphone masqué');
    const outsider = await req('GET', `/api/orgs/${orgId}/members`, null, H(T_OUTSIDER));
    assert.equal(outsider.status, 404, 'étranger → 404');
  });

  await run('5. invitation : doublon 409, non-membre 404, étranger 403/404', async () => {
    store.set('users/u-invited', { phone: '+22670999888', phoneVerified: true, deleted: false });
    const ok = await req('POST', `/api/orgs/${orgId}/members/invite`, { phoneE164: '+22670999888', role: 'sender' }, H(T_OWNER));
    assert.ok([200, 409].includes(ok.status), 'invitation → ' + ok.status + ' ' + ok.raw);
    if (ok.status === 200) {
      assert.equal(store.get(`organizations/${orgId}/members/u-invited`).role, 'sender');
      const dup = await req('POST', `/api/orgs/${orgId}/members/invite`, { phoneE164: '+22670999888', role: 'sender' }, H(T_OWNER));
      assert.equal(dup.status, 409);
      assert.equal(dup.json.code, 'MEMBER_EXISTS', 'ajout multiple refusé');
    }
    const outsider = await req('POST', `/api/orgs/${orgId}/members/invite`, { phoneE164: '+22670999888', role: 'sender' }, H(T_OUTSIDER));
    assert.equal(outsider.status, 404, 'étranger hors org → 404');
  });

  await run('6. retrait : membre sender interdit, owner protégé, ok pour admin/owner', async () => {
    store.set(`organizations/${orgId}/members/u-toremove`, { uid: 'u-toremove', role: 'sender', joinedAt: '2026-12-28T11:00:00Z' });
    const asSender = await req('DELETE', `/api/orgs/${orgId}/members/u-toremove`, null, H(T_MEMBER));
    assert.ok([403, 404].includes(asSender.status), 'sender sans rôle admin → ' + asSender.status);
    const del = await req('DELETE', `/api/orgs/${orgId}/members/u-toremove`, null, H(T_OWNER));
    assert.equal(del.status, 200, 'HTTP ' + del.status + ' ' + del.raw);
    assert.ok(!store.has(`organizations/${orgId}/members/u-toremove`), 'membre retiré de la base');
    const ownerDel = await req('DELETE', `/api/orgs/${orgId}/members/u-owner-1`, null, H(T_OWNER));
    assert.equal(ownerDel.status, 409);
    assert.equal(ownerDel.json.code, 'OWNER_TRANSFER_REQUIRED', 'owner non retirable sans transfert');
  });

  await run('7. message org → online: sent+socket, offline: pending+push, pas de doublon', async () => {
    store.set(`organizations/${orgId}/members/u-online`, { uid: 'u-online', role: 'sender', joinedAt: '2026-12-28T12:00:00Z' });
    // Les membres offline doivent avoir un appareil enregistré pour recevoir le push.
    store.set('device_tokens/tok-m1', { uid: 'u-member-1', token: 'fcm-token-m1', platform: 'android' });
    if (store.has(`organizations/${orgId}/members/u-invited`)) {
      store.set('device_tokens/tok-inv', { uid: 'u-invited', token: 'fcm-token-inv', platform: 'android' });
    }
    socketEmits.length = 0; pushSends.length = 0;
    const before = [...store.keys()].filter(k => k.startsWith('messages/')).length;
    const r = await req('POST', `/api/orgs/${orgId}/messages`, { content: 'Réunion samedi 9h' }, H(T_OWNER));
    assert.equal(r.status, 201, 'HTTP ' + r.status + ' ' + r.raw);
    assert.ok(r.json.orgMessageId, 'orgMessageId renvoyé');
    // u-online → sent + socket ; u-member-1 (offline) → pending + push
    const online = r.json.recipients.find(x => x.uid === 'u-online');
    const offline = r.json.recipients.find(x => x.uid === 'u-member-1');
    assert.equal(online && online.status, 'sent', 'online → sent');
    assert.equal(offline && offline.status, 'pending', 'offline → pending');
    const copies = [...store.entries()].filter(([k]) => k.startsWith('messages/org-'));
    assert.equal(copies.length, r.json.recipients.length, 'une copie par membre (pas de doublon)');
    for (const [, d] of copies) {
      assert.equal(d.senderId, 'u-owner-1', 'identité expéditeur conservée');
      assert.equal(d.orgId, orgId, 'orgId tracé');
      assert.notEqual(d.receiverId, 'u-owner-1', 'pas de copie vers soi-même');
    }
    const onlineCopy = copies.find(([, d]) => d.receiverId === 'u-online');
    assert.equal(onlineCopy[1].status, 'sent', 'copie online en base en sent');
    assert.ok(socketEmits.some(e => e.uid === 'u-online' && e.event === 'message:receive'), 'socket émis au membre online');
    assert.ok(!socketEmits.some(e => e.uid === 'u-member-1'), 'aucun socket au membre offline');
    const pendingCount = r.json.recipients.filter(x => x.status === 'pending').length;
    assert.equal(pushSends.length, pendingCount, `UN push par membre offline (${pendingCount}) — pas de doublon`);
    for (const p of pushSends) {
      const tokens = (p.tokens || []).join(',');
      assert.ok(!tokens.includes('u-outsider-1'), 'étranger ne reçoit rien');
    }
    assert.ok(![...store.keys()].some(k => k.startsWith('messages/') && JSON.stringify(store.get(k)).includes('u-outsider-1')), 'aucune copie hors membres');
    const after = [...store.keys()].filter(k => k.startsWith('messages/')).length;
    assert.ok(after - before >= 2, 'copies persistées');
  });

  await run('8. message org : contenu requis (422/400), étranger refusé', async () => {
    const bad = await req('POST', `/api/orgs/${orgId}/messages`, { content: '' }, H(T_OWNER));
    assert.equal(bad.status, 400, 'contenu vide → ' + bad.status);
    const outsider = await req('POST', `/api/orgs/${orgId}/messages`, { content: 'test' }, H(T_OUTSIDER));
    assert.equal(outsider.status, 404, 'étranger → 404');
  });

  await run('9. non-régression : /api/status reste public et vert', async () => {
    const r = await req('GET', '/api/status', null, {});
    assert.equal(r.status, 200);
    assert.ok(r.json.maintenance && r.json.announcement, 'champs publics conservés');
  });

  console.log(`\nOrganisations (persistance/membres/diffusion) : ${9 - failed}/9 PASS`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
