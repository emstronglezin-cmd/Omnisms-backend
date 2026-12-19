'use strict';
/**
 * OmniSMS — Routes « mot de passe oublié » (montées sous /api/auth).
 *
 *   POST /api/auth/password/forgot  { phone }              → code par SMS (réponse neutre)
 *   POST /api/auth/password/reset   { phone, code, newPassword } → nouveau mot de passe
 *
 * Publiques (l'utilisateur n'a pas de session) mais :
 *   - rate limit global /api/auth (authLimiter) + limites par numéro/IP (rateStore) ;
 *   - réponses neutres pour les numéros sans compte (aucune énumération) ;
 *   - le transporteur SMS est le même que l'OTP d'inscription (fail-closed).
 */
const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');
const { requestPasswordReset, confirmPasswordReset } = require('../services/passwordResetService');
const { logger } = require('../middleware/logger');

function handleValidation(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error : 'Données invalides.',
      code  : 'VALIDATION_ERROR',
      fields: errors.array().map(e => ({ field: e.path, msg: e.msg })),
    });
  }
  return null;
}

router.post('/password/forgot', [
  body('phone').isString().trim().notEmpty().withMessage('Numéro de téléphone requis.'),
], async (req, res) => {
  if (handleValidation(req, res)) return;
  try {
    const result = await requestPasswordReset(req.body.phone, { ip: req.ip || null });
    const status = Number.isSafeInteger(result.status) ? result.status : (result.success ? 200 : 503);
    return res.status(status).json(result.success
      ? { success: true, message: result.message, ...(result.cooldown ? { cooldown: result.cooldown } : {}) }
      : { success: false, error: result.message, code: result.code || 'RESET_REQUEST_FAILED', ...(result.cooldown ? { cooldown: result.cooldown } : {}) });
  } catch (err) {
    logger.error('[PwReset] Demande impossible', { error: err.message });
    return res.status(503).json({ success: false, error: 'Service indisponible. Réessayez plus tard.', code: 'RESET_UNAVAILABLE' });
  }
});

router.post('/password/reset', [
  body('phone').isString().trim().notEmpty().withMessage('Numéro de téléphone requis.'),
  body('code').isString().trim().matches(/^\d{6}$/).withMessage('Code à 6 chiffres requis.'),
  body('newPassword').isString().isLength({ min: 8, max: 128 }).withMessage('Le mot de passe doit contenir entre 8 et 128 caractères.'),
], async (req, res) => {
  if (handleValidation(req, res)) return;
  try {
    const result = await confirmPasswordReset(req.body.phone, req.body.code, req.body.newPassword);
    const status = Number.isSafeInteger(result.status) ? result.status : (result.success ? 200 : 400);
    return res.status(status).json(result.success
      ? { success: true, message: result.message }
      : { success: false, error: result.message, code: result.code || 'RESET_FAILED', ...(result.triesRemaining !== undefined ? { triesRemaining: result.triesRemaining } : {}) });
  } catch (err) {
    logger.error('[PwReset] Confirmation impossible', { error: err.message });
    return res.status(503).json({ success: false, error: 'Service indisponible. Réessayez plus tard.', code: 'RESET_UNAVAILABLE' });
  }
});

module.exports = router;
