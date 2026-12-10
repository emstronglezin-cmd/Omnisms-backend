'use strict';
/**
 * OmniSMS — Annulation transactionnelle de campagne organisation.
 *
 * Garanties :
 *  - Aucun appel fournisseur ici : l'annulation ne fait que des transitions
 *    Firestore atomiques (campagne, destinataires, outbox, crédits).
 *  - Seuls les crédits *prouvés inutilisés* sont remboursés : remaining - claimed.
 *    Les allocations « claimed » (envoi remis au fournisseur, résultat ambigu)
 *    restent réservées pour réconciliation — jamais remboursées automatiquement.
 *  - Les tâches outbox encore « pending » deviennent « cancelled » : le worker
 *    ne les démarre plus. Les tâches « leased » sont laissées au worker, qui
 *    vérifie l'état de la campagne avant tout envoi et clôture en « cancelled ».
 *  - Un envoi déjà remis au fournisseur au moment de l'annulation peut
 *    aboutir : il est alors débité du « claimed » (capture idempotente sur
 *    réservation « cancelled »), jamais remboursé ni relancé.
 *  - Idempotent : campagne déjà « cancelled » → alreadyDone sans écriture.
 */
const crypto = require('crypto');
const outbox = require('./orgCampaignOutbox');

const valid = x => typeof x === 'string' && x.length > 0 && x.length <= 500 && !x.includes('/');
const fail = code => Object.assign(new Error('Campaign cancellation refused'), { code });
const digest = (...parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const MAX_RECIPIENTS = 200; // publication bornée à 150 — marge de contrôle

function reservationRefFor(db, orgId, campaignId) {
  return db.collection('org_credit_reservations').doc(digest(orgId, campaignId));
}

async function cancelCampaign(db, { orgId, campaignId, actorUid }) {
  if (!db || ![orgId, campaignId, actorUid].every(valid)) throw fail('INVALID_REFERENCE');
  const org = db.collection('organizations').doc(orgId);
  const campaign = org.collection('campaigns').doc(campaignId);
  const member = org.collection('members').doc(actorUid);
  const balance = db.collection('credit_balances').doc('org:' + orgId);
  const reservation = reservationRefFor(db, orgId, campaignId);

  // Liste bornée des destinataires (références seulement ; les données
  // faisant foi sont relues DANS la transaction).
  const snap = await campaign.collection('recipients').limit(MAX_RECIPIENTS + 1).get();
  if (snap.docs.length > MAX_RECIPIENTS) throw fail('CAMPAIGN_TOO_LARGE');
  const recipientRefs = snap.docs.filter(d => valid(d.id)).map(d => campaign.collection('recipients').doc(d.id));
  const taskRefs = recipientRefs.map(r => db.collection('org_campaign_outbox').doc(outbox.idFor(orgId, campaignId, r.id)));

  return db.runTransaction(async tx => {
    // Firestore : toutes les lectures avant la première écriture.
    const [o, m, c, b, r, ...rest] = await Promise.all([
      tx.get(org), tx.get(member), tx.get(campaign), tx.get(balance), tx.get(reservation),
      ...recipientRefs.map(x => tx.get(x)),
      ...taskRefs.map(x => tx.get(x)),
    ]);
    if (!o.exists || !m.exists || !['sender', 'admin', 'owner'].includes(m.data().role)) throw fail('FORBIDDEN');
    if (!c.exists) throw fail('CAMPAIGN_NOT_FOUND');
    const camp = c.data();
    if (camp.status === 'cancelled') return { alreadyDone: true, status: 'cancelled', cancelledRecipients: 0, refundedCredits: 0, claimedCredits: 0 };
    if (!['draft', 'sending'].includes(camp.status)) throw fail('INVALID_CAMPAIGN_STATE');

    let pos = recipientRefs.length;
    const recipients = rest.slice(0, pos);
    const tasks = rest.slice(pos);
    const now = new Date().toISOString();
    let moved = 0;

    recipients.forEach((doc, i) => {
      if (!doc.exists) return;
      const item = doc.data() || {};
      if (item.status !== 'queued') return;
      tx.update(recipientRefs[i], { status: 'cancelled', cancelledAt: now, updatedAt: now });
      const task = tasks[i];
      // Seules les tâches non démarrées sont annulées ici ; une tâche leased
      // reste au worker (il vérifie l'état campagne avant tout envoi réseau).
      if (task.exists && (task.data() || {}).status === 'pending') {
        tx.update(taskRefs[i], { status: 'cancelled', leaseOwner: null, leaseId: null, leaseUntil: 0, updatedAt: now });
      }
      moved++;
    });

    // Compteurs : queued → cancelled (les deux lectures sont faites dans la
    // même transaction : le correctif reste cohérent même si un destinataire
    // a été finalisé entre-temps).
    const counts = { ...(camp.counts || {}) };
    const queued = Number.isSafeInteger(counts.queued) ? counts.queued : 0;
    counts.queued = Math.max(0, queued - moved);
    counts.cancelled = (Number.isSafeInteger(counts.cancelled) ? counts.cancelled : 0) + moved;
    tx.update(campaign, { status: 'cancelled', cancelledAt: now, finishedAt: now, counts, updatedAt: now });

    // Crédits : remboursement du seul reste prouvé inutilisé.
    let refunded = 0, claimedCredits = 0;
    if (r.exists) {
      const res = r.data() || {};
      if (res.orgId !== orgId || res.campaignId !== campaignId) throw fail('RESERVATION_CONFLICT');
      if (res.status === 'open') {
        const remaining = Number.isSafeInteger(res.remaining) ? res.remaining : -1;
        const claimed = Number.isSafeInteger(res.claimed) ? res.claimed : -1;
        if (remaining < 0 || claimed < 0 || remaining < claimed) throw fail('RESERVATION_CONFLICT');
        claimedCredits = claimed;
        refunded = remaining - claimed;
        if (!b.exists) throw fail('RESERVATION_CONFLICT');
        const acct = b.data() || {};
        if (acct.ownerType !== 'org' || acct.ownerId !== orgId || !Number.isSafeInteger(acct.balance) || !Number.isSafeInteger(acct.reserved) || acct.reserved < refunded) throw fail('RESERVATION_CONFLICT');
        if (refunded > 0) {
          const next = acct.balance + refunded;
          tx.update(balance, { balance: next, reserved: acct.reserved - refunded, updatedAt: now });
          const entry = db.collection('credit_ledger').doc('org-' + digest('REFUND', orgId, campaignId, 'cancel'));
          tx.create(entry, { ownerType: 'org', ownerId: orgId, type: 'REFUND', delta: refunded, reference: campaignId + ':cancel', balanceAfter: next, createdAt: now });
        }
        // remaining conserve le « claimed » pour réconciliation ; la capture
        // idempotente (requireClaimed) reste possible sur réservation annulée.
        tx.update(reservation, { status: 'cancelled', remaining: claimed, refunded, updatedAt: now });
      }
      // 'closed' / 'cancelled' : rien à rembourser (déjà réglé).
    }

    return { alreadyDone: false, status: 'cancelled', cancelledRecipients: moved, refundedCredits: refunded, claimedCredits };
  });
}

module.exports = { cancelCampaign, MAX_RECIPIENTS };
