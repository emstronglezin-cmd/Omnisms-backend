'use strict';
/**
 * OmniSMS — Tests ciblés du correctif transcription « fichier disparu ».
 *
 * Cause prod prouvée par les logs (2026-12-28 14:01:39) :
 *   [Transcription] FAILED — audio file not found (tmp_auto_…)
 * Le job de transcription survit dans Redis (BullMQ) mais le fichier temporaire
 * écrit sur le disque éphémère de Render disparaît lors d'un redéploiement /
 * redémarrage entre l'envoi du vocal et le traitement du job.
 *
 * Correctif : le worker réécrit le fichier depuis l'audioUrl base64 du document
 * Firestore au lieu d'échouer, et ignore idempotemment un job déjà traité.
 *
 * Mocks : Firestore en mémoire + transcribe/queueService/messageRouter/smsFallback
 * injectés via require.cache (aucun Redis, aucun appel Groq).
 */
process.env.LOG_LEVEL = 'error';
process.env.TRANSCRIPTION_SWEEP = 'false';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');

/* ── Firestore en mémoire ─────────────────────────────────────────────────── */
const store = new Map(); // 'messages/<id>' → doc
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
          update: async (fields) => {
            const cur = store.get(p) || {};
            store.set(p, Object.assign(cur, JSON.parse(JSON.stringify(fields))));
          },
          set: async (d) => { store.set(p, JSON.parse(JSON.stringify(d))); },
        };
      },
      where: () => ({ limit: () => ({ get: async () => ({ docs: [] }) }) }),
      add: async (d) => { const id = 'auto-' + Math.random().toString(36).slice(2, 8); store.set(`${c}/${id}`, d); return { id }; },
    }),
    runTransaction: async (fn) => fn({ get: async () => ({ exists: false, data: () => ({}) }), set: async () => {}, update: async () => {}, delete: async () => {} }),
    batch: () => ({ commit: async () => 0 }),
    _stub: false,
    _store: store,
  };
}
require.cache[require.resolve(path.join(ROOT, 'config', 'firebase.js'))] = {
  id: 'fb', filename: 'fb', loaded: true, exports: dbMock(),
};

/* ── Transcription : faux moteur Groq (n'appelle jamais l'API) ───────────── */
let transcribeCalls = [];
require.cache[require.resolve(path.join(ROOT, 'services', 'transcriptionService.js'))] = {
  id: 'ts', filename: 'ts', loaded: true,
  exports: {
    transcribe: async ({ audioPath }) => {
      const content = fs.readFileSync(audioPath, 'utf8');
      transcribeCalls.push({ audioPath, size: content.length });
      if (content.includes('MAKE-GROQ-FAIL')) throw new Error('Groq 503 — service indisponible (mock)');
      return { text: 'Bonjour, ceci est un test vocal.', language: 'fr', duration: 1.5, method: 'groq-mock', segments: [] };
    },
  },
};

/* ── File : capture du processor (aucun Redis) ────────────────────────────── */
let capturedProcessor = null;
require.cache[require.resolve(path.join(ROOT, 'services', 'queueService.js'))] = {
  id: 'qs', filename: 'qs', loaded: true,
  exports: { createWorker: (name, processor) => { capturedProcessor = processor; return { name }; } },
};

/* ── Audio→SMS : secours muets ─────────────────────────────────────────────── */
const audioSmsResumeCalls = [];   // SMS de secours V3.2 (destinataire OmniSMS offline armé)
const audioSmsContinueCalls = []; // reprise externe (messageRouter)
const audioSmsFailCalls = [];     // échecs enregistrés (jamais de SMS vide)
require.cache[require.resolve(path.join(ROOT, 'services', 'messageRouter.js'))] = {
  id: 'mr', filename: 'mr', loaded: true,
  exports: {
    continueAudioSmsAfterTranscription: async (a) => { audioSmsContinueCalls.push(a); return { action: 'skipped' }; },
    markAudioSmsTranscriptionFailed: async (a) => { audioSmsFailCalls.push(a); return { action: 'recorded' }; },
  },
};
require.cache[require.resolve(path.join(ROOT, 'services', 'smsFallback.js'))] = {
  id: 'sf', filename: 'sf', loaded: true,
  exports: {
    resumeAfterTranscription: async (a) => { audioSmsResumeCalls.push(a); return { action: 'skipped' }; },
    armAudioFallback: async () => ({ status: 'skipped' }),
  },
};

/* ── Chargement du worker (après les mocks) ───────────────────────────────── */
const worker = require(path.join(ROOT, 'workers', 'transcriptionWorker.js'));
worker.setSocketIO(null);
worker.startWorker();
assert.ok(capturedProcessor, 'processor de transcription capturé');

/* ── Utilitaires ──────────────────────────────────────────────────────────── */
const TMPDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-transc-'));
function makeJob(messageId, { withFile = false, b64, fileContent = 'WAV-DATA-EXISTANT' } = {}) {
  const audioPath = path.join(TMPDIR, `tmp_auto_${messageId}_123.wav`);
  if (withFile) fs.writeFileSync(audioPath, Buffer.from(fileContent, 'utf8'));
  if (b64) store.set(`messages/${messageId}`, { type: 'audio', audioUrl: `data:audio/wav;base64,${b64}` });
  return {
    id: `job-${messageId}`,
    data: { audioPath, tempFile: audioPath, messageId, userId: 'user-1', language: 'fr', collection: 'messages' },
  };
}

(async () => {
  let failed = 0;
  const run = async (label, fn) => {
    try { await fn(); console.log('PASS', label); }
    catch (err) { failed++; console.log('FAIL', label, '—', err.message); }
  };

  /* 1. Fichier disparu + audioUrl base64 → récupération, transcription OK */
  await run('récupération base64 → transcription done', async () => {
    const b64 = Buffer.from('AUDIO-RECONSTRUIT-DEPUIS-FIRESTORE', 'utf8').toString('base64');
    const job = makeJob('m-recup', { b64 });
    const out = await capturedProcessor(job);
    assert.ok(!out || !out.skipped, 'le job doit être traité, pas ignoré');
    const doc = store.get('messages/m-recup');
    assert.equal(doc.transcriptionStatus, 'done');
    assert.equal(doc.transcription, 'Bonjour, ceci est un test vocal.');
    assert.equal(transcribeCalls.length, 1, 'le moteur de transcription est appelé');
    assert.ok(transcribeCalls[0].size > 0, 'le fichier récupéré est non vide');
    assert.ok(!fs.existsSync(job.data.tempFile), 'le fichier temporaire est nettoyé après succès');
  });

  /* 2. Fichier disparu + aucun audioUrl base64 → échec propre (chemin historique) */
  await run('fichier disparu sans audioUrl → erreur propre', async () => {
    const job = makeJob('m-perdu', {});
    store.set('messages/m-perdu', { type: 'audio', audioUrl: null });
    await assert.rejects(() => capturedProcessor(job), /Fichier audio introuvable/);
    const doc = store.get('messages/m-perdu');
    assert.equal(doc.transcriptionStatus, 'error');
    assert.ok(/Fichier audio introuvable/.test(doc.transcriptionError || ''));
  });

  /* 3. Idempotence : job déjà transcrit (re-run BullMQ) → ignoré sans relancer */
  await run('re-run après succès → ignoré (idempotent)', async () => {
    const b64 = Buffer.from('AUDIO-IDEMPOTENT', 'utf8').toString('base64');
    const callsBefore = transcribeCalls.length;
    store.set('messages/m-idem', { type: 'audio', audioUrl: `data:audio/wav;base64,${b64}`, transcriptionStatus: 'done', transcription: 'déjà fait' });
    const job = makeJob('m-idem', {}); // PAS de fichier sur le disque
    const out = await capturedProcessor(job);
    assert.equal(out && out.skipped, 'already_done');
    assert.equal(transcribeCalls.length, callsBefore, 'aucun nouvel appel Groq');
    assert.equal(store.get('messages/m-idem').transcriptionStatus, 'done', 'statut inchangé');
  });

  /* 4. Non-régression : fichier présent sur le disque → chemin normal inchangé */
  await run('fichier présent → chemin historique inchangé', async () => {
    const before = transcribeCalls.length;
    const job = makeJob('m-normal', { withFile: true });
    const out = await capturedProcessor(job);
    assert.ok(!out || !out.skipped);
    const doc = store.get('messages/m-normal');
    assert.equal(doc.transcriptionStatus, 'done');
    assert.equal(transcribeCalls.length, before + 1, 'appel du moteur avec le fichier original');
  });

  /* 5. Chaîne audio→SMS : transcription réussie → TEXTE transmis au secours SMS */
  await run('transcription réussie → texte transmis au système SMS', async () => {
    const b64 = Buffer.from('AUDIO-VERS-SMS', 'utf8').toString('base64');
    const before = audioSmsResumeCalls.length;
    await capturedProcessor(makeJob('m-smsok', { b64 }));
    const doc = store.get('messages/m-smsok');
    assert.equal(doc.transcriptionStatus, 'done');
    assert.equal(audioSmsResumeCalls.length, before + 1, 'secours SMS appelé après transcription');
    assert.equal(audioSmsResumeCalls[before].messageId, 'm-smsok');
    assert.equal(audioSmsResumeCalls[before].transcription, 'Bonjour, ceci est un test vocal.', 'le TEXTE est transmis (pas l\'audio)');
  });

  /* 6. Échec fournisseur → SMS de secours enregistré comme échec, AUCUN SMS */
  await run('échec Groq → échec SMS propre, aucun SMS vide', async () => {
    const beforeFail = audioSmsFailCalls.length;
    const beforeResume = audioSmsResumeCalls.length;
    await assert.rejects(
      () => capturedProcessor(makeJob('m-groqfail', { withFile: true, fileContent: 'MAKE-GROQ-FAIL' })),
      /Groq 503/,
      'le processor rejette (BullMQ gérera le retry)'
    );
    const doc = store.get('messages/m-groqfail');
    assert.equal(doc.transcriptionStatus, 'error', 'statut erreur explicite');
    assert.equal(audioSmsFailCalls.length, beforeFail + 1, 'échec enregistré côté SMS');
    assert.equal(audioSmsResumeCalls.length, beforeResume, 'AUCUNE reprise SMS (pas de texte vide)');
  });

  /* Nettoyage */
  try { fs.rmSync(TMPDIR, { recursive: true, force: true }); } catch (_) {}

  console.log(`\nTranscription fallback : ${6 - failed}/6 PASS`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
