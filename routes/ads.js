const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const AdRevenue = require('../models/AdRevenue');
const { logInMobiEvent } = require('../services/inmobi');

/* FIX sécurité (pentest v11 — ÉLEVÉ) : routes pub legacy (AdMob/InMobi morts)
   écrites par n'importe qui sans authentification. Écriture réservée à
   l'administrateur (x-admin-key, échec fermé). */
function requireAdminKeyAds(req, res, next) {
  const expected = String(process.env.ADMIN_KEY || '').trim();
  const provided = String(req.headers['x-admin-key'] || '').trim();
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (!expected || !provided || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Clé admin requise.', code: 'ADMIN_KEY_REQUIRED' });
  }
  return next();
}

// Updated route to save AdMob revenue in MongoDB
router.post('/revenue', requireAdminKeyAds, async (req, res) => {
  const { userId, amount } = req.body;

  try {
    const revenue = new AdRevenue({ userId, amount });
    await revenue.save();
    res.status(200).json({ message: 'AdMob revenue recorded successfully.', revenue });
  } catch (error) {
    console.error('Error recording AdMob revenue:', error.message);
    res.status(500).json({ error: 'Failed to record AdMob revenue.' });
  }
});

router.post('/api/pub/event', requireAdminKeyAds, async (req, res) => {
  try {
    await logInMobiEvent(req.body);
    res.status(200).json({ message: 'InMobi event logged successfully' });
  } catch (error) {
    console.error('Error logging InMobi event:', error.message);
    res.status(500).json({ error: 'Failed to log event' });
  }
});

module.exports = router;