'use strict';
/**
 * OmniSMS — Protection du compte propriétaire d'organisation.
 *
 * La suppression de compte (conformité Play) ne doit jamais orpheliner une
 * organisation :
 *  - un utilisateur PROPRIÉTAIRE (role 'owner' + organizations.ownerUid) ne
 *    peut supprimer son compte qu'après avoir transféré la propriété à un
 *    autre membre existant → la suppression est refusée (409) avec la liste
 *    des organisations concernées pour guider l'app ;
 *  - un membre non propriétaire peut supprimer son compte : ses documents de
 *    membership sont retirés (best-effort) pour que les autres membres ne
 *    voient plus un compte supprimé dans l'organisation ;
 *  - les données des AUTRES membres ne sont jamais touchées.
 */
const { logger } = require('../middleware/logger');

const MAX_OWNED = 20;       // borne de réponse (l'app affiche les N premières)
const MAX_MEMBERSHIPS = 100; // borne de nettoyage par suppression

function assertUid(uid) {
  if (typeof uid !== 'string' || uid.length === 0 || uid.length > 500 || uid.includes('/')) {
    throw Object.assign(new Error('Invalid uid'), { code: 'INVALID_REFERENCE' });
  }
}

/** Organisations dont l'utilisateur est propriétaire effectif (double
 *  vérification : membre 'owner' ET organizations.ownerUid === uid). */
async function listOwnedOrganizations(db, uid, { limit = MAX_OWNED } = {}) {
  assertUid(uid);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Object.assign(new Error('Invalid limit'), { code: 'INVALID_REFERENCE' });
  const snap = await db.collectionGroup('members').where('uid', '==', uid).limit(200).get();
  const owned = [];
  for (const doc of snap.docs) {
    const data = doc.data() || {};
    // Défense en profondeur : ne jamais considérer au-delà de l'utilisateur visé.
    if (data.uid !== uid) continue;
    if (data.role !== 'owner') continue;
    const orgRef = doc.ref && doc.ref.parent && doc.ref.parent.parent;
    if (!orgRef) continue;
    const org = await orgRef.get();
    if (org.exists && (org.data() || {}).ownerUid === uid) {
      owned.push({ orgId: org.id, name: String((org.data() || {}).name || 'Organisation').slice(0, 200) });
      if (owned.length >= limit) break;
    }
  }
  return owned;
}

/** Retire les documents de membership d'un compte supprimé (jamais owner
 *  effectif — l'appelant doit avoir refusé ce cas). Best-effort borné. */
async function removeMemberships(db, uid) {
  assertUid(uid);
  const snap = await db.collectionGroup('members').where('uid', '==', uid).limit(MAX_MEMBERSHIPS).get();
  let removed = 0;
  for (const doc of snap.docs) {
    try {
      const data = doc.data() || {};
      // Défense en profondeur : ne jamais supprimer au-delà de l'utilisateur visé.
      if (data.uid !== uid) continue;
      if (data.role === 'owner') {
        const orgRef = doc.ref && doc.ref.parent && doc.ref.parent.parent;
        const org = orgRef ? await orgRef.get() : null;
        if (org && org.exists && (org.data() || {}).ownerUid === uid) continue; // jamais orpheliner
      }
      await doc.ref.delete();
      removed++;
    } catch (err) {
      logger.warn('[OrgGuard] Membership non retirée', { error: err.message });
    }
  }
  return removed;
}

module.exports = { listOwnedOrganizations, removeMemberships, MAX_OWNED, MAX_MEMBERSHIPS };
