'use strict';
/** Composition isolated for integration testing. Not mounted in server.js.
 * Organization SMS/payment execution stays explicitly unavailable until the
 * end-to-end worker, STOP, accounting and provider reconciliation are ready.
 */
const express = require('express');
const auth = require('../middleware/firebaseAuth');
const router = express.Router();
router.use(auth);
router.use('/:orgId/contacts', require('./orgContacts'));
router.use('/:orgId/lists', require('./orgLists'));
router.use('/:orgId/templates', require('./orgTemplates'));
router.use('/:orgId/campaigns', require('./orgCampaigns'));
router.use('/:orgId/credits', require('./orgCredits'));
router.use('/:orgId/stats', require('./orgStats'));
router.use('/', require('./orgs'));
module.exports = router;
