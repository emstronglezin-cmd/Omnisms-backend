'use strict';
/**
 * OmniSMS — Worker Transcription (BullMQ)
 *
 * Traite les jobs de transcription de manière asynchrone.
 * Flux :
 *  1. Reçoit { audioPath, messageId, userId, language, model }
 *  2. Appelle Groq Whisper API (principal) ou fallback
 *  3. Met à jour le document Firestore messages/{messageId}
 *  4. Émet un événement Socket.IO pour notifier le frontend
 *
 * Ce worker est démarré depuis server.js au boot.
 *
 * FIX v4.1 : La connexion Worker utilise maintenant une connexion Redis
 * dédiée SANS commandTimeout pour éviter les "Command timed out" pendant
 * les longs appels Groq (10-120s). lockDuration: 120s.
 */

const path  = require('path');
const fs    = require('fs');
const { logger } = require('../middleware/logger');
const { transcribe } = require('../services/transcriptionService');
const { createWorker } = require('../services/queueService');

/* ── Référence Socket.IO (injectée depuis server.js) ──────── */
let _io = null;
function setSocketIO(io) { _io = io; }

/* ── Référence Firestore (lazy pour éviter crash boot) ──────── */
function getDb() {
  try { return require('../config/firebase'); } catch (_) { return null; }
}

/* ── Nettoyage fichier temporaire ─────────────────────────── */
function cleanupTempFile(tempFile) {
  if (!tempFile) return;
  try {
    if (fs.existsSync(tempFile)) {
      fs.unlinkSync(tempFile);
      logger.info('[TranscriptionWorker] Temp file deleted', { tempFile });
    }
  } catch (err) {
    logger.warn('[TranscriptionWorker] Temp file delete failed', { tempFile, error: err.message });
  }
}

/* ── SESSION 13 — Reprise Audio → SMS (messageRouter) ─────── */
// Chargement paresseux : aucun risque au boot, aucune dépendance circulaire.
function getAudioSmsRouter() {
  try { return require('../services/messageRouter'); } catch (_) { return null; }
}

/** true si c'est la dernière tentative BullMQ (ou le mode inline, sans retry). */
function isFinalAttempt(job) {
  const maxAttempts = (job && job.opts && job.opts.attempts) || 1;
  return ((job && job.attemptsMade) || 0) + 1 >= maxAttempts;
}

/**
 * Après sauvegarde de la transcription : reprendre l'envoi SMS du TEXTE si le
 * message vocal était routé vers un destinataire SMS. Ne lève jamais d'exception.
 */
async function resumeAudioSms(job, messageId, text, collection) {
  const router = getAudioSmsRouter();
  // 1) Chemin EXTERNE existant (channel 'sms', receiverId = téléphone).
  if (router && typeof router.continueAudioSmsAfterTranscription === 'function') {
    try {
      const handled = await router.continueAudioSmsAfterTranscription({
        messageId, transcription: text, collection, jobId: job && job.id,
      });
      // Traité par le chemin externe → terminé. 'skipped' → tenter le secours
      // hors ligne V3.2 (destinataire OmniSMS armé via smsAfterTranscription).
      if (handled && handled.action && handled.action !== 'skipped') return handled;
    } catch (err) {
      logger.warn('[AUDIO_SMS] Reprise Audio → SMS : erreur inattendue', { messageId, error: err.message });
    }
  }
  // 2) V3.2 : destinataire OmniSMS HORS LIGNE (armé par smsFallback) → SMS texte.
  try {
    const fb = require('../services/smsFallback');
    if (fb && typeof fb.resumeAfterTranscription === 'function') {
      return await fb.resumeAfterTranscription({ messageId, transcription: text });
    }
  } catch (err) {
    logger.warn('[AUDIO_SMS] Reprise secours hors ligne : erreur inattendue', { messageId, error: err.message });
  }
  return null;
}

/** Échec de transcription : statut d'erreur propre côté SMS (aucun SMS envoyé). */
async function recordAudioSmsFailure(job, messageId, collection, error) {
  const router = getAudioSmsRouter();
  if (!router || typeof router.markAudioSmsTranscriptionFailed !== 'function') return null;
  try {
    return await router.markAudioSmsTranscriptionFailed({
      messageId, collection, error, finalAttempt: isFinalAttempt(job), jobId: job && job.id,
    });
  } catch (_) {
    return null;
  }
}

/* ── Processor du job ─────────────────────────────────────── */
async function transcriptionProcessor(job) {
  const {
    audioPath,
    tempFile,                          // fichier temporaire créé depuis base64 — à supprimer après
    messageId,
    userId,
    language   = 'fr',
    model      = process.env.WHISPER_MODEL || 'small',
    collection = 'audio_messages',   // collection Firestore à mettre à jour
  } = job.data;

  const jobStart = Date.now();

  logger.info('[Transcription] Job received', {
    jobId: job.id, messageId, userId, audioPath, language, model, collection,
  });

  // ── Étape 1 : Mettre à jour le statut "en cours" ──────────
  await updateMessageStatus(messageId, { transcriptionStatus: 'processing' }, collection);
  emitTranscriptionEvent(userId, messageId, { status: 'processing', messageId });

  // ── Étape 2 : Localiser le fichier audio ──────────────────
  let audioFilePath = audioPath;
  if (!path.isAbsolute(audioFilePath)) {
    audioFilePath = path.join(__dirname, '..', audioFilePath);
  }

  if (!fs.existsSync(audioFilePath)) {
    // RÉCUPÉRATION (correctif ciblé) : le disque Render est éphémère — si un
    // redéploiement/redémarrage survient entre l'envoi du vocal (fichier tmp
    // écrit à la volée) et le traitement du job (qui survit dans Redis), le
    // fichier disparaît. Le document du message conserve l'audio en base64
    // (audioUrl « data:…;base64, ») → on réécrit le fichier au lieu d'échouer.
    let recovered = false;
    try {
      const db = getDb();
      if (db && !db._stub) {
        const snap = await db.collection(collection).doc(String(messageId)).get();
        const prev = (snap && snap.exists) ? (snap.data() || {}) : null;
        // NB : l'étape 1 a déjà passé transcriptionStatus à « processing » —
        // le test d'idempotence porte donc sur le TEXTE déjà transcrit.
        if (prev && typeof prev.transcription === 'string' && prev.transcription) {
          // Job déjà traité avec succès (re-run BullMQ après nettoyage du tmp) — rien à faire.
          // On remet le statut à « done » : l'étape 1 l'avait passé à « processing ».
          logger.info('[Transcription] Déjà transcrit — re-run ignoré (idempotent)', { jobId: job.id, messageId });
          await updateMessageStatus(messageId, { transcriptionStatus: 'done' }, collection);
          cleanupTempFile(tempFile);
          return { skipped: 'already_done' };
        }
        const url = prev ? prev.audioUrl : null;
        if (typeof url === 'string' && url.startsWith('data:')) {
          const m = url.match(/^data:[^;,]+;base64,([\s\S]+)$/);
          if (m && m[1]) {
            const buf = Buffer.from(m[1], 'base64');
            fs.mkdirSync(path.dirname(audioFilePath), { recursive: true });
            fs.writeFileSync(audioFilePath, buf);
            recovered = fs.existsSync(audioFilePath) && fs.statSync(audioFilePath).size > 0;
            if (recovered) {
              logger.info('[Transcription] Récupéré — audio réécrit depuis Firestore (base64)', {
                jobId: job.id, messageId, bytes: buf.length,
              });
            }
          }
        }
      }
    } catch (recErr) {
      logger.warn('[Transcription] Récupération base64 impossible (non bloquant)', {
        jobId: job.id, messageId, error: recErr.message,
      });
    }
    if (!recovered) {
      const error = `Fichier audio introuvable: ${audioFilePath}`;
      logger.error('[Transcription] FAILED — audio file not found', {
        jobId: job.id, messageId, audioFilePath,
        hint: 'Vérifier que uploads/audio/ existe et que le fichier est bien sauvegardé lors de l\'upload',
      });
      await updateMessageStatus(messageId, {
        transcriptionStatus : 'error',
        transcriptionError  : error,
      }, collection);
      await recordAudioSmsFailure(job, messageId, collection, error); // SESSION 13
      emitTranscriptionEvent(userId, messageId, { status: 'error', error, messageId });
      cleanupTempFile(tempFile);
      throw new Error(error);
    }
  }

  // ── Étape 3 : Info fichier ────────────────────────────────
  const fileStat = fs.statSync(audioFilePath);
  const fileExt  = path.extname(audioFilePath).toLowerCase();
  logger.info('[Transcription] Audio file located', {
    jobId    : job.id,
    messageId,
    audioPath: audioFilePath,
    fileSize : fileStat.size,
    fileExt,
    fileSizeKB: Math.round(fileStat.size / 1024),
  });

  if (fileStat.size === 0) {
    const error = 'Fichier audio vide (0 octets) — impossible de transcrire.';
    logger.error('[Transcription] FAILED — empty file', { jobId: job.id, messageId, audioFilePath });
    await updateMessageStatus(messageId, { transcriptionStatus: 'error', transcriptionError: error }, collection);
    await recordAudioSmsFailure(job, messageId, collection, error); // SESSION 13
    emitTranscriptionEvent(userId, messageId, { status: 'error', error, messageId });
    cleanupTempFile(tempFile);
    throw new Error(error);
  }

  // ── Étape 4 : Appel Groq Whisper ─────────────────────────
  logger.info('[Transcription] Sending request to Groq Whisper', {
    jobId: job.id, messageId, model: process.env.GROQ_WHISPER_MODEL || 'whisper-large-v3-turbo',
    language, fileSizeKB: Math.round(fileStat.size / 1024),
  });

  const groqStart = Date.now();
  let result;
  try {
    result = await transcribe({ audioPath: audioFilePath, language, model });
    // FIABILITÉ GROQ : texte vide/manifestement incomplet → UNE nouvelle
    // tentative (souvent transitoire). On retente la TRANSCRIPTION, jamais
    // l'envoi : aucun SMS en double possible.
    if (result && !(result.text || '').trim() && fs.existsSync(audioFilePath)) {
      logger.warn('[Transcription] Texte vide → nouvelle tentative unique', { jobId: job.id, messageId });
      result = await transcribe({ audioPath: audioFilePath, language, model });
    }
    const groqMs = Date.now() - groqStart;
    logger.info('[Transcription] Groq response received', {
      jobId : job.id,
      messageId,
      method: result.method,
      chars : result.text?.length || 0,
      lang  : result.language,
      durMs : groqMs,
    });
  } catch (err) {
    const groqMs = Date.now() - groqStart;
    logger.error('[Transcription] FAILED — Groq/transcription error', {
      jobId  : job.id,
      messageId,
      error  : err.message,
      durMs  : groqMs,
      step   : 'transcription engine call',
    });
    await updateMessageStatus(messageId, {
      transcriptionStatus: 'error',
      transcriptionError : err.message,
    }, collection);
    await recordAudioSmsFailure(job, messageId, collection, err.message); // SESSION 13
    emitTranscriptionEvent(userId, messageId, { status: 'error', error: err.message, messageId });
    cleanupTempFile(tempFile);
    throw err;
  }

  // ── Étape 5 : Transcription générée ──────────────────────
  logger.info('[Transcription] Transcription generated', {
    jobId   : job.id,
    messageId,
    chars   : result.text?.length || 0,
    preview : result.text?.slice(0, 80),
    language: result.language,
    duration: result.duration,
    method  : result.method,
  });

  // ── Étape 6 : Sauvegarde Firestore ────────────────────────
  logger.info('[Transcription] Saving transcription to Firestore', { jobId: job.id, messageId, collection });
  await updateMessageStatus(messageId, {
    transcriptionStatus  : 'done',
    transcription        : result.text,
    transcriptionLanguage: result.language,
    transcriptionDuration: result.duration || null,
    transcriptionSegments: result.segments || [],
    transcriptionMethod  : result.method,
    transcribedAt        : new Date().toISOString(),
  }, collection);

  // ── Étape 6 bis (SESSION 13) : reprise du routage Audio → SMS ─
  // La transcription est sauvegardée : si le vocal était adressé à un
  // destinataire SMS (externe ou OmniSMS hors ligne), son TEXTE part
  // maintenant via la file SMS existante (idempotent, jamais le fichier audio).
  const audioSms = await resumeAudioSms(job, messageId, result.text, collection);
  if (audioSms && audioSms.action !== 'skipped') {
    logger.info('[Transcription] Reprise Audio → SMS', {
      jobId: job.id, messageId, action: audioSms.action, reason: audioSms.reason || null, smsJobId: audioSms.jobId || null,
    });
  }

  // ── Étape 7 : Notification Socket.IO ─────────────────────
  logger.info('[Transcription] Socket notification sent', { jobId: job.id, messageId, userId });
  emitTranscriptionEvent(userId, messageId, {
    status  : 'done',
    text    : result.text,
    language: result.language,
    duration: result.duration,
    method  : result.method,
    messageId,
  });

  // ── Étape 8 : Nettoyage fichier temporaire ───────────────
  cleanupTempFile(tempFile);

  // ── Étape 9 : Job complété ────────────────────────────────
  const totalMs = Date.now() - jobStart;
  logger.info('[Transcription] Job completed', {
    jobId   : job.id,
    messageId,
    method  : result.method,
    totalMs,
    chars   : result.text?.length || 0,
  });

  return { messageId, text: result.text, method: result.method, audioSms: audioSms ? audioSms.action : null };
}

/* ── Helpers ──────────────────────────────────────────────── */

async function updateMessageStatus(messageId, fields, collection = 'audio_messages') {
  if (!messageId) return;
  const db = getDb();
  if (!db || db._stub) return;

  try {
    await db.collection(collection).doc(messageId).update({
      ...fields,
      updatedAt: new Date().toISOString(),
    });
    logger.info('[TranscriptionWorker] Firestore updated', {
      messageId, collection, fields: Object.keys(fields),
    });
  } catch (err) {
    logger.warn('[TranscriptionWorker] Firestore update failed', {
      messageId, collection, error: err.message,
    });
  }
}

function emitTranscriptionEvent(userId, messageId, data) {
  if (!_io) return;
  try {
    // Notifier la room de l'utilisateur
    _io.to(`user:${userId}`).emit('transcription:update', {
      messageId,
      ...data,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    logger.warn('[TranscriptionWorker] Socket emit failed', { error: err.message });
  }
}

/* ── Reprise des transcriptions orphelines ────────────────── */
/**
 * Ré-arme les vocaux dont le job a été PERDU (avant le fix inline-quota :
 * « No queue or handler — job NON exécuté » → transcriptionStatus 'pending'
 * à jamais). Borné, idempotent (le worker + le claim audioSms protègent
 * contre les doubles SMS), TRANSCRIPTION_SWEEP=false pour désactiver.
 */
async function sweepOrphanTranscriptions() {
  if (String(process.env.TRANSCRIPTION_SWEEP || 'true').toLowerCase() === 'false') return { requeued: 0 };
  const db = getDb();
  if (!db || db._stub) return { requeued: 0 };
  let snap;
  try {
    snap = await db.collection('messages').where('transcriptionStatus', '==', 'pending').limit(60).get();
  } catch (err) {
    logger.warn('[TranscriptionWorker] Sweep impossible (lecture)', { error: err.message });
    return { requeued: 0 };
  }
  const cutoff = Date.now() - 10 * 60 * 1000; // > 10 min : rien d'in-flight
  let requeued = 0;
  for (const doc of (snap.docs || [])) {
    if (requeued >= 25) break; // borne par boot
    const d = doc.data() || {};
    if (d.type !== 'audio' || !d.audioUrl) continue;
    if (d.transcription) continue;                                   // déjà transcrit
    const st = d.smsAfterTranscription;
    if (st && st !== 'pending') continue;                            // déjà traité/terminé
    const created = Date.parse(d.createdAt || '') || 0;
    if (!created || created > cutoff) continue;                      // trop récent
    try {
      // FIX « tâches bloquées » : audio stocké sur le disque éphémère qui a
      // disparu (redéploiement) → statut d'erreur explicite, pas de 'pending'
      // éternel. Les data URI restent récupérables par le worker (base64).
      const url = String(d.audioUrl || '');
      if (!url.startsWith('data:')) {
        const fsSweep = require('fs');
        const pathSweep = require('path');
        const p = url.startsWith('/')
          ? pathSweep.join(__dirname, '..', url)
          : pathSweep.join(__dirname, '..', url.replace(/^\/?uploads\//, 'uploads/'));
        if (!fsSweep.existsSync(p)) {
          await updateMessageStatus(doc.id, {
            transcriptionStatus: 'error',
            transcriptionError: 'Fichier audio source introuvable (stockage éphémère).',
          }, 'messages').catch(() => {});
          logger.warn('[TranscriptionWorker] Sweep — fichier source absent → error', { messageId: doc.id });
          continue;
        }
      }
      const fb = require('../services/smsFallback');
      const out = await fb.armAudioFallback({
        recipientUid : d.receiverId || d.userId || null,
        messageId    : doc.id,
        audioUrl     : d.audioUrl,
        senderName   : d.senderName || null,
        dedupKey     : d.id || doc.id,
      });
      if (out && out.status === 'armed') requeued++;
      logger.info('[TranscriptionWorker] Sweep transcription orpheline', { messageId: doc.id, result: out && out.status });
    } catch (err) {
      logger.warn('[TranscriptionWorker] Sweep re-arm échoué (non bloquant)', { messageId: doc.id, error: err.message });
    }
  }
  if (requeued > 0) logger.info(`[TranscriptionWorker] Reprise : ${requeued} transcription(s) orpheline(s) ré-armée(s).`);
  return { requeued };
}

/* ── Démarrage du worker ──────────────────────────────────── */
let worker = null;

function startWorker() {
  if (String(process.env.QUEUE_TRANSCRIPTION_WORKER || 'true').toLowerCase() === 'false') {
    logger.info('[TranscriptionWorker] QUEUE_TRANSCRIPTION_WORKER=false — worker désactivé (jobs inline).');
    return null;
  }
  if (worker) return worker;

  worker = createWorker('transcription', transcriptionProcessor, 1); // CPU → 1 seul concurrent
  if (worker) {
    logger.info('[TranscriptionWorker] BullMQ worker started.');
  } else {
    logger.info('[TranscriptionWorker] Running in inline mode (no Redis).');
  }
  // Reprise des vocaux perdus (jobs non exécutés avant le fix inline-quota) :
  // différée de 20 s pour laisser le boot se terminer, non bloquante.
  setTimeout(() => { sweepOrphanTranscriptions().catch(() => {}); }, 20000).unref?.();
  return worker;
}

module.exports = {
  startWorker,
  setSocketIO,
  transcriptionProcessor,
  sweepOrphanTranscriptions,
};
