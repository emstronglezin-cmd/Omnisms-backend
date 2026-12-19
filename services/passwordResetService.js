'use strict';
/**
 * OmniSMS — Réinitialisation de mot de passe par SMS (« mot de passe oublié »).
 *
 *   1. L'utilisateur saisit son numéro → un code à 6 chiffres lui est envoyé
 *      par SMS (même transporteur que l'OTP d'inscription : SMSGate privé).
 *   2. Il saisit le code + son nouveau mot de passe → vérification
 *      transactionnelle, puis bcrypt (même coût que l'inscription).
 *
 * Sécurité (même posture que services/otpService.js) :
 *   - code JAMAIS stocké en clair (HMAC-SHA256) ni journalisé ;
 *   - comparaison en temps constant ; consommation transactionnelle ;
 *   - TTL 10 min (PASSWORD_RESET_CODE_TTL_MINUTES), cooldown de renvoi 60 s,
 *     max 5 essais puis invalidation ;
 *   - limites par numéro (5/h) et par IP (20/h) via rateStore ;
 *   - réponses NEUTRES quand le numéro est inconnu (aucune énumération de
 *     comptes) : la réponse est identique, aucun SMS n'est envoyé ;
 *   - les comptes supprimés ne reçoivent aucun code ;
 *   - journalisation sans code, sans jeton, numéro masqué.
 *
 * Remarque : un compte créé via Google (sans mot de passe) peut définir un
 * mot de passe avec ce parcours — la possession du SIM est prouvée par SMS.
 */

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { logger } = require('../middleware/logger');
const { normalizePhone } = require('./phoneNormalizer');
const otpService = require('./otpService');

const num = (v, def, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
};

const RESET_TTL_MS      = num(process.env.PASSWORD_RESET_CODE_TTL_MINUTES, 10, 1, 30) * 60 * 1000;
const RESET_COOLDOWN_MS = num(process.env.PASSWORD_RESET_RESEND_COOLDOWN_SECONDS, 60, 15, 600) * 1000;
const RESET_MAX_TRIES   = num(process.env.PASSWORD_RESET_MAX_VERIFY_ATTEMPTS, 5, 1, 10);
const RESET_PER_PHONE_H = num(process.env.PASSWORD_RESET_MAX_PER_PHONE_PER_HOUR, 5, 1, 60);
const RESET_PER_IP_H    = num(process.env.PASSWORD_RESET_MAX_PER_IP_PER_HOUR, 20, 1, 500);
const SALT_ROUNDS       = 12; // identique à routes/auth.js
const CODE_LENGTH       = 6;

const hmac = (value) =>
  crypto.createHmac('sha256', String(process.env.JWT_SECRET || 'omnisms-otp')).update(String(value)).digest('hex');

function getDb() {
  try {
    const db = require('../config/firebase');
    if (db._stub) return null;
    return db;
  } catch (_) { return null; }
}

const maskPhone = (phone) => String(phone || '').replace(/\d{4}$/, '****');

/** Recherche d'utilisateur par numéro — mêmes variantes que la connexion
 *  (E.164, format brut, 00…, sans espaces) pour couvrir les comptes anciens. */
async function findUserByPhone(db, rawPhone) {
  const e164 = normalizePhone(rawPhone) || rawPhone;
  const attempts = [e164, String(rawPhone).trim()];
  attempts.push(String(rawPhone).trim().replace(/^\+/, '00'));
  attempts.push(String(rawPhone).trim().replace(/^00/, '+'));
  attempts.push(String(rawPhone).trim().replace(/\s/g, ''));
  let snap = null;
  for (const variant of attempts) {
    if (!variant) continue;
    snap = await db.collection('users').where('phone', '==', variant).limit(1).get();
    if (snap && !snap.empty) return { id: snap.docs[0].id, ...snap.docs[0].data() };
  }
  return null;
}

function buildSmsText(code) {
  const minutes = Math.round(RESET_TTL_MS / 60000);
  return `OmniSMS : code de réinitialisation ${code}\nValable ${minutes} min. Ne le partagez pas.`;
}

/* ── Étape 1 : demande de code ─────────────────────────────── */
/**
 * @returns {Promise<{ success: boolean, message: string, code?: string, status?: number, neutral?: boolean, cooldown?: number }>}
 */
async function requestPasswordReset(phone, opts = {}) {
  const ip = opts.ip || null;
  if (!phone || typeof phone !== 'string') {
    return { success: false, message: 'Numéro de téléphone requis.', code: 'INVALID_INPUT', status: 400 };
  }
  const e164 = normalizePhone(phone);
  if (!e164 || !/^\+[1-9]\d{6,14}$/.test(e164)) {
    return { success: false, message: 'Numéro de téléphone invalide.', code: 'INVALID_INPUT', status: 400 };
  }

  const db = getDb();
  if (!db) {
    return { success: false, message: 'Service indisponible. Réessayez plus tard.', code: 'DB_UNAVAILABLE', status: 503 };
  }

  const docId = `h:${hmac(e164)}`;
  const rateStore = require('./rateStore');

  // 0. Limites par numéro et par IP — anti spam / énumération
  try {
    const phoneLimit = await rateStore.hit(`rate:pwreset:phone:${hmac(e164)}`, 3600 * 1000, RESET_PER_PHONE_H);
    if (phoneLimit && phoneLimit.allowed === false) {
      return { success: false, message: 'Trop de demandes pour ce numéro. Réessayez plus tard.', code: 'RESET_RATE_LIMITED', status: 429 };
    }
    if (ip) {
      const ipLimit = await rateStore.hit(`rate:pwreset:ip:${hmac(ip)}`, 3600 * 1000, RESET_PER_IP_H);
      if (ipLimit && ipLimit.allowed === false) {
        return { success: false, message: 'Trop de demandes. Réessayez plus tard.', code: 'RESET_RATE_LIMITED', status: 429 };
      }
    }
  } catch (_) { /* rateStore indisponible : le cooldown doc reste */ }

  // 1. Transporteur — JAMAIS de faux succès (avant toute réponse neutre)
  const transport = otpService.resolveTransport();
  if (!transport) {
    logger.warn('[PwReset] Aucun transporteur SMS disponible pour la réinitialisation');
    return { success: false, message: 'Le service SMS est momentanément indisponible. Réessayez plus tard.', code: 'SMS_PROVIDER_UNAVAILABLE', status: 503 };
  }

  // 2. Utilisateur existant ? Réponse NEUTRE sinon (aucune énumération).
  const user = await findUserByPhone(db, e164);
  const NEUTRAL = { success: true, message: `Si un compte existe pour ce numéro, un code vient de lui être envoyé. Valable ${Math.round(RESET_TTL_MS / 60000)} minutes.`, neutral: true };
  if (!user || user.deleted === true) {
    logger.info('[PwReset] Demande pour numéro sans compte actif (réponse neutre)', { phone: maskPhone(e164) });
    return NEUTRAL;
  }

  // 3. Cooldown de renvoi (n'affecte que les comptes réels, après neutralité)
  try {
    const existing = await db.collection('password_reset_codes').doc(docId).get();
    if (existing.exists) {
      const data = existing.data() || {};
      const elapsed = Date.now() - new Date(data.sentAt).getTime();
      if (elapsed < RESET_COOLDOWN_MS) {
        const remaining = Math.ceil((RESET_COOLDOWN_MS - elapsed) / 1000);
        return { success: false, message: `Attendez ${remaining} secondes avant de demander un nouveau code.`, code: 'RESET_COOLDOWN', status: 429, cooldown: remaining };
      }
    }
  } catch (e) {
    logger.warn('[PwReset] Cooldown non vérifiable', { error: e.message });
  }

  // 4. Générer puis stocker l'EMPREINTE du code (jamais le code)
  const code = otpService.generateOtpCode();
  const sentAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + RESET_TTL_MS).toISOString();
  try {
    await db.collection('password_reset_codes').doc(docId).set({
      phoneHmac: hmac(e164),
      codeHmac: hmac(`${e164}:${code}`),
      userId: user.id,
      purpose: 'password_reset',
      sentAt,
      expiresAt,
      tries: 0,
      maxTries: RESET_MAX_TRIES,
      consumed: false,
    });
  } catch (e) {
    logger.error('[PwReset] Impossible de stocker le code', { error: e.message });
    return { success: false, message: 'Erreur serveur — réessayez.', code: 'RESET_STORE_FAILED', status: 503 };
  }

  // 5. Envoyer le SMS
  try {
    const smsResult = await transport.send(e164, buildSmsText(code));
    if (smsResult && smsResult.success) {
      logger.info('[PwReset] Code de réinitialisation envoyé', { phone: maskPhone(e164), transport: transport.name, messageId: smsResult.messageId || null });
      return { success: true, message: `Si un compte existe pour ce numéro, un code vient de lui être envoyé. Valable ${Math.round(RESET_TTL_MS / 60000)} minutes.` };
    }
    logger.warn('[PwReset] Échec envoi SMS (fournisseur)', { phone: maskPhone(e164), transport: transport.name, error: (smsResult && smsResult.error) || 'unknown' });
    return { success: false, message: "Impossible d'envoyer le SMS. Réessayez.", code: 'SMS_SEND_FAILED', status: 502 };
  } catch (smsErr) {
    logger.error('[PwReset] Erreur transporteur SMS', { transport: transport.name, error: smsErr.message });
    return { success: false, message: 'Erreur lors de l\'envoi du SMS.', code: 'SMS_ERROR', status: 502 };
  }
}

/* ── Étape 2 : vérification du code + nouveau mot de passe ─── */
/**
 * @returns {Promise<{ success: boolean, message: string, code?: string, status?: number, triesRemaining?: number }>}
 */
async function confirmPasswordReset(phone, code, newPassword) {
  if (!phone || !code || !newPassword) {
    return { success: false, message: 'Numéro, code et nouveau mot de passe requis.', code: 'INVALID_INPUT', status: 400 };
  }
  if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) {
    return { success: false, message: 'Le mot de passe doit contenir entre 8 et 128 caractères.', code: 'WEAK_PASSWORD', status: 400 };
  }
  const e164 = normalizePhone(phone);
  if (!e164 || !/^\+[1-9]\d{6,14}$/.test(e164)) {
    return { success: false, message: 'Numéro de téléphone invalide.', code: 'INVALID_INPUT', status: 400 };
  }

  const db = getDb();
  if (!db) {
    return { success: false, message: 'Service indisponible. Réessayez plus tard.', code: 'DB_UNAVAILABLE', status: 503 };
  }

  const ref = db.collection('password_reset_codes').doc(`h:${hmac(e164)}`);
  const nowIso = new Date().toISOString();

  try {
    const outcome = await (db.runTransaction
      ? db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return { code: 'RESET_NOT_FOUND' };
        const data = snap.data();
        const check = precheck(data);
        if (check) {
          if (check.code === 'RESET_EXPIRED' || check.code === 'RESET_MAX_TRIES') tx.delete(ref);
          return check;
        }
        const codeOk = timingSafeEqualCode(e164, String(code), data.codeHmac);
        tx.update(ref, codeOk
          ? { consumed: true, consumedAt: nowIso }
          : { tries: (data.tries || 0) + 1, lastAttemptAt: nowIso });
        return codeOk ? { ok: true, data } : { code: 'RESET_INVALID', triesRemaining: (data.maxTries || RESET_MAX_TRIES) - ((data.tries || 0) + 1) };
      })
      : (async () => {
        const snap = await ref.get();
        if (!snap.exists) return { code: 'RESET_NOT_FOUND' };
        const data = snap.data();
        const check = precheck(data);
        if (check) {
          if (check.code === 'RESET_EXPIRED' || check.code === 'RESET_MAX_TRIES') await ref.delete();
          return check;
        }
        const codeOk = timingSafeEqualCode(e164, String(code), data.codeHmac);
        await ref.update(codeOk
          ? { consumed: true, consumedAt: nowIso }
          : { tries: (data.tries || 0) + 1, lastAttemptAt: nowIso });
        return codeOk ? { ok: true, data } : { code: 'RESET_INVALID', triesRemaining: (data.maxTries || RESET_MAX_TRIES) - ((data.tries || 0) + 1) };
      })());

    if (!outcome.ok) {
      const messages = {
        RESET_NOT_FOUND : 'Aucun code en attente pour ce numéro. Demandez un nouveau code.',
        RESET_EXPIRED   : 'Code expiré. Demandez un nouveau code.',
        RESET_MAX_TRIES : 'Trop de tentatives. Demandez un nouveau code.',
        RESET_CONSUMED  : 'Code déjà utilisé. Demandez un nouveau code.',
        RESET_INVALID   : 'Code incorrect.',
      };
      return {
        success: false,
        message: messages[outcome.code] || 'Code invalide.',
        code: outcome.code,
        status: outcome.code === 'RESET_INVALID' ? 400 : 400,
        triesRemaining: Number.isSafeInteger(outcome.triesRemaining) ? Math.max(0, outcome.triesRemaining) : undefined,
      };
    }

    // Le code est consommé : appliquer le nouveau mot de passe.
    const user = await findUserByPhone(db, e164);
    if (!user || user.deleted === true) {
      // Compte disparu entre-temps : le code consommé est déjà invalidé.
      return { success: false, message: 'Aucun compte actif pour ce numéro.', code: 'ACCOUNT_NOT_FOUND', status: 404 };
    }
    const hashed = await bcrypt.hash(newPassword, SALT_ROUNDS);
    await db.collection('users').doc(user.id).update({
      password: hashed,
      passwordChangedAt: nowIso,
      updatedAt: nowIso,
    });
    try { await ref.delete(); } catch (_) { /* consommé : déjà inutilisable */ }
    logger.info('[PwReset] Mot de passe réinitialisé', { uid: user.id, phone: maskPhone(e164) });
    return { success: true, message: 'Mot de passe mis à jour. Vous pouvez vous connecter avec votre nouveau mot de passe.' };

    /* -- sous-fonctions -- */
    function precheck(data) {
      if (data.consumed) return { code: 'RESET_CONSUMED' };
      if (new Date(data.expiresAt) < new Date()) return { code: 'RESET_EXPIRED' };
      if ((data.tries || 0) >= (data.maxTries || RESET_MAX_TRIES)) return { code: 'RESET_MAX_TRIES' };
      return null;
    }
  } catch (err) {
    logger.error('[PwReset] Erreur vérification', { error: err.message });
    return { success: false, message: 'Erreur serveur lors de la vérification.', code: 'RESET_VERIFY_ERROR', status: 503 };
  }
}

function timingSafeEqualCode(phone, provided, storedHmac) {
  try {
    if (typeof provided !== 'string' || !/^\d{6}$/.test(provided)) return false;
    const expected = Buffer.from(hmac(`${phone}:${provided}`), 'hex');
    const stored = Buffer.from(String(storedHmac || ''), 'hex');
    if (expected.length !== stored.length) return false;
    return crypto.timingSafeEqual(expected, stored);
  } catch (_) {
    return false;
  }
}

module.exports = { requestPasswordReset, confirmPasswordReset, findUserByPhone };
