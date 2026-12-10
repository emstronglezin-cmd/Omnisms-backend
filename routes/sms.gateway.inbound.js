'use strict';
/**
 * OmniSMS — Webhook passerelle (SMS Entrants)
 *
 * Fournisseur ACTUEL : SMSGate (« SMS Gateway for Android », téléphone passerelle).
 * LEGACY : INfiniReach (https://api.infinireach.io) a été RETIRÉ du projet —
 * aucune variable INFINIREACH_* n'est plus lue ; le FORMAT de webhook historique
 * est conservé (publié par l'app de la passerelle).
 * Transport   : INfiniReach → Samsung Z Fold2 → SIM → réseau SMS (et retour)
 *
 * Route principale :
 *   POST /api/webhooks/sms-gateway/inbound
 *
 * Configuration dans l'app INfiniReach sur Z Fold2 :
 *   URL webhook : https://omnisms-backend.onrender.com/api/webhooks/sms-gateway/inbound
 *   Events      : message.inbound (+ message.delivered, message.failed optionnel)
 *
 * Workflow complet SMS entrant via INfiniReach Z Fold2 :
 *
 *   Utilisateur externe
 *     ↓ SMS
 *   SIM Z Fold2
 *     ↓ capture
 *   App INfiniReach (Z Fold2)
 *     ↓ POST webhook ici
 *   Backend OmniSMS
 *     ↓ validateWebhookSignature (HMAC si INFINIREACH_WEBHOOK_SECRET configuré)
 *     ↓ Déduplication (Redis SETNX ou Map mémoire) — clé = data.messageId
 *     ↓ normalizePhone(data.from) → E.164
 *     ↓ Protocole # : si message commence par "#NUMERO " → resolveUserByPhone(target)
 *     ↓ Sinon : findExternalConvByPhone(from) → ownerUid depuis external_conversations
 *     ↓ getOrCreateExternalConv(db, ownerUid, from, null, recipientNumber)
 *     ↓ db.collection('messages').add({ channel: 'sms', direction: 'inbound' })
 *     ↓ emitToUser(ownerUid, 'message:receive', payload)
 *     ↓ Si ownerUid offline → message en Firestore, récupéré à la reconnexion
 *
 * Format du webhook INfiniReach (event message.inbound) :
 *   {
 *     "event"     : "message.inbound",
 *     "timestamp" : "2024-06-22T15:46:11.000Z",
 *     "data"      : {
 *       "messageId" : "ir-msg-abc123",         ← ID unique du message (dédup)
 *       "direction" : "inbound",
 *       "from"      : "+22670000000",           ← numéro expéditeur
 *       "to"        : "+22600000000",           ← numéro SIM Z Fold2
 *       "body"      : "Bonjour Emmanuel !",     ← contenu SMS
 *       "deviceId"  : "zfold2-device-xxx",
 *       "timestamp" : "2024-06-22T15:46:11.000Z",
 *       "status"    : "delivered"
 *     }
 *   }
 *
 * Événements DLR (statuts sortants) :
 *   message.sent, message.delivered, message.failed
 *
 * Signature HMAC (optionnelle, premier test sans secret) :
 *   INFINIREACH_WEBHOOK_SECRET non configuré → mode permissif (accepte tout)
 *   INFINIREACH_WEBHOOK_SECRET configuré     → HMAC-SHA256 via validateWebhookSignature()
 *
 * Événements gérés :
 *   message.inbound   → SMS entrant (traitement complet)
 *   message.sent      → Accusé envoi (update Firestore)
 *   message.delivered → Accusé livraison (update Firestore)
 *   message.failed    → SMS échoué (update Firestore)
 *
 * IMPORTANT : Route Infobip conservée et indépendante :
 *   POST /api/webhooks/infobip/inbound  ← reste actif en standby
 */

const express = require('express');
const router  = express.Router();

const { logger }              = require('../middleware/logger');
const { normalizePhone }      = require('../services/phoneNormalizer');
const { resolveUserByPhone, resolveUserByUid, resolveUserByUsername, normalizeUsername } = require('../services/userResolver');
// SESSION 13 — helpers #username partagés (mêmes règles que POST /api/messages/send).
// Repli local si un module userResolver partiel est injecté (ex. mocks de tests).
const _userResolverS13 = require('../services/userResolver');
const cleanIdentifierInput = typeof _userResolverS13.cleanIdentifierInput === 'function'
  ? _userResolverS13.cleanIdentifierInput
  : (s) => (s === null || s === undefined ? '' : String(s).trim());
const isPhoneLikeIdentifier = typeof _userResolverS13.isPhoneLikeIdentifier === 'function'
  ? _userResolverS13.isPhoneLikeIdentifier
  : (s) => /^\+?[\d\s\-().]{6,24}$/.test(String(s || '').trim()) && String(s || '').replace(/\D/g, '').length >= 6;
const {
  findExternalConvByPhone,
  getOrCreateExternalConv,
  makeExternalConvId,
  updateExternalConvLastMessage,
} = require('../services/messageRouter');

/* ── Lazy imports ────────────────────────────────────────────── */
function getDb() {
  try {
    const db = require('../config/firebase');
    if (db._stub) return null;
    return db;
  } catch (_) { return null; }
}

function getEmitToUser() {
  try { return require('../services/socketService').emitToUser; } catch (_) { return () => {}; }
}

function getIO() {
  try { return require('../services/socketService').getIO(); } catch (_) { return null; }
}

function getRedis() {
  try { return require('../services/redis'); } catch (_) { return null; }
}

function getSmsGateway() {
  try { return require('../services/smsGateway'); } catch (_) { return null; }
}

/* ── Déduplication des webhooks entrants ───────────────────── */
/**
 * Vérifie et marque un ID de message INfiniReach comme traité.
 * Utilise data.messageId comme clé principale.
 *
 * INfiniReach peut réessayer plusieurs fois si le webhook échoue.
 * Sans déduplication, le même SMS peut être inséré plusieurs fois.
 *
 * Stratégie :
 *  1. Redis SETNX avec TTL 24h (si Redis disponible)
 *  2. Fallback mémoire (Map) si Redis absent
 */
const _dedupGatewayStore = new Map();

async function isAlreadyProcessed(eventId) {
  if (!eventId) return false;
  const key = `omnisms:gateway:dedup:${eventId}`;

  const redis = getRedis();
  if (redis) {
    try {
      const set = await redis.setnx(key, '1');
      if (set === 1) {
        await redis.expire(key, 86400).catch(() => {});
        return false; // nouveau
      }
      return true; // doublon
    } catch (_) {
      // Redis error → fallback mémoire
    }
  }

  if (_dedupGatewayStore.has(eventId)) return true;
  _dedupGatewayStore.set(eventId, Date.now());
  // Nettoyage des entrées > 24h
  if (_dedupGatewayStore.size > 50000) {
    const cutoff = Date.now() - 86400000;
    for (const [k, ts] of _dedupGatewayStore) {
      if (ts < cutoff) _dedupGatewayStore.delete(k);
    }
  }
  return false;
}

/* ── Parsing du préfixe # ──────────────────────────────────── */
/**
 * Protocole # : premier SMS peut commencer par "#CIBLE message"
 * pour indiquer le destinataire OmniSMS.
 *
 * Deux formats acceptés :
 *   #NUMERO  message → ex: #+22670123456 Bonjour
 *   #username message → ex: #petit-test Bonjour
 *
 * Retourne :
 *   { targetPhone, cleanText }    si NUMERO (résolution directe)
 *   { targetUsername, cleanText } si username (résolution async via resolveUserByUsername)
 *
 * Règles username :
 *   - Commence par une lettre ou un chiffre (pas par +)
 *   - Contient lettres, chiffres, tirets et underscores
 *   - Longueur 2–50 caractères
 *   - Pas uniquement des chiffres (pour distinguer d'un numéro court)
 */
function parseHashPrefix(text) {
  if (!text || typeof text !== 'string') return null;
  // SESSION 13 : normaliser UNIQUEMENT le premier mot (＃ → #, tirets Unicode des
  // claviers mobiles → '-', caractères invisibles). Le corps du message est intact.
  const trimmed = normalizeHashToken(text.trim());

  // ── Cas 1 : numéro de téléphone (#NUMERO message ou #+NUMERO message)
  const phoneMatch = trimmed.match(/^#?\s*(\+?[\d]{6,15})\s+([\s\S]+)$/);
  if (phoneMatch) {
    const rawPhone  = phoneMatch[1];
    const cleanText = phoneMatch[2].trim();
    const e164      = normalizePhone(rawPhone);
    if (!e164 || !cleanText) return null;
    const parsed = { targetPhone: e164, cleanText };
    // SESSION 13 (U7) : "#123456 msg" peut aussi désigner un username purement
    // numérique. Le téléphone reste PRIORITAIRE : fallbackUsername n'est utilisé
    // que si aucun compte OmniSMS ne correspond au numéro.
    if (trimmed.startsWith('#') && /^\d+$/.test(rawPhone)) {
      parsed.fallbackUsername = normalizeUsername(rawPhone);
    }
    return parsed;
  }

  // ── Cas 2 : username (#username message)
  // Format : #username<espace>message
  // username = [a-zA-Z0-9][a-zA-Z0-9_-]{1,49}  (pas uniquement des chiffres)
  const usernameMatch = trimmed.match(/^#\s*([a-zA-Z0-9][a-zA-Z0-9_-]{1,49})\s+([\s\S]+)$/);
  if (usernameMatch) {
    const rawUsername = usernameMatch[1];
    const cleanText   = usernameMatch[2].trim();
    // Chaînes purement numériques : ≥ 6 chiffres = numéro (cas 1) ; 2–5 chiffres
    // → examinées par le cas 3 (username numérique court, jamais un numéro).
    if (!/^\d+$/.test(rawUsername)) {
      const normalized = normalizeUsername(rawUsername);
      if (!normalized || !cleanText) return null;
      return { targetUsername: normalized, cleanText };
    }
  }

  // ── Cas 3 (SESSION 13) : username au charset complet de l'inscription
  // (routes/auth.js : [a-zA-Z0-9_.-], 2–50) — ex : "#jean.dupont Salut",
  // "#@petit-test Bonjour", "#_moi Coucou", "#12345 Salut".
  const extendedMatch = trimmed.match(/^#\s*@?\s*([a-zA-Z0-9_.-]{2,50})\s+([\s\S]+)$/);
  if (extendedMatch) {
    const rawUsername = extendedMatch[1];
    const cleanText   = extendedMatch[2].trim();
    if (isPhoneLikeIdentifier(rawUsername)) return null; // un numéro n'est jamais un username
    const normalized = normalizeUsername(rawUsername);
    if (!normalized || !cleanText) return null;
    return { targetUsername: normalized, cleanText };
  }

  return null;
}

/**
 * SESSION 13 — Normalise le premier mot d'un SMS (le préfixe #cible) sans
 * toucher au reste du texte.
 */
function normalizeHashToken(text) {
  const m = text.match(/^(\S+)([\s\S]*)$/);
  if (!m) return text;
  return cleanIdentifierInput(m[1]) + m[2];
}

/* ── Mise à jour statut livraison ───────────────────────────── */
/**
 * Traite les événements message.sent, message.delivered, message.failed.
 * Met à jour le statut dans Firestore (messages + external_conversations).
 *
 * INfiniReach DLR payload:
 *   {
 *     "event": "message.delivered",
 *     "data": {
 *       "messageId": "ir-xxx",     ← ID gateway (correspond à externalId=omnisms-{firestoreId})
 *       "status": "delivered",
 *       ...
 *     }
 *   }
 */
async function updateDeliveryStatus(event, data, db) {
  if (!db) return;

  // data.messageId = ID INfiniReach du message sortant
  // Lors de l'envoi, on a positionné externalId = "omnisms-{firestoreId}"
  // INfiniReach renvoie cet externalId dans les DLR events
  const gwMessageId = data?.messageId || data?.externalId;
  if (!gwMessageId) return;

  const statusMap = {
    'message.sent'      : 'sent',
    'message.delivered' : 'delivered',
    'message.failed'    : 'failed',
  };
  const newStatus = statusMap[event];
  if (!newStatus) return;

  try {
    // Chercher le message par smsMessageId (= gatewayMessageId retourné au moment de l'envoi)
    const snap = await db.collection('messages')
      .where('smsMessageId', '==', gwMessageId)
      .limit(1)
      .get();

    if (!snap.empty) {
      const updateData = {
        status   : newStatus,
        updatedAt: new Date().toISOString(),
      };
      if (event === 'message.failed')    updateData.smsError   = data?.reason || data?.error || 'unknown';
      if (event === 'message.delivered') updateData.deliveredAt = data?.deliveredAt || data?.timestamp || null;
      if (event === 'message.sent')      updateData.sentAt      = data?.sentAt     || data?.timestamp || null;

      await snap.docs[0].ref.update(updateData);

      if (newStatus === 'delivered') logger.info('[SMSGATE] SMS delivery confirmed', { gwMessageId: String(gwMessageId).slice(0, 12), docId: snap.docs[0].id });
      if (newStatus === 'failed') logger.warn('[SMSGATE] SMS failed (accusé passerelle)', { gwMessageId: String(gwMessageId).slice(0, 12), docId: snap.docs[0].id });
      logger.info('[INfiniReach/DLR] Statut message mis à jour', {
        gwMessageId,
        event,
        newStatus,
        docId: snap.docs[0].id,
      });
    } else {
      logger.debug('[INfiniReach/DLR] Message non trouvé par smsMessageId', { gwMessageId });
    }
  } catch (err) {
    logger.warn('[INfiniReach/DLR] Update failed', { error: err.message, gwMessageId });
  }

  // Émettre l'événement Socket.IO pour les clients connectés
  const io = getIO();
  if (io) {
    io.emit('sms:delivery', {
      messageId : gwMessageId,
      status    : newStatus,
      event,
      provider  : 'sms_gateway',
      timestamp : new Date().toISOString(),
    });
  }

  logger.info('[INfiniReach] status:' + newStatus, {
    gwMessageId,
    event,
  });
}

/* ── Traitement SMS entrant (message.inbound) ───────────────── */
/**
 * Mappe le payload INfiniReach vers le format interne OmniSMS.
 *
 * INfiniReach payload (body.data.*) :
 *   data.messageId  → clé déduplication principale
 *   data.from       → expéditeur (E.164)
 *   data.to         → destinataire = numéro SIM Z Fold2
 *   data.body       → texte du SMS
 *   data.deviceId   → ID device INfiniReach
 *   data.timestamp  → horodatage réception
 *   data.status     → statut INfiniReach (ex: "delivered")
 */
async function processSmsReceived(webhookBody) {
  const db      = getDb();
  const emitFn  = getEmitToUser();
  const io      = getIO();

  const event    = webhookBody?.event;
  const data     = webhookBody?.data || {};

  // ── Extraction des champs INfiniReach ───────────────────────
  const {
    messageId : gwMessageId,   // ID unique INfiniReach — clé de déduplication
    from      : senderRaw,     // numéro expéditeur
    to        : recipientRaw,  // numéro SIM Z Fold2
    body      : textRaw,       // contenu SMS
    deviceId,                  // device ID INfiniReach
    timestamp : receivedAt,    // horodatage
    status    : msgStatus,     // statut INfiniReach
    direction,                 // "inbound"
  } = data;

  // ─────────────────────────────────────────────────────────────
  // ANTI-BOUCLE GATEWAY — FIX Session10
  // ─────────────────────────────────────────────────────────────
  // Problème observé : le numéro de la SIM InfiniReach (+22675...) est aussi
  // enregistré comme compte OmniSMS de test.
  //
  // Scénario boucle :
  //   SMS entrant : from=67..., to=75... (SIM gateway)
  //   Backend → resolve to=75... → ownerUid OK
  //   ownerUid offline → SMS fallback vers recipientE164 (= to = 75...)
  //   InfiniReach reçoit le SMS → déclenche webhook → boucle infinie
  //
  // Règle : si from == to (le gateway se parle à lui-même), ignorer.
  //         La protection fallback (ne pas renvoyer vers le gateway) est
  //         appliquée séparément à l'étape 4.
  //
  // NB : On ne bloque PAS les SMS légitimes d'un utilisateur externe (67...)
  //      vers le gateway (75...) — seul le cas from==to est bloqué ici.
  const fromRawNorm   = senderRaw   ? normalizePhone(senderRaw)   || senderRaw   : '';
  const toRawNorm     = recipientRaw ? normalizePhone(recipientRaw) || recipientRaw : '';
  // Var générique (anti-boucle) ; ancien nom toléré en transition (simple
  // numéro SIM passerelle — PAS une configuration fournisseur).
  const gatewayNumber = (process.env.SMS_GATEWAY_DEVICE_NUMBER || process.env.INFINIREACH_FROM_NUMBER || '').trim();

  if (fromRawNorm && toRawNorm && fromRawNorm === toRawNorm) {
    logger.warn('[INfiniReach] ANTI-BOUCLE — from == to → message ignoré (auto-envoi gateway)', {
      from: fromRawNorm.replace(/\d{4}$/, '****'),
      to  : toRawNorm.replace(/\d{4}$/, '****'),
    });
    return;
  }

  // ── Déduplication ────────────────────────────────────────────
  // Utiliser data.messageId comme clé principale (recommandé INfiniReach)
  const dedupKey = gwMessageId;
  if (dedupKey) {
    const duplicate = await isAlreadyProcessed(dedupKey);
    if (duplicate) {
      logger.info('[INfiniReach] webhook:duplicate', {
        messageId : dedupKey,
        sender    : senderRaw ? senderRaw.replace(/\d{4}$/, '****') : null,
      });
      return;
    }
  }

  if (textRaw === undefined || textRaw === null) {
    logger.debug('[INfiniReach] webhook:received Événement sans texte', {
      event,
      keys: Object.keys(data),
    });
    return;
  }

  // Registre du pool de passerelles : chaque webhook entrant portant un
  // deviceId rafraîchit le heartbeat de l'appareil (upsert inoffensif).
  if (deviceId) {
    try { require('../services/gatewayPool').recordHeartbeat(getDb(), deviceId, { fromNumber: recipientE164 }); } catch (_) {}
  }

  const fromE164      = normalizePhone(senderRaw)    || senderRaw    || '';
  const recipientE164 = normalizePhone(recipientRaw) || recipientRaw || null;

  logger.info('[INfiniReach] webhook:inbound', {
    from      : fromE164.replace(/\d{4}$/, '****'),
    to        : recipientE164 ? recipientE164.replace(/\d{4}$/, '****') : null,
    textLength: String(textRaw).length,
    messageId : gwMessageId,
    deviceId,
    receivedAt,
    direction,
  });

  // ─────────────────────────────────────────────────────────────
  // ÉTAPE 0 — Crédits & recharges (CREDITS_ENABLED=true uniquement) :
  //   a) SMS Orange Money (expéditeur whitelisté) → rapprochement paiement
  //   b) commandes SOLDE / PACKS / RECHARGE / PAYE / AIDE → réponse 1 segment
  // Interception AVANT le traitement en message normal ; en cas d'erreur du
  // module, le message continue son traitement historique.
  // ─────────────────────────────────────────────────────────────
  try {
    const billing = require('../services/creditBilling');
    if (billing.isCreditsEnabled()) {
      const omParser    = require('../services/orangeMoneyParser');
      const recharge    = require('../services/rechargeService');
      const gwForReplies = getSmsGateway();
      const sendSystemReply = async (to, text) => {
        try { if (gwForReplies && gwForReplies.isConfigured()) await gwForReplies.sendSMS({ to, text }); } catch (_) {}
      };

      const parsedOm = omParser.parseOmConfirmation({ senderId: senderRaw, body: String(textRaw || ''), receivedAt });
      if (parsedOm && (parsedOm.ok || parsedOm.reason === 'PARSE_FAILED')) {
        const result = await recharge.handleOmPayment({ db, parsed: parsedOm, notifyReply: sendSystemReply });
        logger.info('[INfiniReach] Orange Money payment processed', {
          status: result.status,
          txnId : parsedOm.ok ? parsedOm.txnId : null,
          payer : parsedOm.payerPhone ? parsedOm.payerPhone.replace(/\d{4}$/, '****') : null,
          amount: parsedOm.ok ? parsedOm.amountFcfa : null,
        });
        return; // traité — jamais stocké comme message
      }

      if (omParser.isCreditsCommand(String(textRaw || ''))) {
        const result = await recharge.handleSmsCommand({ db, phoneE164: fromE164, text: String(textRaw) });
        if (result.handled) {
          if (result.reply) await sendSystemReply(fromE164, result.reply);
          logger.info('[INfiniReach] Credit command handled', {
            from   : fromE164 ? fromE164.replace(/\d{4}$/, '****') : null,
            command: String(textRaw).trim().split(/\s+/)[0].toUpperCase(),
          });
          return;
        }
      }
    }
  } catch (creditsErr) {
    logger.warn('[INfiniReach] credits hook error (message traité normalement)', { error: creditsErr.message });
  }

  // ─────────────────────────────────────────────────────────────
  // ÉTAPE 1 : Trouver le destinataire OmniSMS (ownerUid)
  // ─────────────────────────────────────────────────────────────
  // Cas A : Le texte commence par # → protocole d'adressage direct
  // Cas B : Conversation externe existante → retrouver le propriétaire
  // Cas C : Dernier recours via le numéro SIM (to = numéro destinataire)

  let ownerUid  = null;
  let convId    = null;
  let finalText = String(textRaw);
  let isNewConv = false;
  let resolvedViaUsername = null; // SESSION 13 — username ayant servi à résoudre ownerUid (logs)

  // Cas A : Protocole #
  const hashParsed = parseHashPrefix(finalText);
  if (/^\s*(#|＃)/.test(finalText)) {
    // SESSION 13 — trace [USERNAME] : premier mot seulement (jamais le corps du SMS)
    const firstToken = finalText.trim().split(/\s+/)[0] || '';
    logger.info('[USERNAME] raw input received', {
      source   : 'SMS entrant INfiniReach',
      rawTarget: /\d{4}/.test(firstToken) ? firstToken.replace(/\d{4}$/, '****') : firstToken.slice(0, 60),
      parsed   : hashParsed ? (hashParsed.targetUsername ? 'username' : 'phone') : 'non reconnu',
    });
  }
  if (hashParsed) {
    if (hashParsed.targetPhone) {
      // ── Protocole #NUMERO ────────────────────────────────────
      logger.info('[INfiniReach] webhook:inbound Protocole #NUMERO détecté', {
        targetPhone: hashParsed.targetPhone.replace(/\d{4}$/, '****'),
      });

      const targetUser = await resolveUserByPhone(hashParsed.targetPhone);
      if (targetUser.found) {
        ownerUid  = targetUser.uid;
        finalText = hashParsed.cleanText;
        isNewConv = true;
        logger.info('[INfiniReach] webhook:inbound # protocol (phone) → OmniSMS user trouvé', {
          targetUid: ownerUid,
        });
      } else {
        logger.warn('[INfiniReach] webhook:inbound # protocol (phone) : numéro cible non OmniSMS', {
          targetPhone: hashParsed.targetPhone.replace(/\d{4}$/, '****'),
        });
        // SESSION 13 (U7) : "#123456 msg" — username purement numérique, tenté
        // UNIQUEMENT parce qu'aucun compte OmniSMS ne possède ce numéro.
        if (hashParsed.fallbackUsername) {
          const byUsername = await resolveUserByUsername(hashParsed.fallbackUsername);
          if (byUsername.found) {
            ownerUid       = byUsername.uid;
            finalText      = hashParsed.cleanText;
            isNewConv      = true;
            resolvedViaUsername = hashParsed.fallbackUsername;
            logger.info(`[USERNAME] resolved uid=${ownerUid} (username numérique, numéro non OmniSMS)`, {
              source: 'SMS entrant INfiniReach', username: hashParsed.fallbackUsername,
            });
          }
        }
      }

    } else if (hashParsed.targetUsername) {
      // ── Protocole #username ──────────────────────────────────
      logger.info('[INfiniReach] webhook:inbound Protocole #username détecté', {
        targetUsername: hashParsed.targetUsername,
      });
      logger.info(`[USERNAME] parsed username=${hashParsed.targetUsername}`, {
        source: 'SMS entrant INfiniReach', from: fromE164.replace(/\d{4}$/, '****'),
      });
      logger.info(`[USERNAME] resolving username=${hashParsed.targetUsername}`, { source: 'SMS entrant INfiniReach' });

      const targetUser = await resolveUserByUsername(hashParsed.targetUsername);
      if (targetUser.found) {
        ownerUid  = targetUser.uid;
        finalText = hashParsed.cleanText;
        isNewConv = true;
        resolvedViaUsername = hashParsed.targetUsername;
        logger.info('[INfiniReach] webhook:inbound # protocol (username) → OmniSMS user trouvé', {
          targetUsername: hashParsed.targetUsername,
          targetUid     : ownerUid,
        });
        logger.info(`[USERNAME] resolved uid=${ownerUid}`, {
          source: 'SMS entrant INfiniReach', username: hashParsed.targetUsername,
        });
      } else {
        logger.warn('[INfiniReach] webhook:inbound # protocol (username) : username non trouvé', {
          targetUsername: hashParsed.targetUsername,
        });
        logger.warn(`[USERNAME] username not found=${hashParsed.targetUsername}`, {
          source: 'SMS entrant INfiniReach',
          hint  : 'Aucun compte users.username correspondant — routage via conversation existante / SIM (inchangé)',
        });
      }
    }
  }

  // Cas B : Conversation externe existante
  if (!ownerUid) {
    const existingConv = await findExternalConvByPhone(db, fromE164, recipientE164);
    if (existingConv) {
      ownerUid = existingConv.ownerUid;
      convId   = existingConv.conversationId;
      logger.info('[INfiniReach] webhook:inbound Conversation externe trouvée', {
        from    : fromE164.replace(/\d{4}$/, '****'),
        ownerUid,
        convId,
      });
    }
  }

  // Cas C : Résoudre via le numéro SIM destinataire
  if (!ownerUid && recipientE164) {
    const toUser = await resolveUserByPhone(recipientE164);
    if (toUser.found) {
      ownerUid  = toUser.uid;
      isNewConv = true;
      logger.info('[INfiniReach] webhook:inbound Owner résolu via numéro SIM', {
        to      : recipientE164.replace(/\d{4}$/, '****'),
        ownerUid,
      });
    }
  }

  if (!ownerUid) {
    logger.warn('[INfiniReach] webhook:inbound Impossible de trouver le destinataire OmniSMS', {
      from     : fromE164.replace(/\d{4}$/, '****'),
      to       : recipientE164 ? recipientE164.replace(/\d{4}$/, '****') : null,
      hint     : 'Associer le numéro SIM du Z Fold2 à un compte OmniSMS, ou utiliser le protocole #NUMERO message',
    });
  }

  // ─────────────────────────────────────────────────────────────
  // RÉSOLUTION DU VRAI NUMÉRO DE TÉLÉPHONE DU PROPRIÉTAIRE
  // ─────────────────────────────────────────────────────────────
  // Le gatewayNumber (= incomingTo / recipientE164) est un numéro TECHNIQUE
  // qui identifie la SIM InfiniReach. Il NE représente PAS forcément le numéro
  // personnel du propriétaire du compte OmniSMS.
  //
  // Après résolution de ownerUid, on récupère le vrai profil utilisateur
  // pour obtenir son numéro de téléphone réel (champ `phone` dans Firestore).
  //
  // Ce numéro (recipientPhone) sera utilisé comme fallbackTo en cas d'offline,
  // à la place de recipientE164 (= gateway SIM number) qui déclenchait l'anti-boucle.
  let recipientPhone = null; // vrai numéro de téléphone du destinataire (profil Firestore)

  if (ownerUid) {
    try {
      const ownerProfile = await resolveUserByUid(ownerUid);
      if (ownerProfile.found && ownerProfile.phone) {
        const normalized = normalizePhone(ownerProfile.phone);
        recipientPhone = normalized || ownerProfile.phone;
        logger.info('[INfiniReach] webhook:inbound Profil propriétaire résolu', {
          ownerUid,
          recipientPhoneMasked : recipientPhone.replace(/\d{4}$/, '****'),
          gatewayNumberMasked  : recipientE164 ? recipientE164.replace(/\d{4}$/, '****') : null,
          phoneDistinct        : recipientPhone !== (normalizePhone(recipientE164) || recipientE164),
        });
        if (resolvedViaUsername) {
          logger.info(`[USERNAME] resolved phone=${recipientPhone.replace(/\d{4}$/, '****')}`, {
            source: 'SMS entrant INfiniReach', username: resolvedViaUsername, resolvedUid: ownerUid,
          });
        }
      } else {
        logger.warn('[INfiniReach] webhook:inbound Profil propriétaire sans numéro valide', {
          ownerUid,
          profileFound: ownerProfile.found,
        });
      }
    } catch (profileErr) {
      logger.warn('[INfiniReach] webhook:inbound Erreur résolution profil propriétaire', {
        ownerUid,
        error: profileErr.message,
      });
    }
  }

  // ─────────────────────────────────────────────────────────────
  // ÉTAPE 2 : Créer/récupérer la conversation externe
  // ─────────────────────────────────────────────────────────────
  if (ownerUid && !convId) {
    const extConv = await getOrCreateExternalConv(
      db, ownerUid, fromE164, null, recipientE164
    );
    convId = extConv?.conversationId || makeExternalConvId(ownerUid, fromE164);
  }

  // Fallback conversationId si aucun owner
  if (!convId) {
    convId = `sms-infinireach-inbound-${fromE164.replace(/\W/g, '')}-${Date.now()}`;
  }

  // ─────────────────────────────────────────────────────────────
  // ÉTAPE 3 : Stocker le message en Firestore
  // ─────────────────────────────────────────────────────────────
  const nowIso = new Date().toISOString();
  const msgDoc = {
    channel         : 'sms',
    direction       : 'inbound',
    senderId        : fromE164,
    receiverId      : ownerUid || recipientE164 || deviceId || 'unknown',
    conversationId  : convId,
    content         : finalText,
    type            : 'text',
    smsMessageId    : gwMessageId || null,
    from            : fromE164,
    to              : recipientE164 || null,
    status          : 'delivered',
    smsProvider     : 'sms_gateway',          // identique à l'ancien format → aucune migration nécessaire
    deviceId        : deviceId || null,
    createdAt       : receivedAt || nowIso,
    updatedAt       : nowIso,
  };

  let savedMsgId = null;
  if (db) {
    try {
      const ref = await db.collection('messages').add(msgDoc);
      savedMsgId = ref.id;
      if (ownerUid) {
        await updateExternalConvLastMessage(db, convId, finalText, gwMessageId || null);
      }
      logger.info('[INfiniReach] webhook:inbound Message stocké Firestore', {
        id      : savedMsgId,
        convId,
        ownerUid,
      });
    } catch (dbErr) {
      logger.error('[INfiniReach] webhook:inbound Erreur stockage Firestore', { error: dbErr.message });
    }
  }

  // ─────────────────────────────────────────────────────────────
  // ÉTAPE 4 : Vérifier la présence puis livrer le message
  // ─────────────────────────────────────────────────────────────
  // Règle de routage :
  //   ownerUid trouvé + connecté  → OmniSMS (Socket.IO)
  //   ownerUid trouvé + déconnecté → SMS ordinaire (fallback)
  //   ownerUid absent              → message en Firestore seulement

  const socketPayload = {
    id            : savedMsgId || `infinireach-inbound-${Date.now()}`,
    type          : 'text',
    channel       : 'sms',
    direction     : 'inbound',
    senderId      : fromE164,
    receiverId    : ownerUid || recipientE164 || 'unknown',
    conversationId: convId,
    content       : finalText,
    from          : fromE164,
    to            : recipientE164 || null,
    status        : 'delivered',
    smsProvider   : 'sms_gateway',
    smsMessageId  : gwMessageId || null,
    createdAt     : receivedAt || nowIso,
    timestamp     : nowIso,
  };

  // ─────────────────────────────────────────────────────────────
  // ÉTAPE 4 : Vérifier la présence DU DESTINATAIRE puis livrer
  // ─────────────────────────────────────────────────────────────
  //
  // RÈGLE ABSOLUE DU ROUTAGE :
  //   SMS entrant :  from = expéditeur (57...)  /  to = destinataire (75...)
  //
  //   Si destinataire possède OmniSMS :
  //     → Vérifier présence de CE UID SPÉCIFIQUE
  //     → ONLINE  → OmniSMS (Socket.IO vers ownerUid)
  //     → OFFLINE → SMS ordinaire vers le numéro DESTINATAIRE (to / recipientE164)
  //                 JAMAIS vers l'expéditeur (from / fromE164)
  //
  //   Si destinataire sans OmniSMS :
  //     → SMS ordinaire vers le numéro destinataire
  //
  // Logs diagnostics : incomingFrom, incomingTo, resolvedRecipientUid,
  //                    recipientPresence, routingDecision, fallbackTo

  // ── Log de routage structuré ─────────────────────────────────
  // incomingTo    = numéro SIM passerelle InfiniReach (TECHNIQUE)
  // recipientPhone = vrai numéro de l'utilisateur OmniSMS (PROFIL Firestore)
  // Ces deux valeurs sont maintenant distinctes — c'était le bug Session 11.
  logger.info('[INfiniReach] ROUTING — diagnostic', {
    incomingFrom          : fromE164.replace(/\d{4}$/, '****'),
    incomingTo            : recipientE164 ? recipientE164.replace(/\d{4}$/, '****') : null,
    gatewayNumber         : recipientE164 ? recipientE164.replace(/\d{4}$/, '****') : null,
    recipientPhone        : recipientPhone ? recipientPhone.replace(/\d{4}$/, '****') : '(non résolu)',
    recipientPhoneDistinct: recipientPhone !== (normalizePhone(recipientE164) || recipientE164),
    resolvedRecipientUid  : ownerUid || null,
    recipientOmniSms      : !!ownerUid,
    convId,
  });

  if (ownerUid) {
    // ── Vérification de présence : UID DESTINATAIRE uniquement ──────
    //
    // Double vérification :
    //   1. Redis hget('online_users', ownerUid) — source de vérité principale
    //   2. Socket.IO room 'user:{ownerUid}' — fallback si Redis absent/vide
    //      (le socket rejoint cette room à la connexion dans socketService.js)
    //
    // IMPORTANT : on vérifie EXCLUSIVEMENT ownerUid.
    // La présence d'un autre UID (ex: rvVb...) ne doit JAMAIS
    // rendre ownerUid (ex: MGvh...) comme connecté.
    let ownerIsOnline = false;

    try {
      const socketSvc = require('../services/socketService');

      // 1. Vérification Redis (par UID)
      ownerIsOnline = await socketSvc.isUserOnline(ownerUid);

      // 2. Fallback Socket.IO room si Redis ne connaît pas encore ce UID
      //    (connexion récente avant que le heartbeat ait été enregistré)
      if (!ownerIsOnline) {
        const io = socketSvc.getIO ? socketSvc.getIO() : null;
        if (io) {
          try {
            const sockets = await io.in(`user:${ownerUid}`).fetchSockets();
            ownerIsOnline = sockets.length > 0;
            if (ownerIsOnline) {
              logger.info('[INfiniReach] ROUTING — présence confirmée via Socket.IO room (pas encore en Redis)', {
                resolvedRecipientUid: ownerUid,
                socketsCount: sockets.length,
              });
            }
          } catch (_) { /* io.fetchSockets non disponible — ignorer */ }
        }
      }
    } catch (_) {
      // socketService non disponible → supposer offline (dégradation sécurisée)
      ownerIsOnline = false;
    }

    if (resolvedViaUsername) {
      logger.info(`[USERNAME] online/offline routing=${ownerIsOnline ? 'ONLINE → OmniSMS (Socket.IO)' : 'OFFLINE → SMS vers le numéro réel du profil'}`, {
        source        : 'SMS entrant INfiniReach',
        username      : resolvedViaUsername,
        resolvedUid   : ownerUid,
        fallbackTo    : ownerIsOnline ? null : (recipientPhone ? recipientPhone.replace(/\d{4}$/, '****') : '(non résolu)'),
      });
    }

    if (ownerIsOnline) {
      // ── ONLINE → livraison OmniSMS temps réel ──────────────────
      logger.info('[NOTIFICATION] SMS entrant → destinataire en ligne → émission Socket.IO', {
        recipientUid  : ownerUid,
        events        : ['message:receive', 'new_message'],
        messageId     : socketPayload.id,
        conversationId: convId,
        persisted     : !!savedMsgId,
      });
      emitFn(ownerUid, 'message:receive', socketPayload);
      emitFn(ownerUid, 'new_message',     socketPayload); // rétrocompat

      logger.info('[INfiniReach] ROUTING — décision', {
        incomingFrom          : fromE164.replace(/\d{4}$/, '****'),
        incomingTo            : recipientE164 ? recipientE164.replace(/\d{4}$/, '****') : null,
        resolvedRecipientUid  : ownerUid,
        recipientPresence     : 'online',
        routingDecision       : 'omnisms',
      });

    } else {
      // ── OFFLINE → SMS ordinaire vers le VRAI NUMÉRO du destinataire ─
      //
      // RÈGLE CRITIQUE (FIX Session 11) :
      //   fallbackTo = recipientPhone (vrai profil Firestore du destinataire)
      //   JAMAIS recipientE164 (= numéro SIM passerelle InfiniReach)
      //   JAMAIS fromE164 (l'expéditeur)
      //
      // recipientPhone provient de resolveUserByUid(ownerUid).phone
      // Si recipientPhone est absent (compte sans profil complet) :
      //   → pas de fallback, message conservé en Firestore
      //
      // Le message est déjà en Firestore → sera récupéré à la reconnexion.
      const smsGateway = getSmsGateway();

      // Choisir le fallbackTo : vrai numéro de profil en priorité
      const fallbackTo = recipientPhone || null;

      // Politique ROUTE_OFFLINE_HOLD=true : le propriétaire OmniSMS hors ligne
      // garde le message EN INTERNE (déjà en Firestore) — pas de copie SMS.
      // Livraison à la reconnexion (socketService.deliverPendingMessages).
      // Défaut false → comportement historique (copie SMS à son vrai numéro).
      // Défaut true (politique « interne d'abord ») — voir messageRouter.isOfflineHoldEnabled
      const _hold = String(process.env.ROUTE_OFFLINE_HOLD || 'true').trim().toLowerCase();
      const offlineHoldEnabled = _hold !== 'false' && _hold !== '0' && _hold !== 'no';
      if (offlineHoldEnabled) {
        logger.info('[INfiniReach] ROUTING — ROUTE_OFFLINE_HOLD=true → pas de copie SMS au propriétaire hors ligne', {
          resolvedRecipientUid: ownerUid,
          recipientPresence   : 'offline',
          routingDecision     : 'omnisms_held',
          messageId           : savedMsgId || null,
          hint                : 'Message déjà en Firestore (channel app) — livré à la reconnexion.',
        });
      }

      logger.info('[INfiniReach] ROUTING — décision', {
        incomingFrom          : fromE164.replace(/\d{4}$/, '****'),
        incomingTo            : recipientE164 ? recipientE164.replace(/\d{4}$/, '****') : null,
        gatewayNumber         : recipientE164 ? recipientE164.replace(/\d{4}$/, '****') : null,
        resolvedRecipientUid  : ownerUid,
        recipientPresence     : 'offline',
        routingDecision       : 'sms_fallback',
        fallbackTo            : fallbackTo ? fallbackTo.replace(/\d{4}$/, '****') : '(non résolu)',
        recipientPhone        : recipientPhone ? recipientPhone.replace(/\d{4}$/, '****') : '(non résolu)',
        fallbackDistinctGateway: fallbackTo !== (normalizePhone(recipientE164) || recipientE164),
        // NE JAMAIS utiliser fromE164 ou recipientE164 (= gateway) comme destination du fallback
        smsGatewayConfigured  : !!(smsGateway && smsGateway.isConfigured()),
      });

      if (offlineHoldEnabled) {
        // Copie SMS désactivée par politique (ROUTE_OFFLINE_HOLD=true) —
        // le message est déjà en Firestore : livraison à la reconnexion.
      } else if (smsGateway && smsGateway.isConfigured()) {
        // Notifier le DESTINATAIRE (recipientPhone = vrai numéro profil) qu'il a
        // reçu un message pendant son absence.
        if (fallbackTo) {
          // ── ANTI-BOUCLE GATEWAY (fallback) — FIX Session10 + Session11 ──
          // Si fallbackTo == numéro de la SIM gateway, envoyer un SMS vers ce
          // même numéro déclencherait un nouveau webhook → boucle infinie.
          // Grâce à la résolution UID→profil, ce cas ne devrait plus se produire
          // (le vrai profil != gateway), mais l'anti-boucle reste en dernier rempart.
          const gwNum = (process.env.SMS_GATEWAY_DEVICE_NUMBER || process.env.INFINIREACH_FROM_NUMBER || '').trim();
          const normalizedGw  = gwNum ? (normalizePhone(gwNum) || gwNum) : '';
          const normalizedFallback = normalizePhone(fallbackTo) || fallbackTo;

          if (normalizedGw && normalizedFallback === normalizedGw) {
            logger.warn('[INfiniReach] ANTI-BOUCLE (fallback) — fallbackTo == gateway number → SMS fallback annulé', {
              fallbackTo   : fallbackTo.replace(/\d{4}$/, '****'),
              gatewayNumber: normalizedGw.replace(/\d{4}$/, '****'),
              hint         : 'recipientPhone == gatewayNumber : le profil Firestore contient le même numéro que la SIM passerelle. Message conservé en Firestore.',
            });
          } else {
            try {
              const smsText = `[OmniSMS] Message reçu de ${fromE164} : ${finalText}`;
              const smsResult = await smsGateway.sendSMS({
                to       : fallbackTo,  // ← VRAI numéro profil (pas le gateway)
                text     : smsText,
                messageId: savedMsgId || null,
                ttl      : 3600,
              });
              logger.info('[INfiniReach] SMS fallback envoyé', {
                fallbackTo  : fallbackTo.replace(/\d{4}$/, '****'),
                fallbackFrom: '(SIM passerelle)',
                success     : smsResult?.success,
              });
            } catch (smsErr) {
              logger.warn('[INfiniReach] SMS fallback échoué', {
                fallbackTo: fallbackTo.replace(/\d{4}$/, '****'),
                error     : smsErr.message,
              });
            }
          } // fin else anti-boucle
        } else {
          // recipientPhone non résolu (profil Firestore sans numéro)
          // → pas de fallback SMS, message déjà en Firestore
          logger.warn('[INfiniReach] SMS fallback impossible — recipientPhone non résolu', {
            ownerUid,
            hint: 'Le profil Firestore du propriétaire ne contient pas de numéro de téléphone valide. Message conservé en Firestore.',
          });
        }
      } else {
        // Pas de SMS Gateway configuré — message en Firestore seulement
        logger.warn('[INfiniReach] Pas de SMS Gateway configuré → message en Firestore seulement', {
          hint             : 'Configurer INFINIREACH_API_KEY pour le fallback SMS',
          recipientUid     : ownerUid,
          recipientPresence: 'offline',
        });
      }
    }
  }

  // Broadcast général (debug, clients non identifiés)
  if (io) {
    io.emit('sms:inbound', socketPayload);
  }
}

/* ── Dispatcher principal ───────────────────────────────────── */
/**
 * Aiguille le webhook INfiniReach selon event :
 *   message.inbound   → SMS entrant complet
 *   message.sent      → DLR envoi
 *   message.delivered → DLR livraison
 *   message.failed    → DLR échec
 */
async function processGatewayWebhook(body) {
  const event = body?.event;
  const data  = body?.data || {};

  logger.info('[INfiniReach] webhook:received', {
    event,
    messageId: data.messageId,
    direction: data.direction,
  });

  try {
    switch (event) {
      // ── SMS entrant ────────────────────────────────────────
      case 'message.inbound':
        await processSmsReceived(body);
        break;

      // ── DLR sortants ───────────────────────────────────────
      case 'message.sent':
      case 'message.delivered':
      case 'message.failed':
        await updateDeliveryStatus(event, data, getDb());
        break;

      // ── Événements SMSGate (application « SMS Gateway for Android ») ──
      // Payload typique : { event: 'sms:delivered', messagePayload: { id, message, phoneNumber, ... } }
      // (pas de champ .data → lire messagePayload sur le corps COMPLET du webhook)
      // L'association au message OmniSMS se fait par smsMessageId = id passerelle.
      case 'sms:sent':
      case 'sms:delivered':
      case 'sms:failed': {
        const legacy = { 'sms:sent': 'message.sent', 'sms:delivered': 'message.delivered', 'sms:failed': 'message.failed' }[event];
        const mp     = (data && data.messagePayload) || (body && body.messagePayload) || (data && data.payload) || (body && body.payload) || data || {};
        await updateDeliveryStatus(legacy, {
          messageId: mp.id || mp.messageId || (data && data.messageId) || (body && body.messageId) || null,
          reason   : mp.error || mp.reason || (data && data.error) || (body && body.error) || null,
          timestamp: mp.receivedAt || mp.timestamp || (data && data.timestamp) || (body && body.timestamp) || null,
        }, getDb());
        break;
      }
      case 'sms:received': {
        const mp = (data && data.messagePayload) || (body && body.messagePayload) || (data && data.payload) || (body && body.payload) || data || {};
        await processSmsReceived({ data: {
          from     : mp.phoneNumber || mp.from || mp.sender || (data && data.from) || (body && body.from) || null,
          to       : process.env.SMS_GATEWAY_DEVICE_NUMBER || mp.deviceNumber || mp.to || (data && data.to) || (body && body.to) || null,
          body     : mp.message || mp.body || mp.text || (data && data.body) || (body && body.body) || '',
          messageId: mp.id || mp.messageId || (data && data.messageId) || (body && body.messageId) || null,
        } });
        break;
      }

      // ── Inconnu ────────────────────────────────────────────
      default:
        logger.debug('[INfiniReach] webhook:received Événement inconnu', {
          event,
          keys: Object.keys(body || {}),
        });
    }
  } catch (err) {
    logger.error('[INfiniReach] webhook:received Erreur traitement', {
      error : err.message,
      event,
      stack : err.stack,
    });
  }
}

/* ─────────────────────────────────────────────────────────────
   POST /api/webhooks/sms-gateway/inbound
   Route principale SMS entrant INfiniReach Z Fold2
   ─────────────────────────────────────────────────────────── */
router.post('/sms-gateway/inbound', async (req, res) => {
  const body       = req.body || {};
  const event      = body?.event || '(unknown)';
  const data       = body?.data  || {};
  const messageId  = data?.messageId  || null;
  const fromRaw    = data?.from       || null;
  const toRaw      = data?.to         || null;
  const bodyLength = typeof data?.body === 'string' ? data.body.length : 0;

  // Log d'entrée sûr — aucun secret, aucun contenu SMS complet
  logger.info('[InfiniReach Webhook] received', {
    event,
    messageId,
    from      : fromRaw   ? String(fromRaw).replace(/\d{4}$/, '****') : null,
    to        : toRaw     ? String(toRaw).replace(/\d{4}$/, '****')   : null,
    bodyLength,
    direction : data?.direction || null,
    deviceId  : data?.deviceId  || null,
    ip        : req.ip || req.headers['x-forwarded-for'] || null,
  });

  const smsGateway = getSmsGateway();
  const orgStopEnabled=String(process.env.ORG_STOP_ENABLED||'').trim().toLowerCase()==='true';
  if(orgStopEnabled){
    // Strict authentication is mandatory before an inbound can alter global
    // organization consent. Individual behavior stays unchanged while off.
    if(!String(process.env.SMS_GATEWAY_WEBHOOK_SECRET||'').trim())return res.status(503).json({code:'WEBHOOK_NOT_CONFIGURED'});
    if(!(req.headers['x-signature']||req.headers['x-gateway-signature']||req.headers['x-infinireach-signature'])||!smsGateway||!smsGateway.validateWebhookSignature(req))return res.status(401).json({code:'INVALID_SIGNATURE'});
  }

  // Validation de la signature HMAC si INFINIREACH_WEBHOOK_SECRET configuré
  // Sans secret → mode permissif (cas initial INfiniReach, premier test)
  if (smsGateway && !smsGateway.validateWebhookSignature(req)) {
    logger.warn('[InfiniReach Webhook] Signature invalide — requête rejetée', { event, messageId });
    return res.status(401).json({
      error: 'Signature invalide.',
      code : 'INVALID_SIGNATURE',
    });
  }

  if(orgStopEnabled){
    const eventName=body?.event,mp=(data&&data.messagePayload)||body.messagePayload||(data&&data.payload)||body.payload||data||{};
    const inbound=eventName==='sms:received'?{from:mp.phoneNumber||mp.from||mp.sender||data.from||body.from,text:mp.message||mp.body||mp.text||data.body||body.body}:eventName==='message.inbound'?{from:data.from,text:data.body}:null;
    if(inbound&&require('../services/orgOptOut').isStop(inbound.text)){
      try{
        const store=getDb();if(!store)return res.status(503).json({code:'STOP_UNAVAILABLE'});
        await require('../services/orgStopInbound').handleStop({db:store,from:inbound.from,text:inbound.text,provider:require('../services/sms').createProvider(),throttle:require('../services/orgSmsThrottle')});
      }catch(err){
        if(err.code==='STOP_THROTTLED'&&Number.isFinite(err.retryAfterMs))res.set('Retry-After',String(Math.max(1,Math.ceil(err.retryAfterMs/1000))));
        logger.warn('[OrgStop] traitement indisponible',{code:err.code||'STOP_UNAVAILABLE'});
        return res.status(503).json({code:'STOP_UNAVAILABLE'});
      }
    }
  }

  // Répondre 200 IMMÉDIATEMENT pour stopper les retries INfiniReach
  res.status(200).json({
    received : true,
    provider : 'sms_gateway',
    timestamp: new Date().toISOString(),
  });

  // Traitement asynchrone (ne bloque pas la réponse 200)
  setImmediate(() => processGatewayWebhook(body));
});

/* ─────────────────────────────────────────────────────────────
   GET /api/webhooks/sms-gateway/status
   Health check + guide de configuration de la passerelle (SMSGate).
   LEGACY : INfiniReach RETIRÉ — le format de webhook historique est conservé
   (l'app de la passerelle publie ce format) ; la configuration INFINIREACH_*
   n'existe plus.
   ─────────────────────────────────────────────────────────── */
router.get('/sms-gateway/status', (_req, res) => {
  const smsGateway = getSmsGateway();
  const backendUrl = process.env.RENDER_EXTERNAL_URL || 'https://omnisms-backend.onrender.com';

  return res.status(200).json({
    status       : 'active',
    service      : 'SMSGate Inbound Webhook v2',
    webhookUrl   : `${backendUrl}/api/webhooks/sms-gateway/inbound`,
    provider     : smsGateway ? smsGateway.getStatus() : { configured: false },
    transport    : {
      name       : 'SMSGate',
      note       : 'Application « SMS Gateway for Android » sur le téléphone passerelle',
      legacy     : 'INfiniReach disabled',
    },
    configuration: {
      step1: 'Installer l\'application SMS Gateway for Android sur le téléphone passerelle',
      step2: 'Activer le mode serveur HTTP et créer les identifiants app',
      step3: `Configurer le webhook de l\'app : URL = ${backendUrl}/api/webhooks/sms-gateway/inbound`,
      step4: 'Configurer les env vars Render : SMS_GATEWAY_LOGIN, SMS_GATEWAY_PASSWORD, SMS_GATEWAY_DEVICE_ID, SMS_GATEWAY_SERVER_ADDRESS',
      step5: '(Optionnel) Configurer SMS_GATEWAY_WEBHOOK_SECRET pour valider les signatures webhook',
    },
    envVarsRequired: [
      'SMS_GATEWAY_LOGIN',
      'SMS_GATEWAY_PASSWORD',
      'SMS_GATEWAY_DEVICE_ID',
      'SMS_GATEWAY_SERVER_ADDRESS',
    ],
    envVarsOptional: [
      'SMS_GATEWAY_DEVICE_NUMBER (anti-boucle, numéro SIM passerelle)',
      'SMS_GATEWAY_WEBHOOK_SECRET (vide = mode permissif)',
      'SMS_GATEWAY_WEBHOOK_REQUIRE_SIGNATURE (défaut: false)',
    ],
  });
});

module.exports = router;
// SESSION 13 — exports additionnels (tests réels du parseur #username et du
// traitement entrant). N'altère pas le router Express monté par server.js.
module.exports.parseHashPrefix    = parseHashPrefix;
module.exports.processSmsReceived = processSmsReceived;
