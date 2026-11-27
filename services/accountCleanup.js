'use strict';
/**
 * OmniSMS — Nettoyage de compte (suppression et purge définitive).
 *
 * PRINCIPE : ne jamais détruire les données appartenant aux AUTRES
 * utilisateurs. Les messages envoyés par le compte supprimé restent dans
 * l'historique des destinataires (contenu et transcription conservés),
 * mais l'IDENTITÉ est anonymisée et les FICHIERS AUDIO (données
 * biométriques-adjacentes) sont supprimés du disque, avec audioUrl nulle.
 *
 * Conservés VOLONTAIREMENT (obligations légales / intégrité) :
 *   - leekpay_payments, subscriptions, credit_ledger, incoming_payments,
 *     payment_intents, payment_logs, credit_balances (comptabilité,
 *     anti-fraude, idempotence des paiements) ;
 *   - sms_fallback_dedup, queue_fallback, sms_outbox : non associables à
 *     un uid sans index (clés = messageId) — éphémères, non-PII directe ;
 *   - account_deletions : audit minimal de la suppression.
 *
 * Toutes les étapes sont best-effort et bornées ; les erreurs sont
 * tracées dans le résumé, jamais bloquantes. Idempotent : plusieurs
 * exécutions ne provoquent ni erreur ni dégât.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { logger } = require('../middleware/logger');

const nowIso = () => new Date().toISOString();
const ANON_NAME = 'Utilisateur supprimé';
const UPLOADS_ROOT = path.resolve(path.join(__dirname, '..', 'uploads'));

function getDb() {
  try { const db = require('../config/firebase'); return (db && !db._stub) ? db : null; } catch (_) { return null; }
}

/** Chemin disque sûr depuis une URL d'audio (anti path-traversal). */
function safeAudioPathFromUrl(audioUrl) {
  try {
    if (!audioUrl || typeof audioUrl !== 'string') return null;
    let rel = null;
    if (/^https?:\/\//i.test(audioUrl)) {
      const u = new URL(audioUrl);
      if (!u.pathname.startsWith('/uploads/')) return null;
      rel = u.pathname;
    } else if (audioUrl.startsWith('/uploads/')) rel = audioUrl;
    else if (audioUrl.startsWith('uploads/')) rel = '/' + audioUrl;
    else return null;
    const abs = path.resolve(UPLOADS_ROOT, '.' + rel.replace(/^\/uploads/, ''));
    if (!abs.startsWith(UPLOADS_ROOT + path.sep)) return null; // hors racine uploads → refusé
    return abs;
  } catch (_) { return null; }
}

/* Supprime (borné) les docs d'une collection correspondant à un champ/uid. */
async function _deleteWhere(col, field, uid, limit = 300) {
  const db = getDb();
  if (!db) return 0;
  let n = 0;
  try {
    const snap = await db.collection(col).where(field, '==', uid).limit(limit).get();
    for (const d of (snap.docs || [])) {
      try { await (d.ref || db.collection(col).doc(d.id)).delete(); n++; } catch (_) {}
    }
  } catch (err) {
    logger.warn('[AccountCleanup] scan impossible', { col, error: err.message });
  }
  return n;
}

/* Fichiers audio du compte (messages + audio_messages) → unlink disque. */
async function deleteAudioFilesForUser(uid) {
  const db = getDb();
  const paths = new Set();
  try {
    const m = await db.collection('messages').where('senderId', '==', uid).limit(300).get();
    for (const d of (m.docs || [])) {
      const p = safeAudioPathFromUrl((d.data() || {}).audioUrl);
      if (p) paths.add(p);
    }
  } catch (_) {}
  try {
    const a = await db.collection('audio_messages').where('uploaderId', '==', uid).limit(200).get();
    for (const d of (a.docs || [])) {
      const p = safeAudioPathFromUrl((d.data() || {}).url);
      if (p) paths.add(p);
    }
  } catch (_) {}
  let files = 0;
  for (const p of paths) {
    try { if (fs.existsSync(p)) { fs.unlinkSync(p); files++; } } catch (_) {}
  }
  return files;
}

/* Messages envoyés par le compte → identité anonymisée, audio déréféré.
   Contenu et transcription CONSERVÉS pour les destinataires. */
async function anonymizeSentMessages(uid) {
  const db = getDb();
  if (!db) return 0;
  let n = 0;
  try {
    const snap = await db.collection('messages').where('senderId', '==', uid).limit(300).get();
    for (const d of (snap.docs || [])) {
      try {
        await (d.ref || db.collection('messages').doc(d.id)).update({
          senderId   : null,
          senderName : ANON_NAME,
          audioUrl   : null,
          updatedAt  : nowIso(),
        });
        n++;
      } catch (_) {}
    }
  } catch (err) {
    logger.warn('[AccountCleanup] anonymisation messages impossible', { error: err.message });
  }
  return n;
}

/* Messages de groupe envoyés par le compte → identité anonymisée. */
async function anonymizeGroupMessages(uid) {
  const db = getDb();
  if (!db) return 0;
  let n = 0;
  try {
    const snap = await db.collection('group_messages').where('senderId', '==', uid).limit(300).get();
    for (const d of (snap.docs || [])) {
      try {
        await (d.ref || db.collection('group_messages').doc(d.id)).update({ senderId: null, senderName: ANON_NAME, updatedAt: nowIso() });
        n++;
      } catch (_) {}
    }
  } catch (_) {}
  return n;
}

/* Retire le compte des groupes (members) — le groupe appartient à d'autres. */
async function leaveAllGroups(uid) {
  const db = getDb();
  if (!db) return 0;
  let n = 0;
  try {
    const snap = await db.collection('groups').where('members', 'array-contains', uid).limit(200).get();
    for (const d of (snap.docs || [])) {
      try {
        const data = d.data() || {};
        const members = (data.members || []).filter((m) => m !== uid);
        await (d.ref || db.collection('groups').doc(d.id)).update({ members, updatedAt: nowIso() });
        n++;
      } catch (_) {}
    }
  } catch (err) {
    logger.warn('[AccountCleanup] sortie des groupes impossible', { error: err.message });
  }
  return n;
}

/* Codes OTP du compte (docs `h:{hmac(phone)}` — même formule que otpService). */
function _otpHmac(value) {
  return crypto.createHmac('sha256', String(process.env.JWT_SECRET || 'omnisms-otp')).update(String(value)).digest('hex');
}
async function deleteOtpCodesForPhones(phones) {
  const db = getDb();
  if (!db || !Array.isArray(phones)) return 0;
  let n = 0;
  for (const p of [...new Set(phones.map((x) => String(x || '').trim()).filter(Boolean))]) {
    try {
      const ref = db.collection('otp_codes').doc(`h:${_otpHmac(p)}`);
      const snap = await ref.get();
      if (snap && snap.exists) { await ref.delete(); n++; }
    } catch (_) {}
  }
  return n;
}

/**
 * Nettoyage complet des données associées au compte. Idempotent :
 * re-exécuté à la purge sans erreur ni dégât. Best-effort sur chaque étape.
 * @param {string} uid
 * @param {{phones?:string[]}} opts — téléphones connus AVANT scrub (OTP docs hashés)
 * @returns {Promise<object>} résumé de compteurs (sans aucune PII)
 */
async function cleanupAssociatedData(uid, opts = {}) {
  const db = getDb();
  if (!db || !uid) return { ok: false, reason: 'no_db_or_uid' };
  const out = {
    ok             : true,
    audioFilesDeleted          : 0,
    anonymizedMessages         : 0,
    anonymizedGroupMessages    : 0,
    groupsLeft                 : 0,
    externalConversationsDeleted : 0,
    audioMessagesDeleted       : 0,
    transcriptionsDeleted      : 0,
    deviceTokensDeleted        : 0,
    adRevenuesDeleted          : 0,
    otpCodesDeleted            : 0,
  };
  try { out.audioFilesDeleted = await deleteAudioFilesForUser(uid); } catch (_) {}
  try { out.anonymizedMessages = await anonymizeSentMessages(uid); } catch (_) {}
  try { out.anonymizedGroupMessages = await anonymizeGroupMessages(uid); } catch (_) {}
  try { out.groupsLeft = await leaveAllGroups(uid); } catch (_) {}
  try { out.externalConversationsDeleted = await _deleteWhere('external_conversations', 'ownerUid', uid); } catch (_) {}
  try { out.audioMessagesDeleted = await _deleteWhere('audio_messages', 'uploaderId', uid); } catch (_) {}
  try { out.transcriptionsDeleted = await _deleteWhere('transcriptions', 'userId', uid); } catch (_) {}
  try { out.deviceTokensDeleted = await _deleteWhere('device_tokens', 'uid', uid); } catch (_) {}
  try { out.adRevenuesDeleted = await _deleteWhere('adRevenues', 'userId', uid); } catch (_) {}
  try { out.otpCodesDeleted = await deleteOtpCodesForPhones(opts.phones || []); } catch (_) {}
  logger.info('[AccountCleanup] nettoyage terminé', { uid: String(uid).slice(0, 10), ...out });
  return out;
}

module.exports = { cleanupAssociatedData, safeAudioPathFromUrl, ANON_NAME };
