'use strict';

const db = require('../config/firebase');
const { logger } = require('./logger');
const RANK = Object.freeze({ sender: 1, admin: 2, owner: 3 });

/** Require authentication first. The minimum role in roles is the threshold. */
function requireOrgRole(roles) {
  if (!Array.isArray(roles) || !roles.length || roles.some(r => !RANK[r])) {
    throw new TypeError('requireOrgRole requires valid roles');
  }
  const minimum = Math.min(...roles.map(r => RANK[r]));
  return async (req, res, next) => {
    if (!req.user?.uid) return res.status(401).json({ code: 'UNAUTHENTICATED', message: 'Authentification requise.' });
    const orgId = req.params.orgId;
    if (!orgId || orgId.includes('/')) return res.status(400).json({ code: 'INVALID_ORGANIZATION', message: 'Organisation invalide.' });
    try {
      const orgRef = db.collection('organizations').doc(orgId);
      const [org, member] = await Promise.all([orgRef.get(), orgRef.collection('members').doc(req.user.uid).get()]);
      // Do not reveal existence of organizations to non-members.
      if (!org.exists || !member.exists) return res.status(404).json({ code: 'ORG_NOT_FOUND', message: 'Organisation introuvable.' });
      const role = member.data()?.role;
      if (!RANK[role] || RANK[role] < minimum) return res.status(403).json({ code: 'INSUFFICIENT_ORG_ROLE', message: 'Rôle insuffisant.' });
      // Organisation désactivée par l'administration : ses propres routes
      // refusent (403) — les conversations personnelles des membres restent OK.
      if (org.data()?.disabled === true) return res.status(403).json({ code: 'ORGANIZATION_DISABLED', message: 'Organisation désactivée.' });
      req.org = { ...org.data(), id: org.id, role };
      req.orgRef = orgRef;
      return next();
    } catch (err) {
      logger.error('[Org] Lecture des autorisations impossible', { error: err.message });
      return res.status(503).json({ code: 'ORG_AUTH_UNAVAILABLE', message: 'Autorisation indisponible.' });
    }
  };
}
module.exports = requireOrgRole;
