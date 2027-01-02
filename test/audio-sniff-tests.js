'use strict';
/**
 * OmniSMS — Tests du sniffing du conteneur audio (Partie B, « mauvais format MIME »).
 *
 * Le payload Flutter envoie parfois data:application/octet-stream → nom de
 * fichier temporaire avec extension invalide (.applicationoctetstream).
 * Avant correction, Groq recevait filename=".applicationoctetstream" avec un
 * MIME générique audio/mpeg → risque de rejet. Après correction, le CONTENU
 * est sniffé (magic bytes) et le fichier est envoyé sous son vrai nom/MIME.
 *
 * L'appel HTTPS vers api.groq.com est intercepté : aucun réseau, aucun quota.
 */
process.env.LOG_LEVEL = 'error';
process.env.GROQ_API_KEY = 'test-key-not-real';
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const ROOT = path.join(__dirname, '..');
const service = require(path.join(ROOT, 'services', 'transcriptionService.js'));

/* ── 1. detectAudioExt : magic bytes ─────────────────────────────────────── */
const EBML = Buffer.from([0x1A, 0x45, 0xDF, 0xA3, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B, 0x0C]);
const samples = [
  ['webm (EBML — Android/web)', EBML, 'webm'],
  ['m4a/mp4 (AAC — record mobile)', Buffer.concat([Buffer.from('....'), Buffer.from('ftypisom'), Buffer.from('........')]), 'm4a'],
  ['ogg (Opus — navigateur)', Buffer.from('OggS' + '............'), 'ogg'],
  ['wav (RIFF)', Buffer.from('RIFF' + '....' + 'WAVE' + '....'), 'wav'],
  ['mp3 (ID3)', Buffer.from('ID3' + '.............'), 'mp3'],
  ['flac', Buffer.from('fLaC' + '............'), 'flac'],
  ['inconnu → null', Buffer.from('XXXXXXXXXXXXXXXX'), null],
];

let failed = 0;
const run = (label, fn) => { try { fn(); console.log('PASS', label); } catch (e) { failed++; console.log('FAIL', label, '—', e.message); } };

run('detectAudioExt identifie les conteneurs (magic bytes)', () => {
  for (const [label, buf, expected] of samples) {
    assert.strictEqual(service.detectAudioExt(buf), expected, label);
  }
});

/* ── 2. transcribe() complet : https intercepté ────────────────────────────── */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-sniff-'));
let captured = null; // { opts, body }
function fakeGroq(respondJson) {
  const orig = https.request;
  https.request = (opts, cb) => {
    const chunks = [];
    const req = {
      write: b => chunks.push(b),
      end: () => {
        captured = { opts, body: Buffer.concat(chunks) };
        const res = {
          on: (ev, fn) => {
            if (ev === 'data') fn(Buffer.from(JSON.stringify(respondJson)));
            if (ev === 'end') fn();
          },
          statusCode: 200,
        };
        cb(res);
      },
      on: (ev, fn) => { if (ev === 'error') { /* pas d'erreur simulée */ } },
      setTimeout: () => {},
      destroy: () => {},
    };
    return req;
  };
  return () => { https.request = orig; };
}

run('transcribe : fichier à extension invalide → envoyé sous son VRAI conteneur', async () => {
  // Fichier .applicationoctetstream dont le contenu est du WebM (EBML)
  const p = path.join(TMP, 'tmp_auto_m1_1.applicationoctetstream');
  fs.writeFileSync(p, Buffer.concat([EBML, Buffer.alloc(2048, 7)]));
  const restore = fakeGroq({ text: 'salut', language: 'fr', duration: 1 });
  const result = await service.transcribe({ audioPath: p, language: 'fr', model: 'whisper-large-v3-turbo' });
  restore();
  assert.equal(result.text, 'salut', 'réponse Groq simulée traitée');
  const header = captured.body.subarray(0, 400).toString('latin1');
  assert.ok(header.includes('filename="audio.webm"'), 'filename sniffé en audio.webm — reçu: ' + header.match(/filename="[^"]+"/)?.[0]);
  assert.ok(header.includes('Content-Type: audio/webm'), 'MIME audio/webm');
  assert.ok(captured.body.includes(EBML), 'le contenu audio est transmis intégral');
  assert.ok(captured.opts.headers.Authorization.startsWith('Bearer '), 'auth Groq présente');
  assert.ok(captured.body.includes('whisper-large-v3-turbo'), 'modèle transmis');
});

run('transcribe : fichier .wav valide → nom et MIME inchangés (non-régression)', async () => {
  const p = path.join(TMP, 'tmp_auto_m2_2.wav');
  // RIFF header authentique
  const buf = Buffer.concat([Buffer.from('RIFF'), Buffer.from([24, 0, 0, 0]), Buffer.from('WAVE'), Buffer.alloc(2048, 3)]);
  fs.writeFileSync(p, buf);
  const restore = fakeGroq({ text: 'ok', language: 'fr', duration: 1 });
  await service.transcribe({ audioPath: p, language: 'fr', model: 'small' });
  restore();
  const header = captured.body.subarray(0, 400).toString('latin1');
  assert.ok(header.includes(`filename="${path.basename(p)}"`), 'filename .wav conservé');
  assert.ok(header.includes('Content-Type: audio/wav'), 'MIME audio/wav');
});

run('transcribe : fichier vide → erreur claire (aucun appel Groq)', async () => {
  const p = path.join(TMP, 'tmp_auto_m3_3.applicationoctetstream');
  fs.writeFileSync(p, Buffer.alloc(0));
  let called = false;
  const orig = https.request;
  https.request = () => { called = true; throw new Error('ne doit pas être appelé'); };
  try {
    await assert.rejects(() => service.transcribe({ audioPath: p, language: 'fr', model: 'small' }), /vide|0 octets|invalide| taille/i);
  } finally { https.request = orig; }
  assert.equal(called, false, 'aucune requête Groq pour un fichier vide');
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
console.log(`\nAudio sniffing : ${3 - failed}/3 PASS`);
process.exit(failed ? 1 : 0);
