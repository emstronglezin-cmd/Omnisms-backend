'use strict';
/**
 * OmniSMS — Routes Crédits
 *
 * Gestion des crédits SMS (bonus publicitaires, décrément à l'envoi).
 * Toutes les données sont persistées dans Firestore.
 *
 * Endpoints :
 *  POST /credits/add        → Ajouter des crédits à un utilisateur
 *  POST /credits/decrement  → Décrémenter des crédits
 *  GET  /credits/:userId    → Consulter le solde de crédits
 */

const express      = require('express');
const crypto       = require('crypto');
const router       = express.Router();
const authenticate = require('../middleware/authenticate');
const db           = require('../config/firebase');
const { logger }   = require('../middleware/logger');

// ─────────────────────────────────────────────────────────────
// Helpers Firestore
// ─────────────────────────────────────────────────────────────

async function getUserDoc(userId) {
  const doc = await db.collection('users').doc(userId).get();
  if (!doc.exists) return null;
  return { id: doc.id, ...doc.data() };
}

// ─────────────────────────────────────────────────────────────
// POST /credits/add
// Ajouter des crédits (bonus pub, bonus quotidien, etc.)
// ─────────────────────────────────────────────────────────────
/* FIX sécurité (pentest v11 — CRITIQUE) : /credits/add ne peut plus accorder un
   montant choisi par le client (auto-crédit illimité). Opération réservée à
   l'administrateur : x-admin-key == ADMIN_KEY (échec fermé) + uid explicite.
   Tout crédit utilisateur légitime passe par les packs (ledger) ou /adjust. */
function requireAdminKeyCredits(req, res, next) {
  const expected = String(process.env.ADMIN_KEY || '').trim();
  const provided = String(req.headers['x-admin-key'] || '').trim();
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (!expected || !provided || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    logger.warn('[Credits] /credits/add refusé (clé admin requise)', { ip: req.ip });
    return res.status(401).json({ error: 'Clé admin requise.', code: 'ADMIN_KEY_REQUIRED' });
  }
  return next();
}

router.post('/add', requireAdminKeyCredits, async (req, res) => {
  const { amount } = req.body;
  const uid = String((req.body && req.body.uid) || (req.user && req.user.uid) || '').trim();
  if (!uid) {
    return res.status(400).json({ error: 'uid requis pour un ajout par administrateur.', code: 'MISSING_UID' });
  }

  if (!amount || typeof amount !== 'number' || amount <= 0 || !Number.isInteger(amount)) {
    return res.status(400).json({
      error: 'amount doit être un entier positif.',
      code : 'INVALID_AMOUNT',
    });
  }

  try {
    const user = await getUserDoc(uid);

    if (!user) {
      return res.status(404).json({ error: 'Utilisateur non trouvé.', code: 'NOT_FOUND' });
    }

    const current  = user.credits || 0;
    const newTotal = current + amount;

    await db.collection('users').doc(uid).update({
      credits  : newTotal,
      updatedAt: new Date().toISOString(),
    });

    logger.info('Crédits ajoutés', { uid, added: amount, newTotal });

    return res.status(200).json({
      success : true,
      message : `${amount} crédit(s) ajouté(s).`,
      credits : newTotal,
    });
  } catch (err) {
    logger.error('Erreur POST /credits/add', { error: err.message, uid });
    return res.status(500).json({ error: 'Erreur serveur.', code: 'SERVER_ERROR' });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /credits/decrement
// Décrémenter des crédits (envoi de message)
//
// ATOMICITÉ : utilise une transaction Firestore pour éviter les
// race conditions lors d'envois simultanés (§11 — monétisation Offline).
// Un utilisateur ne peut pas contourner la limite en envoyant plusieurs
// messages en parallèle.
// ─────────────────────────────────────────────────────────────
router.post('/decrement', authenticate, async (req, res) => {
  const { amount = 1 } = req.body;
  const uid = req.user.uid;

  if (typeof amount !== 'number' || amount <= 0 || !Number.isInteger(amount)) {
    return res.status(400).json({
      error: 'amount doit être un entier positif.',
      code : 'INVALID_AMOUNT',
    });
  }

  try {
    const userRef = db.collection('users').doc(uid);

    // ── Transaction atomique ──────────────────────────────────
    // Garantit qu'un seul envoi simultané ne bypasse pas le solde.
    // Si le solde est insuffisant → abort → HTTP 400 (pas de décrément).
    let newTotal;

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);

      if (!snap.exists) {
        const error = new Error('NOT_FOUND');
        error.code = 'NOT_FOUND';
        throw error;
      }

      const user = snap.data();

      // Premium : ne pas consommer de crédits — sortir sans modification
      if (user.isSubscribed) {
        newTotal = user.credits || 0;
        return; // transaction commit sans modification
      }

      const current = user.credits || 0;

      if (current < amount) {
        const error = new Error(`Crédits insuffisants (solde : ${current}, requis : ${amount}).`);
        error.code    = 'INSUFFICIENT_CREDITS';
        error.credits = current;
        throw error;
      }

      newTotal = current - amount;

      tx.update(userRef, {
        credits  : newTotal,
        updatedAt: new Date().toISOString(),
      });
    });

    logger.info('Crédits décrémentés (atomique)', { uid, used: amount, remaining: newTotal });

    return res.status(200).json({
      success : true,
      message : `${amount} crédit(s) consommé(s).`,
      credits : newTotal,
    });

  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return res.status(404).json({ error: 'Utilisateur non trouvé.', code: 'NOT_FOUND' });
    }
    if (err.code === 'INSUFFICIENT_CREDITS') {
      return res.status(400).json({
        error  : err.message,
        code   : 'INSUFFICIENT_CREDITS',
        credits: err.credits || 0,
      });
    }
    logger.error('Erreur POST /credits/decrement', { error: err.message, uid });
    return res.status(500).json({ error: 'Erreur serveur.', code: 'SERVER_ERROR' });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /credits/:userId
// Consulter le solde de crédits d'un utilisateur
// ─────────────────────────────────────────────────────────────
router.get('/:userId', authenticate, async (req, res) => {
  const { userId } = req.params;

  // Sécurité : un utilisateur ne peut voir que son propre solde (sauf admin)
  if (req.user.uid !== userId && !req.user.isAdmin) {
    return res.status(403).json({ error: 'Accès refusé.', code: 'FORBIDDEN' });
  }

  try {
    const user = await getUserDoc(userId);

    if (!user) {
      return res.status(404).json({ error: 'Utilisateur non trouvé.', code: 'NOT_FOUND' });
    }

    return res.status(200).json({
      userId      : userId,
      credits     : user.credits || 0,
      isSubscribed: user.isSubscribed || false,
      message     : user.isSubscribed
        ? 'Utilisateur Premium — envoi illimité.'
        : `${user.credits || 0} crédit(s) disponible(s).`,
    });
  } catch (err) {
    logger.error('Erreur GET /credits/:userId', { error: err.message });
    return res.status(500).json({ error: 'Erreur serveur.', code: 'SERVER_ERROR' });
  }
});

module.exports = router;
