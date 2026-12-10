'use strict';
/**
 * OmniSMS — Reprise des échecs d'une campagne organisation (retry-failed).
 *
 * Périmètre strict :
 *  - Destinataires finalisés en « failed » (countedOutcome === 'failed') ;
 *  - Destinataires encore « queued » dont la tâche outbox est terminale
 *    « failed » (budget de tentatives épuisé sans finalisation).
 * Les tâches « uncertain » ne sont JAMAIS relancées (réconciliation requise).
 * Les tâches « cancelled » d'une campagne annulée ne sont pas rouvertes.
 *
 * Contrôles avant relance, dans la même transaction :
 *  - contact toujours présent, numéro inchangé (hachage préparé) ;
 *  - marqueur STOP global et opt-out contact revérifiés → pas de renvoi ;
 *  - messages préparés conservés (snapshots), jamais re-rendus.
 *
 * Crédits : le montant des destinataires relancés est re-réservé sur la
 * MÊME référence de réservation (le worker capture dessus sans changement) :
 *  - campagne « sending » : réservation ouverte → couverture vérifiée ;
 *  - campagne « failed »  : réservation fermée → réouverture + nouvelle
 *    réservation bornée (écriture comptable RESERVATION dédiée « retry »).
 * Une réservation ouverte avec des allocations « claimed » non résolues
 * refuse la relance (RECONCILIATION_REQUIRED) : ambigu ≠ remboursé/relancé.
 *
 * Toutes les lectures (y compris contacts et STOP) précèdent la première
 * écriture : contrainte de transaction Firestore respectée.
 */
const crypto = require('crypto');
const outbox = require('./orgCampaignOutbox');
const { digestPhone } = require('./orgCampaignDispatch');

const valid = x => typeof x === 'string' && x.length > 0 && x.length <= 500 && !x.includes('/');
const fail = code => Object.assign(new Error('Campaign retry refused'), { code });
const digest = (...parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const MAX_RECIPIENTS = 200; // publication bornée à 150 — marge de contrôle

async function retryFailedRecipients(db, { orgId, campaignId, actorUid }) {
  if (!db || ![orgId, campaignId, actorUid].every(valid)) throw fail('INVALID_REFERENCE');
  const org = db.collection('organizations').doc(orgId);
  const campaign = org.collection('campaigns').doc(campaignId);
  const member = org.collection('members').doc(actorUid);
  const balance = db.collection('credit_balances').doc('org:' + orgId);
  const reservation = db.collection('org_credit_reservations').doc(digest(orgId, campaignId));

  const snap = await campaign.collection('recipients').limit(MAX_RECIPIENTS + 1).get();
  if (snap.docs.length > MAX_RECIPIENTS) throw fail('CAMPAIGN_TOO_LARGE');
  const recipientRefs = snap.docs.filter(d => valid(d.id)).map(d => campaign.collection('recipients').doc(d.id));
  const taskRefs = recipientRefs.map(r => db.collection('org_campaign_outbox').doc(outbox.idFor(orgId, campaignId, r.id)));

  return db.runTransaction(async tx => {
    /* ── Phase 1 : toutes les lectures ─────────────────────── */
    const [o, m, c, b, r, ...rest] = await Promise.all([
      tx.get(org), tx.get(member), tx.get(campaign), tx.get(balance), tx.get(reservation),
      ...recipientRefs.map(x => tx.get(x)),
      ...taskRefs.map(x => tx.get(x)),
    ]);
    if (!o.exists || !m.exists || !['sender', 'admin', 'owner'].includes(m.data().role)) throw fail('FORBIDDEN');
    if (!c.exists) throw fail('CAMPAIGN_NOT_FOUND');
    const camp = c.data();
    if (!['sending', 'failed'].includes(camp.status)) throw fail('INVALID_CAMPAIGN_STATE');

    const items = rest.slice(0, recipientRefs.length).map((doc, i) => ({
      doc, task: rest[recipientRefs.length + i], recipient: recipientRefs[i], taskRef: taskRefs[i],
    }));

    // Candidats : finalisés « failed » OU coincés « queued » (tâche épuisée).
    const candidates = items.filter(({ doc, task }) => {
      if (!doc.exists) return false;
      const item = doc.data() || {};
      if (item.countedOutcome === 'failed') return true;
      return item.status === 'queued' && !item.countedOutcome && task.exists && (task.data() || {}).status === 'failed';
    });

    // Lectures contacts + marqueurs STOP des candidats (avant toute écriture).
    const contactRefs = candidates.map(({ recipient }) => org.collection('contacts').doc(recipient.id));
    const stopRefs = candidates.map(({ doc }) => {
      const hash = (doc.data() || {}).preparedPhoneHash;
      return /^[a-f0-9]{64}$/.test(hash) ? db.collection('org_phone_optouts').doc(hash) : null;
    });
    const contactStops = await Promise.all([
      ...contactRefs.map(x => tx.get(x)),
      ...stopRefs.map(x => (x ? tx.get(x) : Promise.resolve(null))),
    ]);
    const contacts = contactStops.slice(0, contactRefs.length);
    const stops = contactStops.slice(contactRefs.length);

    /* ── Phase 2 : classification, puis écritures ──────────── */
    const counts = { ...(camp.counts || {}) };
    for (const k of ['total', 'queued', 'sentApp', 'sentSms', 'delivered', 'failed', 'optedOut', 'invalid']) {
      counts[k] = Number.isSafeInteger(counts[k]) ? counts[k] : 0;
    }
    const now = new Date().toISOString();
    const resetTask = ref => tx.update(ref, { status: 'pending', attempts: 0, availableAt: Date.now(), leaseOwner: null, leaseId: null, leaseUntil: 0, updatedAt: now });

    let retried = 0, skippedOptOut = 0, skippedInvalid = 0, neededCredits = 0;

    candidates.forEach(({ doc, task, recipient, taskRef }, i) => {
      const item = doc.data() || {};
      const isFinalFailed = item.countedOutcome === 'failed';
      const isStuckQueued = !isFinalFailed; // filtré ci-dessus : queued + tâche failed

      if (isStuckQueued) {
        // Jamais envoyé (aucune finalisation) : crédits toujours réservés,
        // compteurs inchangés — simple réouverture de la tâche outbox.
        resetTask(taskRef);
        retried++;
        return;
      }

      // Finalisé « failed » : revérifier contact + STOP avant toute relance.
      const hash = item.preparedPhoneHash;
      const segments = item.preparedSegments;
      let skip = null;
      if (!/^[a-f0-9]{64}$/.test(hash) || !Number.isSafeInteger(segments) || segments < 1) skip = 'skipped_invalid';
      if (!skip) {
        const contact = contacts[i];
        if (!contact.exists) skip = 'skipped_invalid';
        else {
          const p = contact.data() || {};
          if (typeof p.phoneE164 !== 'string' || digestPhone(p.phoneE164) !== hash) skip = 'skipped_invalid';
          else if (p.optedOut === true) skip = 'skipped_optout';
        }
      }
      if (!skip) {
        const stop = stops[i];
        if (stop && stop.exists && (stop.data() || {}).optedOut === true) skip = 'skipped_optout';
      }
      if (skip) {
        const counter = skip === 'skipped_optout' ? 'optedOut' : 'invalid';
        if (counts.failed < 1) throw fail('INVALID_COUNTERS');
        counts.failed -= 1;
        counts[counter] += 1;
        tx.update(recipient, { status: skip, countedOutcome: skip, countedAt: now, updatedAt: now });
        if (task.exists && ['failed', 'pending'].includes((task.data() || {}).status)) {
          tx.update(taskRef, { status: 'cancelled', leaseOwner: null, leaseId: null, leaseUntil: 0, updatedAt: now });
        }
        if (skip === 'skipped_optout') skippedOptOut++; else skippedInvalid++;
        return;
      }

      // Relance effective du destinataire finalisé en échec.
      if (counts.failed < 1) throw fail('INVALID_COUNTERS');
      counts.failed -= 1;
      counts.queued += 1;
      neededCredits += segments;
      tx.update(recipient, { status: 'queued', dispatchState: null, countedOutcome: null, countedAt: null, updatedAt: now });
      resetTask(taskRef);
      retried++;
    });

    /* ── Phase 3 : couverture / réservation des crédits ────── */
    let reserved = 0;
    if (neededCredits > 0) {
      if (!r.exists) throw fail('RESERVATION_CONFLICT');
      const res = r.data() || {};
      if (res.orgId !== orgId || res.campaignId !== campaignId) throw fail('RESERVATION_CONFLICT');
      if (res.status === 'open') {
        const remaining = Number.isSafeInteger(res.remaining) ? res.remaining : -1;
        const claimed = Number.isSafeInteger(res.claimed) ? res.claimed : -1;
        if (remaining < 0 || claimed < 0) throw fail('RESERVATION_CONFLICT');
        if (claimed > 0) throw fail('RECONCILIATION_REQUIRED');
        if (remaining < neededCredits) throw fail('INSUFFICIENT_CREDITS');
      } else if (res.status === 'closed') {
        if (!b.exists) throw fail('RESERVATION_CONFLICT');
        const acct = b.data() || {};
        if (acct.ownerType !== 'org' || acct.ownerId !== orgId || !Number.isSafeInteger(acct.balance) || !Number.isSafeInteger(acct.reserved) || acct.balance < neededCredits) throw fail('INSUFFICIENT_CREDITS');
        const next = acct.balance - neededCredits;
        const retryCount = (Number.isSafeInteger(camp.retryCount) ? camp.retryCount : 0) + 1;
        tx.update(balance, { balance: next, reserved: acct.reserved + neededCredits, updatedAt: now });
        tx.update(reservation, { status: 'open', remaining: neededCredits, claimed: 0, refunded: 0, retryOf: retryCount, updatedAt: now });
        const entry = db.collection('credit_ledger').doc('org-' + digest('RESERVATION', orgId, campaignId, 'retry-' + retryCount));
        tx.create(entry, { ownerType: 'org', ownerId: orgId, type: 'RESERVATION', delta: -neededCredits, reference: campaignId + ':retry-' + retryCount, balanceAfter: next, createdAt: now });
        reserved = neededCredits;
      } else {
        throw fail('RESERVATION_CONFLICT');
      }
    }

    /* ── Phase 4 : transition campagne ─────────────────────── */
    if (retried > 0) {
      tx.update(campaign, {
        status: 'sending', finishedAt: null,
        counts, retryCount: (Number.isSafeInteger(camp.retryCount) ? camp.retryCount : 0) + 1, updatedAt: now,
      });
    }

    return { ok: true, retried, skippedOptOut, skippedInvalid, reservedCredits: reserved };
  });
}

module.exports = { retryFailedRecipients, MAX_RECIPIENTS };
