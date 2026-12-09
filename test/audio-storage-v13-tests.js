'use strict';
/**
 * OmniSMS — Tests V13 : stockage durable des fichiers audio (C-03)
 * ════════════════════════════════════════════════════════════════
 *
 * Vérifie le parcours upload → persistance → récupération → transcription :
 *   A1 petit vocal (≤ 700 Ko)         → base64 en Firestore (persistant)
 *   A2 gros vocal + Storage configuré → objet Firebase Storage + URL permanente
 *   A3 gros vocal SANS Storage        → fiche Firestore conservée (aucune perte
 *                                       silencieuse), URL disque éphémère assumée
 *   A4 échec Firestore sur doc base64 → ré-écriture SANS base64 (fiche sauvée)
 *   A5 transcription après PERTE du disque + Storage → fichier récupéré du bucket
 *   A6 transcription sans aucune source → 404 FILE_NOT_FOUND (comportement sain)
 *   A7 GET /:id — propriétaire 200 / inconnu 403
 *   A8 format WAV accepté (formats historiques préservés)
 *
 * Aucun réseau, aucune credential, aucun service externe réel :
 * Firestore, le bucket Storage et la file de transcription sont des mocks
 * en mémoire. Aucun fichier de production n'est touché (uploads/ de test
 * uniquement, nettoyés en fin de suite).
 *
 * Usage : node test/audio-storage-v13-tests.js
 */

const path = require('path');
const fs   = require('fs');
const http = require('http');

const ROOT = path.join(__dirname, '..');

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try { await fn(); console.log(`  ✅ ${name}`); passed++; }
  catch (err) { console.error(`  ❌ ${name}\n     ↳ ${err.message}`); failed++; failures.push({ name, message: err.message }); }
}
function assert(c, m) { if (!c) throw new Error(m || 'Assertion échouée'); }
function assertEqual(a, e, m) {
  if (a !== e) throw new Error(`${m || 'Valeur inattendue'} — attendu ${JSON.stringify(e)}, reçu ${JSON.stringify(a)}`);
}

/* ── ENV ── */
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
process.env.NODE_ENV = 'test';

/* ── MOCK Firestore (sans _stub) ── */
function createFirestoreMock() {
  const store = new Map();
  const col = (n) => { if (!store.has(n)) store.set(n, new Map()); return store.get(n); };
  const docApi = (name, id) => ({
    async get() { const o = col(name).get(id); return { id, exists: o !== undefined, data: () => (o ? { ...o } : undefined) }; },
    async set(o, p) { const c = col(name).get(id) || {}; col(name).set(id, p && p.merge ? { ...c, ...o } : { ...o }); },
    async update(o) { if (!col(name).has(id)) throw new Error('no entity: ' + id); col(name).set(id, { ...col(name).get(id), ...o }); },
    async delete() { col(name).delete(id); },
  });
  const queryApi = (name, st) => ({
    where(f, _op, v) { st.filters.push({ f, v }); return queryApi(name, st); },
    limit(n) { st.lim = n; return queryApi(name, st); },
    async get() {
      let rows = [...col(name).entries()].map(([id, o]) => ({ id, ...o }));
      for (const f of st.filters) rows = rows.filter(r => r[f.f] === f.v);
      if (st.lim) rows = rows.slice(0, st.lim);
      const docs = rows.map(r => ({ id: r.id, data: () => { const { id, ...rest } = r; return rest; } }));
      return { empty: docs.length === 0, docs, size: docs.length };
    },
  });
  return {
    _store: store,
    _addHook: null,   // test : simuler le rejet Firestore d'un doc trop gros
    collection(name) {
      const api = queryApi(name, { filters: [], lim: null });
      api.add = async (obj) => {
        if (db._addHook) db._addHook(obj);   // peut throw
        const id = 'auto-' + Math.random().toString(36).slice(2, 10);
        col(name).set(id, { ...obj });
        return { id };
      };
      api.doc = (id) => docApi(name, String(id));
      return api;
    },
  };
}

/* ── MOCK Firebase Storage (bucket en mémoire) ── */
const bucketObjects = new Map();   // storagePath → { buf, opts }
const fakeAdmin = {
  _stub: false,
  storage: () => ({
    bucket: (name) => ({
      name,
      file: (p) => ({
        save: async (buf, opts) => { bucketObjects.set(p, { buf: Buffer.from(buf), opts }); },
        download: async ({ destination }) => {
          const e = bucketObjects.get(p);
          if (!e) throw new Error(`Objet introuvable: ${p}`);
          fs.writeFileSync(destination, e.buf);
        },
      }),
    }),
  }),
};

/* ── MOCK file de transcription (capture les jobs, aucun worker) ── */
const capturedJobs = [];
const fakeQueue = { addTranscriptionJob: async (data) => { capturedJobs.push(data); return { jobId: 'job-' + capturedJobs.length, queued: false }; } };

/* ── MOCK auth (uid contrôlé) ── */
global.__AUTH_UID = 'u-audio';
const fakeAuth = (req, _res, next) => { req.user = { uid: global.__AUTH_UID }; next(); };

const db = createFirestoreMock();

/* ── HTTP helpers ── */
let server = null;
let baseUrl = '';
const BOUNDARY = '----v13testboundary';

function multipartBody(filename, mimetype, content) {
  return Buffer.concat([
    Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="audio"; filename="${filename}"\r\nContent-Type: ${mimetype}\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
  ]);
}
function req(method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(baseUrl + p, {
      method,
      headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, ...(body ? { 'content-length': body.length } : {}), ...headers },
    }, (res) => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => { res.bodyText = buf; res.status = res.statusCode; resolve(res); });
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}
const jsonOf = async (res) => JSON.parse(res.bodyText);

function makeOgg(sizeBytes) {
  const b = Buffer.alloc(sizeBytes);
  b.write('OggS', 0, 'ascii');           // magic bytes reconnus → audio/ogg
  return b;
}
function makeWav(sizeBytes) {
  const b = Buffer.alloc(sizeBytes);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(sizeBytes - 8, 4);
  b.write('WAVE', 8, 'ascii');
  return b;
}

const createdDiskFiles = [];   // nettoyage fin de suite

async function main() {
  console.log('\n━━━ V13 — STOCKAGE DURABLE DES FICHIERS AUDIO (C-03) ━━━\n');

  /* Injection des mocks AVANT tout require applicatif */
  require.cache[require.resolve(path.join(ROOT, 'config/firebase'))] = {
    id: 'mock-firebase', filename: 'mock-firebase', loaded: true, exports: db,
  };
  require.cache[require.resolve(path.join(ROOT, 'firebase-admin'))] = {
    id: 'mock-admin', filename: 'mock-admin', loaded: true, exports: fakeAdmin,
  };
  require.cache[require.resolve(path.join(ROOT, 'services/queueService'))] = {
    id: 'mock-queue', filename: 'mock-queue', loaded: true, exports: fakeQueue,
  };
  require.cache[require.resolve(path.join(ROOT, 'middleware/firebaseAuth'))] = {
    id: 'mock-auth', filename: 'mock-auth', loaded: true, exports: fakeAuth,
  };

  const express = require(path.join(ROOT, 'node_modules/express'));
  const app = express();
  app.use(express.json());   // comme server.js (parsing JSON global)
  app.use('/api/audio', require(path.join(ROOT, 'routes/audio.v2')));

  server = http.createServer(app);
  server.unref();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const DIRS = require(path.join(ROOT, 'services/uploadService')).DIRS;

  /* ═══ Persistance à l'upload ═══ */
  await test('A1 — petit vocal (100 Ko) → base64 en Firestore (persistant)', async () => {
    const res = await req('POST', '/api/audio/upload', multipartBody('voice.ogg', 'audio/ogg', makeOgg(100 * 1024)));
    const body = await jsonOf(res);
    assertEqual(res.status, 201, 'statut HTTP');
    createdDiskFiles.push(path.join(DIRS.audio, body.filename));
    const doc = db._store.get('audio_messages').get(body.id);
    assert(doc, 'fiche Firestore présente');
    assert(doc.audioDataUri && doc.audioDataUri.startsWith('data:audio/ogg;base64,'), 'base64 embarqué');
    assertEqual(doc.url, doc.audioDataUri, 'URL = data URI persistante');
    assert(!doc.storagePath, 'pas de stockage objet pour un petit fichier');
  });

  await test('A2 — gros vocal (800 Ko) + Storage configuré → objet bucket + URL permanente', async () => {
    process.env.FIREBASE_STORAGE_BUCKET = 'test-bucket.appspot.com';
    const original = makeOgg(800 * 1024);
    const res = await req('POST', '/api/audio/upload', multipartBody('big.ogg', 'audio/ogg', original));
    const body = await jsonOf(res);
    assertEqual(res.status, 201, 'statut HTTP');
    createdDiskFiles.push(path.join(DIRS.audio, body.filename));
    const doc = db._store.get('audio_messages').get(body.id);
    assert(doc, 'fiche Firestore présente');
    assert(!doc.audioDataUri, 'pas de base64 au-delà du seuil');
    assert(doc.storagePath && doc.storagePath.startsWith('audio/'), 'storagePath enregistré');
    assert(doc.url.includes('firebasestorage.googleapis.com'), 'URL permanente Firebase Storage');
    assert(doc.url.includes('token='), 'URL-capacité avec jeton');
    const stored = bucketObjects.get(doc.storagePath);
    assert(stored, 'objet présent dans le bucket');
    assert(stored.buf.equals(original), 'contenu du bucket identique au fichier envoyé');
    assertEqual(stored.opts.metadata.contentType, 'audio/ogg', 'MIME conservé');
    delete process.env.FIREBASE_STORAGE_BUCKET;
    global.__AUDIO_BIG_ID = body.id;   // réutilisé par A5
  });

  await test('A3 — gros vocal SANS Storage → fiche conservée (aucune perte silencieuse)', async () => {
    delete process.env.FIREBASE_STORAGE_BUCKET;
    const res = await req('POST', '/api/audio/upload', multipartBody('big2.ogg', 'audio/ogg', makeOgg(800 * 1024)));
    const body = await jsonOf(res);
    assertEqual(res.status, 201, 'statut HTTP');
    createdDiskFiles.push(path.join(DIRS.audio, body.filename));
    const doc = db._store.get('audio_messages').get(body.id);
    assert(doc, 'fiche Firestore présente malgré l’absence de stockage durable');
    assert(!doc.audioDataUri, 'pas de base64 (trop gros)');
    assert(!doc.storagePath, 'pas de storagePath sans configuration');
    assert(doc.url.includes('/uploads/'), 'URL disque éphémère (comportement historique préservé)');
  });

  await test('A4 — échec Firestore sur doc base64 → ré-écriture sans base64 (fiche sauvée)', async () => {
    // Simule la limite 1 Mio de Firestore : rejet de tout doc avec base64 > 1 000 caractères
    db._addHook = (obj) => { if (obj.audioDataUri && obj.audioDataUri.length > 1000) throw new Error('document too large (simulé)'); };
    const res = await req('POST', '/api/audio/upload', multipartBody('small.ogg', 'audio/ogg', makeOgg(2 * 1024)));
    const body = await jsonOf(res);
    db._addHook = null;
    assertEqual(res.status, 201, 'statut HTTP (upload non perdu)');
    createdDiskFiles.push(path.join(DIRS.audio, body.filename));
    const doc = db._store.get('audio_messages').get(body.id);
    assert(doc, 'fiche Firestore sauvée au second essai');
    assert(!doc.audioDataUri, 'base64 retirée pour passer sous la limite');
    assert(doc.url.includes('/uploads/'), 'URL disque de repli');
    assertEqual(body.url, doc.url, 'réponse cohérente avec la fiche sauvegardée');
  });

  await test('A9 — échec des deux écritures Firestore → 503, jamais faux succès', async () => {
    db._addHook = () => { throw new Error('Firestore indisponible (simulé)'); };
    try {
      const res = await req('POST', '/api/audio/upload', multipartBody('failure.ogg', 'audio/ogg', makeOgg(2048)));
      assertEqual(res.status, 503, 'statut HTTP');
      assertEqual((await jsonOf(res)).code, 'AUDIO_SAVE_FAILED', 'erreur explicite');
    } finally { db._addHook = null; }
  });

  /* ═══ Récupération pour la transcription ═══ */
  await test('A5 — transcription après PERTE du disque → fichier récupéré depuis le bucket', async () => {
    process.env.FIREBASE_STORAGE_BUCKET = 'test-bucket.appspot.com';
    const id = global.__AUDIO_BIG_ID;
    const doc = db._store.get('audio_messages').get(id);
    const diskPath = path.join(DIRS.audio, doc.filename);
    fs.unlinkSync(diskPath);   // simule le redéploiement Render (disque perdu)
    createdDiskFiles.splice(createdDiskFiles.indexOf(diskPath), 1);
    assert(!fs.existsSync(diskPath), 'fichier disque absent');

    const jobsBefore = capturedJobs.length;
    const res = await req('POST', `/api/audio/transcribe/${id}`, null, { 'content-type': 'application/json' });
    const body = await jsonOf(res);
    assertEqual(res.status, 202, 'statut HTTP (job accepté)');
    assertEqual(capturedJobs.length, jobsBefore + 1, 'job de transcription créé');
    const job = capturedJobs[capturedJobs.length - 1];
    assert(fs.existsSync(job.audioPath), 'fichier temporaire reconstitué depuis le bucket');
    const expected = bucketObjects.get(doc.storagePath).buf;
    assert(fs.readFileSync(job.audioPath).equals(expected), 'contenu identique à l’original');
    assertEqual(job.tempFile, job.audioPath, 'le worker nettoiera le fichier temporaire');
    fs.unlinkSync(job.audioPath);   // nettoyage test
    delete process.env.FIREBASE_STORAGE_BUCKET;
    delete global.__AUDIO_BIG_ID;
  });

  await test('A6 — transcription sans aucune source (ni disque, ni base64, ni Storage) → 404 FILE_NOT_FOUND', async () => {
    // Fiche manuellement injectée pointant vers un fichier inexistant
    db.collection('audio_messages').doc('ghost-1').set({
      filename: 'ghost-inexistant.ogg', uploaderId: 'u-audio', url: '/uploads/audio/ghost-inexistant.ogg',
    });
    const res = await req('POST', '/api/audio/transcribe/ghost-1', null, { 'content-type': 'application/json' });
    const body = await jsonOf(res);
    assertEqual(res.status, 404, 'statut HTTP');
    assertEqual(body.code, 'FILE_NOT_FOUND', 'code erreur explicite (hint de ré-envoi)');
  });

  /* ═══ Accès et formats ═══ */
  await test('A7 — GET /:id : propriétaire 200 / inconnu 403', async () => {
    const docId = [...db._store.get('audio_messages').keys()][0];
    global.__AUTH_UID = 'u-audio';
    const own = await req('GET', `/api/audio/${docId}`, null, { 'content-type': 'application/json' });
    assertEqual(own.status, 200, 'propriétaire accepté');
    global.__AUTH_UID = 'u-intrus';
    const other = await req('GET', `/api/audio/${docId}`, null, { 'content-type': 'application/json' });
    assertEqual(other.status, 403, 'inconnu refusé');
    global.__AUTH_UID = 'u-audio';
  });

  await test('A8 — format WAV accepté (formats historiques préservés)', async () => {
    const res = await req('POST', '/api/audio/upload', multipartBody('note.wav', 'audio/wav', makeWav(50 * 1024)));
    const body = await jsonOf(res);
    assertEqual(res.status, 201, 'statut HTTP');
    createdDiskFiles.push(path.join(DIRS.audio, body.filename));
    assert(body.mimetype === 'audio/wav', 'MIME WAV conservé');
  });

  /* ── Nettoyage des fichiers de test ── */
  for (const f of createdDiskFiles) { try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {} }

  console.log(`\n  Résultats : ${passed} PASS / ${failed} FAIL / ${passed + failed} total`);
  if (failed > 0) { console.log('  Échecs :'); for (const f of failures) console.log(`   - ${f.name}: ${f.message}`); }
  try { server.close(); } catch (_) {}
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error('Harness error:', err); process.exit(2); });
