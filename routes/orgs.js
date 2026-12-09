'use strict';

// Routes autonomes, non montées tant que la couche organisation est incomplète.
const express = require('express');
const { body, validationResult } = require('express-validator');
const db = require('../config/firebase');
const auth = require('../middleware/firebaseAuth');
const requireOrgRole = require('../middleware/requireOrgRole');
const { logger } = require('../middleware/logger');
const router = express.Router();
const types = ['school', 'association', 'worship', 'business', 'ngo', 'other'];
const policies = ['app_then_sms', 'sms_only', 'app_only'];
const validate = (req, res, next) => validationResult(req).isEmpty() ? next() : res.status(400).json({ code: 'INVALID_INPUT', message: 'Données invalides.' });
const settingsValidation = [
  body('settings').optional().isObject({ strict: true }),
  body('settings.senderName').optional().isString().isLength({ min: 1, max: 80 }),
  body('settings.defaultChannelPolicy').optional().isIn(policies),
  body('settings.timezone').optional().isString().isLength({ min: 1, max: 100 }).custom(v => { try { Intl.DateTimeFormat('fr', { timeZone: v }); return true; } catch (_) { return false; } }),
];
const fail = (res, err) => { logger.error('[Org] Opération impossible', { error: err.message }); return res.status(503).json({ code:'ORG_UNAVAILABLE', message:'Service indisponible.' }); };
router.use(auth);

router.post('/', [body('name').isString().trim().isLength({min:1,max:200}), body('type').isIn(types), ...settingsValidation], validate, async (req, res) => {
  try {
    const ref = db.collection('organizations').doc();
    const member = ref.collection('members').doc(req.user.uid);
    const now = new Date().toISOString();
    const supplied = req.body.settings || {};
    const organization = { name:req.body.name, type:req.body.type, ownerUid:req.user.uid, createdAt:now, plan:'free',
      settings:{ senderName:supplied.senderName || req.body.name, defaultChannelPolicy:supplied.defaultChannelPolicy || 'app_then_sms', timezone:supplied.timezone || 'UTC' }, stats:{} };
    await db.runTransaction(async tx => {
      tx.create(ref, organization);
      tx.create(member, { uid:req.user.uid, orgId:ref.id, role:'owner', invitedBy:req.user.uid, joinedAt:now, phoneE164:req.user.phone || null });
    });
    return res.status(201).json({ id:ref.id, ...organization });
  } catch (err) { return fail(res, err); }
});

router.get('/', async (req, res) => {
  try {
    const n = Number(req.query.limit || 50);
    if (!Number.isInteger(n) || n < 1 || n > 100) return res.status(400).json({code:'INVALID_INPUT',message:'Limite invalide.'});
    let query = db.collectionGroup('members').where('uid','==',req.user.uid).orderBy('orgId').limit(n + 1);
    if (req.query.cursor) query = query.startAfter(String(req.query.cursor));
    const snap = await query.get();
    const rows = snap.docs.slice(0,n);
    const docs = await Promise.all(rows.map(m => m.ref.parent.parent.get()));
    const items = docs.filter(d => d.exists).map(d => ({id:d.id,...d.data()}));
    const last = rows.length ? rows[rows.length-1].data().orgId : null;
    return res.json({items,nextCursor:snap.docs.length > n ? last : null});
  } catch (err) { return fail(res, err); }
});

router.get('/:orgId', requireOrgRole(['sender']), (req, res) => {
  const { role, ...org } = req.org;
  return res.json(org);
});
router.patch('/:orgId', requireOrgRole(['admin']), [body('name').optional().isString().trim().isLength({min:1,max:200}), body('type').optional().isIn(types), ...settingsValidation], validate, async (req, res) => {
  try {
    const patch = {};
    if (req.body.name !== undefined) patch.name = req.body.name;
    if (req.body.type !== undefined) patch.type = req.body.type;
    if (req.body.settings) for (const k of ['senderName','defaultChannelPolicy','timezone']) if (req.body.settings[k] !== undefined) patch[`settings.${k}`] = req.body.settings[k];
    if (Object.keys(patch).length) await req.orgRef.update(patch);
    const snap = await req.orgRef.get();
    return res.json({ id:snap.id,...snap.data() });
  } catch (err) { return fail(res, err); }
});
module.exports = router;
