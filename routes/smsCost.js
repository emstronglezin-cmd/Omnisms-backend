const express = require('express');
const SmsCost = require('../models/SmsCost');

const router = express.Router();
const crypto = require('crypto');

/* FIX sécurité (pentest v11 — ÉLEVÉ) : CRUD des coûts SMS ouvert à tous.
   Réservé à l'administrateur (x-admin-key, échec fermé). */
router.use((req, res, next) => {
  const expected = String(process.env.ADMIN_KEY || '').trim();
  const provided = String(req.headers['x-admin-key'] || '').trim();
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (!expected || !provided || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Clé admin requise.', code: 'ADMIN_KEY_REQUIRED' });
  }
  return next();
});

// Get all SMS costs
router.get('/', async (req, res) => {
  try {
    const smsCosts = await SmsCost.find();
    res.status(200).json(smsCosts);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch SMS costs' });
  }
});

// Add a new SMS cost
router.post('/', async (req, res) => {
  const { provider, unitCost } = req.body;

  try {
    const newSmsCost = new SmsCost({ provider, unitCost });
    await newSmsCost.save();
    res.status(201).json(newSmsCost);
  } catch (error) {
    res.status(500).json({ error: 'Failed to add SMS cost' });
  }
});

// Update an SMS cost
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const { provider, unitCost } = req.body;

  try {
    const updatedSmsCost = await SmsCost.findByIdAndUpdate(
      id,
      { provider, unitCost, updatedAt: Date.now() },
      { new: true }
    );

    if (!updatedSmsCost) {
      return res.status(404).json({ error: 'SMS cost not found' });
    }

    res.status(200).json(updatedSmsCost);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update SMS cost' });
  }
});

// Delete an SMS cost
router.delete('/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const deletedSmsCost = await SmsCost.findByIdAndDelete(id);

    if (!deletedSmsCost) {
      return res.status(404).json({ error: 'SMS cost not found' });
    }

    res.status(200).json({ message: 'SMS cost deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete SMS cost' });
  }
});

module.exports = router;