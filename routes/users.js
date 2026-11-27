'use strict';
/**
 * OmniSMS — Routes Utilisateurs
 *
 * Utilise Firestore comme base de données.
 * Aucune dépendance Mongoose/Parse.
 */

const express      = require('express');
const router       = express.Router();
const db           = require('../config/firebase');
const authenticate = require('../middleware/authenticate');
const { logger }   = require('../middleware/logger');
const { withAvatarFields } = require('../services/profileSerializer');
const { normalizePhone } = require('../services/phoneNormalizer');

// ── POST /users/link — associer phone / publicId ─────────────
router.post('/link', authenticate, async (req, res) => {
  const { phone, publicId } = req.body;

  if (!phone && !publicId) {
    return res.status(400).json({ error: 'phone ou publicId requis.', code: 'MISSING_FIELDS' });
  }

  /* FIX sécurité (pentest v11 — ÉLEVÉ) : le numéro revendiqué était stocké brut,
     sans validation ni unicité — un compte pouvait se attribuer le numéro d'un
     autre (détournement du routage par téléphone). Normalisation E.164 +
     validation + unicité (comptes supprimés ignorés). */
  let e164 = null;
  if (phone) {
    const raw = String(phone).trim();
    if (!/^\+?[0-9\s\-().]{7,20}$/.test(raw)) {
      return res.status(400).json({ error: 'Numéro de téléphone invalide.', code: 'INVALID_PHONE' });
    }
    e164 = normalizePhone(raw) || raw;
    if (!/^\+\d{8,15}$/.test(e164)) {
      return res.status(400).json({ error: 'Numéro de téléphone invalide.', code: 'INVALID_PHONE' });
    }
    const taken = await db.collection('users').where('phone', '==', e164).limit(2).get();
    const conflict = (taken.docs || []).find((d) => d.id !== req.user.uid && !((d.data() || {}).deleted));
    if (conflict) {
      return res.status(409).json({ error: 'Ce numéro est déjà associé à un autre compte.', code: 'PHONE_ALREADY_USED' });
    }
  }

  try {
    const ref  = db.collection('users').doc(req.user.uid);
    const snap = await ref.get();

    const now = new Date().toISOString();

    if (!snap.exists) {
      // Créer l'utilisateur s'il n'existe pas (premier accès)
      const newUser = {
        uid      : req.user.uid,
        phone    : e164 || null,
        publicId : publicId ? String(publicId).trim().slice(0, 64) : null,
        channel  : 'online',
        lastSeen : now,
        createdAt: now,
        updatedAt: now,
      };
      await ref.set(newUser);
      return res.status(201).json(withAvatarFields({ id: req.user.uid, ...newUser }));
    }

    const updates = { lastSeen: now, updatedAt: now, channel: 'online' };
    if (e164)     updates.phone    = e164;
    if (publicId) updates.publicId = String(publicId).trim().slice(0, 64);

    await ref.update(updates);

    const updated = await ref.get();
    return res.status(200).json(withAvatarFields({ id: updated.id, ...updated.data() }));
  } catch (err) {
    logger.error('Erreur /users/link', { error: err.message });
    return res.status(500).json({ error: 'Erreur serveur.', code: 'SERVER_ERROR' });
  }
});

// ── GET /users/:userId — récupérer un utilisateur ───────────
router.get('/:userId', authenticate, async (req, res) => {
  const { userId } = req.params;

  // Sécurité : un utilisateur ne peut voir que son propre profil
  if (req.user.uid !== userId) {
    return res.status(403).json({ error: 'Accès refusé.', code: 'FORBIDDEN' });
  }

  try {
    const snap = await db.collection('users').doc(userId).get();

    if (!snap.exists) {
      return res.status(404).json({ error: 'Utilisateur non trouvé.', code: 'NOT_FOUND' });
    }

    const { password: _pw, ...safeUser } = snap.data();
    return res.status(200).json(withAvatarFields({ id: snap.id, ...safeUser }));
  } catch (err) {
    logger.error('Erreur GET /users/:userId', { error: err.message });
    return res.status(500).json({ error: 'Erreur serveur.', code: 'SERVER_ERROR' });
  }
});

/**
 * Helper exporté — mettre à jour le canal de communication d'un utilisateur.
 * @param {FirebaseFirestore.DocumentReference} userRef
 * @param {'online'|'offline'} channel
 */
async function setUserChannel(userRef, channel) {
  const now = new Date().toISOString();
  await userRef.update({ channel, lastSeen: now, updatedAt: now });
}

module.exports = router;
module.exports.setUserChannel = setUserChannel;
