'use strict';
/**
 * OmniSMS Backend — v4.2
 *
 * Production-ready · Express · Socket.IO · Firebase graceful degradation
 * Payments      : LeekPay.me (Mobile Money + Carte)
 * SMS Outbound  : SMSGate EXCLUSIF (SMS_GATEWAY_*) — INfiniReach RETIRÉ (legacy désactivé)
 * SMS Inbound   : Webhook passerelle POST /api/webhooks/sms-gateway/inbound → Firestore + Socket.IO
 * Messages      : GET /api/messages (conversations), GET /api/messages/:id, POST /api/messages/send
 * Transcription : POST /api/transcription (Faster-Whisper async BullMQ)
 * Realtime      : Socket.IO v4 (new_message, message:receive, transcription:update)
 * Queue         : BullMQ + Redis (inline fallback si Redis absent)
 * Auth          : Firebase verifyIdToken + JWT fallback
 */

require('dotenv').config({
  path: process.env.NODE_ENV === 'production' ? '/etc/secrets/.env' : '.env',
});

// Render supplies its public HTTPS URL automatically; keep explicit config first.
require('./config/backendUrl').normalizeBackendUrl();

const express = require('express');
const http    = require('http');
const path    = require('path');
const crypto  = require('crypto');

const {
  helmetMiddleware,
  corsMiddleware,
  compressionMiddleware,
  hppMiddleware,
  globalLimiter,
  globalSlowDown,
  authLimiter,
  leekPayLimiter,
  inputSanitizer,
  requireJson,
} = require('./middleware/security');

const { requestLogger, logger } = require('./middleware/logger');

const app    = express();
const server = http.createServer(app);
const PORT   = parseInt(process.env.PORT, 10) || 5000;

/* ── Configuration paiement ──────────────────────────────────
   Le code de paiement lit EXCLUSIVEMENT les variables SAASPAY_*.
   config/paymentEnv.js recopie les anciennes variables LEEKPAY_*
   encore présentes dans l'environnement Render vers les variables
   attendues (aucun secret n'est journalisé).
──────────────────────────────────────────────────────────── */
const paymentEnv = require('./config/paymentEnv');
const paymentConfigLegacy = paymentEnv.normalizePaymentEnv({ logger: require('./middleware/logger').logger });

/* Comparaison en temps constant pour les clés/tokens (pentest v11) */
function timingSafeEq(aStr, bStr) {
  const a = Buffer.from(String(aStr == null ? '' : aStr));
  const b = Buffer.from(String(bStr == null ? '' : bStr));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.set('trust proxy', 1);

/* ── Middleware global ───────────────────────────────────── */
app.use(compressionMiddleware);
app.use(helmetMiddleware);
app.use(corsMiddleware);
app.options(/.*/, corsMiddleware);
app.use(requestLogger);
app.use(express.json({
  limit : '10mb',
  verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); },
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(hppMiddleware);
app.use(inputSanitizer);
app.use(globalSlowDown);
app.use(globalLimiter);

/* ── Servir les uploads en statique ─────────────────────── */
app.use(
  '/uploads',
  express.static(path.join(__dirname, 'uploads'), {
    maxAge      : '1d',
    etag        : true,
    lastModified: true,
    setHeaders(res, filePath) {
      if (filePath.match(/\.(mp3|m4a|aac)$/i)) {
        res.setHeader('Content-Type', 'audio/mpeg');
      } else if (filePath.match(/\.wav$/i)) {
        res.setHeader('Content-Type', 'audio/wav');
      } else if (filePath.match(/\.ogg$/i)) {
        res.setHeader('Content-Type', 'audio/ogg');
      } else if (filePath.match(/\.webm$/i)) {
        res.setHeader('Content-Type', 'audio/webm');
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    },
  })
);

/* ── Checks de configuration ─────────────────────────────── */
/**
 * Le service de paiement SasPay (services/saaspay.js) exige uniquement
 * SAASPAY_SECRET_KEY (clé API secrète sk_live_/sk_test_). Les anciennes variables LEEKPAY_* ne sont jamais reprises comme
 * identifiants SasPay.
 * @returns {boolean} true uniquement si le service peut réellement appeler l'API
 */
function checkLeekPay() {
  return paymentEnv.getPaymentEnvStatus().configured;
}

/** Détail de configuration paiement, sans aucun secret */
function getPaymentConfigStatus() {
  try {
    return require('./services/saaspay').getConfigStatus();
  } catch (e) {
    return { configured: checkLeekPay(), error: e.message };
  }
}
function checkSmsProvider() {
  try { const sp = require('./services/smsProvider'); return sp.getProviderStatus().activeProvider !== 'none'; }
  catch (_) { return false; }
}
function checkFirebase() {
  return !!process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
}
function checkRedis() {
  return !!process.env.REDIS_URL;
}
function checkTranscription() {
  // Groq est la méthode recommandée sur Render
  if (process.env.GROQ_API_KEY) return { ok: true, engine: 'groq-whisper', detail: 'ACTIVE' };
  if (process.env.WHISPER_SERVICE_URL && process.env.WHISPER_SERVICE_URL !== 'http://localhost:9000') {
    return { ok: true, engine: 'faster-whisper-http', detail: 'CONFIGURED' };
  }
  return { ok: false, engine: 'none', detail: 'INACTIVE — configurez GROQ_API_KEY (gratuit: https://console.groq.com)' };
}

/* ── Health & status ─────────────────────────────────────── */
/* ── Alerte configuration paiement (démarrage) ─────────────── */
if (!paymentConfigLegacy.missing.length) {
  const st = getPaymentConfigStatus();
  logger.info('[PAYMENT_CONFIG] SaaSPay configuré', {
    baseUrl        : st.baseUrl,
    secretKey      : st.secretKey,
    apiKey         : st.apiKey,
    webhookSecret  : st.webhookSecret,
    webhookUrl     : st.webhookUrl,
    premiumAmount  : st.premiumAmount,
    premiumCurrency: st.premiumCurrency,
    legacyApplied  : st.legacyApplied,
  });
} else {
  logger.error('[PAYMENT_CONFIG] Configuration SaaSPay INCOMPLÈTE — le paiement répondra 503', {
    missingRequired: paymentConfigLegacy.missing,
    expected       : 'SAASPAY_SECRET_KEY (sk_live_… SasPay API key)',
    legacyPresent  : paymentConfigLegacy.applied,
  });
}

app.get('/', (_req, res) => {
  const lpOk      = checkLeekPay();
  const smsOk = checkSmsProvider();

  res.status(200).json({
    status   : 'ok',
    service  : 'OmniSMS Backend',
    version  : '4.3.0',
    auth     : true,
    payments : lpOk,
    sms      : smsOk,
    realtime : true,
    payments : lpOk      ? 'ACTIVE' : 'INACTIVE — set SAASPAY_SECRET_KEY (or legacy LEEKPAY_SECRET_KEY)',
    smsProvider : String(process.env.OFFLINE_SMS_PROVIDER || 'smsgate'),
    env      : process.env.NODE_ENV || 'development',
    time     : new Date().toISOString(),
  });
});

app.get('/health', (_req, res) => {
  const lpOk         = checkLeekPay();
  const firebaseOk   = checkFirebase();
  const jwtOk        = !!process.env.JWT_SECRET;
  const smsOk       = checkSmsProvider();
  const redisOk      = checkRedis();
  const transcrCheck = checkTranscription();

  let queueStatus = {};
  try { queueStatus = require('./services/queueService').getQueueStatus(); } catch (_) {}

  // Diagnostic fournisseur SMS (sans secrets)
  let smsProviderDetails = {};
  try { smsProviderDetails = require('./services/smsProvider').getProviderStatus(); } catch (_) {}

  res.status(200).json({
    status  : 'ok',
    service : 'OmniSMS Backend',
    version : '4.0.0',
    uptime  : Math.round(process.uptime()),
    time    : new Date().toISOString(),
    checks  : {
      firebase      : firebaseOk      ? 'ok' : 'MISSING — set FIREBASE_SERVICE_ACCOUNT_JSON',
      jwt           : jwtOk           ? 'ok' : 'MISSING — set JWT_SECRET',
      payments      : lpOk            ? 'ACTIVE'
                                        : `INACTIVE — variables manquantes : ${paymentEnv.getPaymentEnvStatus().missingRequired.join(', ') || 'SAASPAY_SECRET_KEY'}`,
      smsProvider   : smsOk           ? 'ACTIVE' : 'INACTIVE — voir SMS_GATEWAY_LOGIN/PASSWORD/SERVER_ADDRESS/DEVICE_ID (ou SMSGATE_* / OFFLINE_SMS_PROVIDER)',
      redis         : redisOk         ? 'CONFIGURED' : 'MISSING — using memory fallback (set REDIS_URL)',
      socketio      : 'ACTIVE',
      transcription : transcrCheck.ok
        ? `ACTIVE via ${transcrCheck.engine}`
        : transcrCheck.detail,
    },
    smsProviderDetails,
    queue   : queueStatus,
    routes  : {
      auth          : ['POST /api/auth/register', 'POST /api/auth/login', 'POST /api/auth/google', 'GET /api/auth/google', 'GET /api/auth/google/callback', 'POST /api/auth/google/exchange', 'POST /api/auth/google/contacts/authorize', 'GET /api/auth/google/contacts/callback', 'GET /api/auth/me'],
      contacts      : ['POST /api/contacts/sync', 'POST /api/contacts/google/import', 'POST /api/contacts/add', 'GET /api/contacts', 'DELETE /api/contacts/:phone', 'GET /api/contacts/check/:phone'],
      messages      : [
        'GET  /api/messages                     → liste conversations (paginé)',
        'GET  /api/messages/:conversationId      → historique conversation',
        'POST /api/messages/send                 → envoyer message (+ SMS externe si hors ligne/externe)',
        'GET  /api/messages/conversations        → alias',
        'GET  /api/messages/conversation/:uid    → rétrocompat',
        'PUT  /api/messages/:id/read',
        'DELETE /api/messages/:id',
      ],
      transcription : [
        'POST /api/transcription                 → upload + transcription async (BullMQ)',
        'GET  /api/transcription/:id             → statut + résultat',
        'GET  /api/transcription/service/status  → état Faster-Whisper',
      ],
      audio         : ['POST /api/audio/upload', 'POST /api/audio/transcribe/:id', 'GET /api/audio/stream/:filename', 'GET /api/audio/:id'],
      sms           : [
        'POST /api/sms/send                           → envoi SMS sortant',
        'POST /api/webhooks/sms-gateway/inbound       → SMS entrants passerelle',
      ],
      payment       : [
        'POST /api/payment/leekpay',
        'POST /api/payment/webhook/leekpay',
        'GET  /api/payment/status/:transactionId',
        'GET  /api/payment/user-status',
      ],
      realtime      : ['ws:// Socket.IO — events: new_message, message:receive, transcription:update, sms:inbound'],
      health        : ['GET /', 'GET /health', 'GET /api/status'],
    },
  });
});

/* ── Liveness / Readiness / Métriques (exploitation) ────────── */
app.get('/livez', (_req, res) => res.status(200).json({ status: 'live', uptime: Math.round(process.uptime()) }));

app.get('/readyz', async (_req, res) => {
  const checks = { firebase: false, redis: 'memory_fallback', bullmq: false };
  let ready = false;
  try { checks.firebase = !!checkFirebase(); } catch (_) {}
  try {
    const redisSvc = require('./services/redis');
    checks.redis = redisSvc.isMemoryFallback ? 'memory_fallback' : 'ok';
  } catch (_) { checks.redis = 'error'; }
  try {
    const qs = require('./services/queueService').getQueueStatus();
    checks.bullmq = !!qs && qs.redisConnected !== false;
  } catch (_) {}
  // Firestore est indispensable ; Redis en fallback mémoire est toléré tant que
  // REDIS_REQUIRED n'est pas activé (mono-instance).
  ready = checks.firebase === true;
  res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks, time: new Date().toISOString() });
});

app.get('/metrics', (req, res) => {
  /* FIX sécurité (pentest v11 — MOYEN) : télémétrie opérationnelle plus publique.
     Sans METRICS_TOKEN → 403 ; avec METRICS_TOKEN → comparaison temps constant. */
  const token = String(process.env.METRICS_TOKEN || '').trim();
  if (!token) {
    return res.status(403).json({ error: 'METRICS_TOKEN non configuré — métriques désactivées.', code: 'METRICS_DISABLED' });
  }
  if (!timingSafeEq(req.headers['x-metrics-token'], token)) {
    return res.status(401).json({ error: 'Token métriques requis.' });
  }
  try {
    const qs = require('./services/queueService').getQueueStatus();
    if (qs && typeof qs === 'object') {
      require('./services/metrics').metrics.setGauge('queue_mode_redis', qs.redisConnected ? 1 : 0);
      require('./services/metrics').metrics.setGauge('queue_mode_inline', qs.redisConnected ? 0 : 1);
    }
  } catch (_) {}
  res.setHeader('Content-Type', 'text/plain; version=0.0.4');
  return res.send(require('./services/metrics').metrics.render());
});

/* ── Route imports ───────────────────────────────────────── */
const authRoutes         = require('./routes/auth');
const googleAuthRoutes   = require('./routes/auth.google');
// OTP routes supprimées — inscription directe sans OTP
const leekPayRoutes      = require('./routes/payment.leekpay');   // backward compat
const saasPayRoutes      = require('./routes/payment.saaspay');   // SaaSPay (nouveau)
const webhookRoutes      = require('./routes/webhook');
const smsGatewayInboundRoutes = require('./routes/sms.gateway.inbound');
const transcriptionRoutes  = require('./routes/transcription.v2');
const adminRoutes        = require('./routes/admin');
const groupRoutes        = require('./routes/groups');
const gatewayRoutes      = require('./routes/gateway');
const userRoutes         = require('./routes/users');
const meRoutes           = require('./routes/me');
const notifRoutes        = require('./routes/notifications');
const statsRoutes        = require('./routes/statistics');

// v2 — nouvelles routes
const contactsV2Routes = require('./routes/contacts.v2');
const messagesV2Routes = require('./routes/messages.v2');
const audioV2Routes    = require('./routes/audio.v2');

/* ── loadOptional helper ─────────────────────────────────── */
function loadOptional(routePath, mount) {
  try {
    const mod = require(routePath);
    app.use(mount, mod);
    logger.info(`Optional route loaded: ${mount}`);
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') {
      logger.warn(`Optional route error (${mount}): ${e.message}`);
    }
  }
}

/* ── Auth ────────────────────────────────────────────────── */
/* FIX : authLimiter était monté 4× (une fois par routeur) — chaque requête
   /api/auth comptait 4× vers la limite (30 → ~7 effectives). Un seul mount. */
const authApi = express.Router();
authApi.use(requireJson, authLimiter);
authApi.use(googleAuthRoutes);
authApi.use(authRoutes);
authApi.use(require('./routes/otp'));             // Vérification du numéro (send/verify/status/change)
authApi.use(require('./routes/passwordReset'));   // Mot de passe oublié (forgot/reset par SMS)
app.use('/api/auth', authApi);
app.use('/auth',     authLimiter, requireJson, authRoutes);  // retrocompat

/* ── Contacts v2 ─────────────────────────────────────────── */
app.use('/api/contacts', contactsV2Routes);

/* ── Messages v2 ─────────────────────────────────────────── */
const requirePhoneVerified = require('./middleware/requirePhoneVerified');
app.use('/api/messages', requirePhoneVerified, messagesV2Routes);  // comptes en attente : envoi bloqué (403)

/* ── Audio v2 ────────────────────────────────────────────── */
app.use('/api/audio', audioV2Routes);

/* ── Transcription v2 (Faster-Whisper) ──────────────────── */
app.use('/api/transcription', transcriptionRoutes);


/* ── SMS Gateway Z Fold2 webhooks entrants (principal) ───── */
app.use('/api/webhooks', smsGatewayInboundRoutes);

/* ── Organisations (API RBAC isolée : CRUD, contacts, listes, modèles,
      campagnes, crédits, stats — les envois restent verrouillés par
      ORG_CAMPAIGN_SEND_ENABLED et le checkout exige un catalogue serveur) ── */
app.use('/api/orgs', require('./routes/orgApi'));

/* ── Webhooks organisation (authentification HMAC stricte, fail-closed :
      503 si le secret est absent, 401 si la signature est invalide) ── */
app.use('/api/webhooks', require('./routes/orgSmsDeliveryWebhook'));  // DLR fournisseur → reçus org
app.use('/api/webhooks', require('./routes/orgPaymentWebhook'));      // confirmation crédits org (SaaSPay)

/* ── SaaSPay payments (nouveau — remplace LeekPay) ────────── */
app.use('/api/payment', leekPayLimiter, saasPayRoutes);
app.use('/api/payment', leekPayLimiter, leekPayRoutes);  // backward compat — garder pendant transition
app.use('/api/payment', webhookRoutes);   // retrocompat webhook


/* ── Premium user status (via SaaSPay controller) ────────── */
const { getUserPremiumStatus } = require('./controllers/saaspayController');
app.get('/api/user/status', (req, res) => getUserPremiumStatus(req, res));

/* ── Admin & feature routes ──────────────────────────────── */
app.use('/api/admin/credits', require('./routes/credits.admin')); // module crédits (x-admin-key)
app.use('/admin',         adminRoutes);
app.use('/api/admin',     adminRoutes);   // alias API (mêmes protections x-admin-key)
app.use('/groups',        groupRoutes);
app.use('/api/gateway',   gatewayRoutes);
app.use('/users',         userRoutes);
app.use('/me',            meRoutes);
app.use('/api/me',        meRoutes);   // API prefix pour profil + avatar
app.use('/api/account',   require('./routes/accountDeletion'));  // Conformité Play : suppression de compte (web + in-app)
app.get('/delete-account', (_req, res) => res.redirect(302, '/api/account/web'));  // URL courte à déclarer dans Play Console
app.use('/notifications', notifRoutes);
app.use('/statistics',    statsRoutes);

/* ── Optional routes ─────────────────────────────────────── */
loadOptional('./routes/ads',           '/ads');
loadOptional('./routes/companies',     '/companies');
loadOptional('./routes/credits',       '/credits');
loadOptional('./routes/smsCost',       '/sms-cost');
loadOptional('./routes/subscriptions', '/subscriptions');
loadOptional('./routes/sms.hybrid',    '/sms/hybrid');

/* ── API status ──────────────────────────────────────────── */
app.get('/api/status', async (_req, res) => {
  const lpOk      = checkLeekPay();
  const smsOk = checkSmsProvider();

  let queue = {};
  try { queue = require('./services/queueService').getQueueStatus(); } catch (_) {}

  res.json({
    status   : 'OmniSMS Backend v4.0 running',
    version  : '4.0.0',
    port     : PORT,
    env      : process.env.NODE_ENV || 'development',
    leekpay  : lpOk      ? 'ACTIVE' : 'INACTIVE',
    smsProvider: (() => { try { return require('./services/smsProvider').getProviderStatus().activeProvider; } catch (_) { return 'none'; } })(),
    redis    : process.env.REDIS_URL ? 'CONFIGURED' : 'memory-fallback',
    socketio : 'ACTIVE',
    orgs     : {
      api    : 'MOUNTED',
      campaignSend: String(process.env.ORG_CAMPAIGN_SEND_ENABLED || '').trim().toLowerCase() === 'true' ? 'ENABLED' : 'DISABLED',
      campaignWorker: orgCampaignWorker ? 'ACTIVE' : 'off',
    },
    /* État de service public (maintenance + annonce) — additif, fail-open.
       Consommé par l'app Flutter (service_status_service.dart) et la PWA
       (public/maintenance.js). Aucun compteur ni secret ici. */
    ...(await Promise.resolve(require('./services/serviceState').publicServiceState().catch(() => ({
      maintenance: { enabled: false, message: '', startsAt: null, endsAt: null, blockedSurfaces: [], updatedAt: null },
      announcement: { id: null, title: '', message: '', level: 'info', active: false },
    })))),
    queue,
    time     : new Date().toISOString(),
  });
});

/* ── Diagnostic anti-blocage SIM (simGuard + pool multi-appareils) ──
   Même protection que /api/diag : ADMIN_KEY + x-admin-key. */
app.get('/api/diag/sim-guard', async (req, res) => {
  const _adminKey = String(process.env.ADMIN_KEY || '').trim();
  const _authorized = _adminKey ? timingSafeEq(req.headers['x-admin-key'], _adminKey) : false;
  if (!_authorized) {
    return res.status(_adminKey ? 401 : 200).json({
      version: '4.0.0',
      time   : new Date().toISOString(),
      adminKeyConfigured: !!_adminKey,
      hint   : 'Diagnostic SIM protégé — définir ADMIN_KEY et l\'en-tête x-admin-key.',
    });
  }
  let pool = null;
  try { pool = await require('./services/gatewayPool').poolStatus(); } catch (_) { pool = null; }
  return res.json({
    time  : new Date().toISOString(),
    guard : require('./services/simGuard').diag(),
    pool,
    advice: 'Une SIM bloquée se soigne : réduire le volume, warm-up, multi-SIM, heures creuses — voir docs/ANTI_BLOCAGE_SIM.md',
  });
});

/* ── Diagnostic endpoint (env var audit, no secret values) ── */
app.get('/api/diag', (req, res) => {
  /* FIX sécurité (pentest v11 — MOYEN) : l'audit des variables d'environnement
     (présence, longueurs, préfixes de secrets, état Redis/SMS) n'est plus public.
     Sans ADMIN_KEY configurée → information minimale uniquement ; avec ADMIN_KEY,
     l'en-tête x-admin-key valide (comparaison temps constant) est obligatoire. */
  const _adminKey = String(process.env.ADMIN_KEY || '').trim();
  const _authorized = _adminKey ? timingSafeEq(req.headers['x-admin-key'], _adminKey) : false;
  if (!_authorized) {
    return res.status(_adminKey ? 401 : 200).json({
      version: '4.0.0',
      time   : new Date().toISOString(),
      adminKeyConfigured: !!_adminKey,
      hint   : 'Audit de configuration protégé — définir ADMIN_KEY sur Render et l\'en-tête x-admin-key.',
    });
  }
  // List of all env vars the app uses — report presence/absence without values
  const EXPECTED_VARS = [
    'NODE_ENV', 'PORT', 'JWT_SECRET', 'BACKEND_URL', 'FRONTEND_URL', 'CORS_ORIGIN',
    'FIREBASE_SERVICE_ACCOUNT_JSON',
    'REDIS_URL',
    'GROQ_API_KEY', 'GROQ_WHISPER_MODEL',
    'OFFLINE_SMS_PROVIDER', 'SMS_GATEWAY_LOGIN', 'SMS_GATEWAY_PASSWORD', 'SMS_GATEWAY_SERVER_ADDRESS', 'SMS_GATEWAY_DEVICE_ID',
    'SMSGATE_BASE_URL', 'SMSGATE_USERNAME',
    'SAASPAY_SECRET_KEY', 'SAASPAY_BASE_URL',
    'DEFAULT_PHONE_COUNTRY', 'WHISPER_MODEL', 'WHISPER_LANGUAGE',
  ];

  const envStatus = {};
  EXPECTED_VARS.forEach(k => {
    const v = process.env[k];
    if (!v) {
      envStatus[k] = 'MISSING';
    } else if (k.includes('KEY') || k.includes('SECRET') || k.includes('JSON') || k.includes('URL')) {
      envStatus[k] = `SET (${v.length} chars, starts: ${v.slice(0,4)}...)`;
    } else {
      envStatus[k] = v;
    }
  });

  // Redis real connection state
  let redisRealStatus = 'unknown';
  try {
    const r = require('./services/redis');
    redisRealStatus = r.isMemoryFallback ? 'MemoryStore (Redis unreachable)' : 'Redis connected';
  } catch (_) {}

  // Queue state
  let queueState = {};
  try { queueState = require('./services/queueService').getQueueStatus(); } catch (_) {}

  // Fournisseur SMS (aucun secret)
  const smsDiag = (() => { try { return require('./services/smsProvider').getProviderStatus(); } catch (_) { return {}; } })();

  res.json({
    version         : '4.0.0',
    time            : new Date().toISOString(),
    env             : envStatus,
    redisRealStatus,
    queue           : queueState,
    smsDiag,
    hint: 'This endpoint shows env var presence. Fix any MISSING vars on Render → Environment.',
  });
});

/* ── Direct SMS test (admin key required) — fournisseur actif ── */
app.post('/api/diag/sms-test', async (req, res) => {
  const adminKey = req.headers['x-admin-key'] || req.body?.adminKey;
  const expectedKey = String(process.env.ADMIN_KEY || '').trim();
  if (!expectedKey || !timingSafeEq(adminKey, expectedKey)) {
    return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
  }
  const to   = req.body?.to   || '+22670000001';
  const text = req.body?.text || 'OmniSMS diagnostic test';
  try {
    const { sendSMS } = require('./services/smsProvider');
    const result = await sendSMS(to, text);
    return res.json({ success: !!result.success, provider: result.provider, result });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/* ── Global error handler ────────────────────────────────── */
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const requestId = req.requestId || 'unknown';
  logger.error('Unhandled error', {
    requestId,
    message: err.message,
    path   : req.path,
    method : req.method,
  });

  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'Fichier trop volumineux.', code: 'FILE_TOO_LARGE', requestId });
  }
  if (err.message && err.message.includes('Format non autorisé')) {
    return res.status(415).json({ error: err.message, code: 'UNSUPPORTED_MEDIA_TYPE', requestId });
  }
  if (err.type === 'entity.too.large')    return res.status(413).json({ error: 'Payload too large.', code: 'PAYLOAD_TOO_LARGE', requestId });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.',     code: 'INVALID_JSON',     requestId });
  if (err.message && err.message.includes('CORS')) {
    return res.status(403).json({ error: err.message, code: 'CORS_ERROR', requestId });
  }

  return res.status(err.status || 500).json({
    error    : 'Internal server error.',
    code     : 'INTERNAL_ERROR',
    requestId,
    ...(process.env.NODE_ENV !== 'production' && { detail: err.message }),
  });
});

// 404
app.use((req, res) => {
  res.status(404).json({
    error    : 'Route not found.',
    code     : 'NOT_FOUND',
    path     : req.path,
    requestId: req.requestId,
  });
});

/* ── Socket.IO ───────────────────────────────────────────── */
let io = null;
try {
  const { initSocketIO } = require('./services/socketService');
  io = initSocketIO(server);
  logger.info('[Socket.IO] Initialized successfully.');
} catch (err) {
  logger.error('[Socket.IO] Init failed — real-time disabled.', { error: err.message });
}

/* ── Workers BullMQ ──────────────────────────────────────── */
try {
  const { startWorker, setSocketIO } = require('./workers/transcriptionWorker');
  if (io) setSocketIO(io);
  startWorker();
  logger.info('[Worker] Transcription worker started.');
} catch (err) {
  logger.warn('[Worker] Could not start transcription worker.', { error: err.message });
}

/* ── Reprise des tâches de secours (outbox Firestore, survit aux redémarrages) ── */
try {
  const { startFallbackRecovery } = require('./services/queueService');
  startFallbackRecovery();
} catch (_) { /* non bloquant */ }

/* ── Worker SMS (retry outbound) ─────────────────────────── */
try {
  const { startSmsWorker } = require('./services/smsQueueWorker');
  if (String(process.env.WORKER_IN_WEB_PROCESS || 'true').toLowerCase() === 'true') startSmsWorker();
  logger.info('[Worker] SMS queue worker started.');
} catch (err) {
  logger.warn('[Worker] Could not start SMS worker.', { error: err.message });
}

/* ── Worker campagnes organisation (outbox durable + BullMQ/inline) ──
   Traite les tâches publiées (publishCampaign) : app puis SMS, annulation,
   reprise des échecs, bornes de débit. Le drapeau reste explicite pour ne
   jamais démarrer d'envois organisation sur un environnement non configuré. */
let orgCampaignWorker = null;
try {
  if (String(process.env.ORG_CAMPAIGN_WORKER_ENABLED || 'false').trim().toLowerCase() === 'true') {
    const { createCampaignWorker } = require('./workers/campaignWorker');
    orgCampaignWorker = createCampaignWorker({ db: require('./config/firebase') });
    orgCampaignWorker.start();
    logger.info('[Worker] Org campaign worker started (outbox durable, recovery 30s).');
  } else {
    logger.info('[Worker] Org campaign worker disabled (ORG_CAMPAIGN_WORKER_ENABLED!=true).');
  }
} catch (err) {
  orgCampaignWorker = null;
  logger.warn('[Worker] Could not start org campaign worker.', { error: err.message });
}

/* ── Diagnostic fournisseur SMS au démarrage (logs sûrs, jamais de secret) ── */
try {
  const smsGateway = require('./services/smsGateway');
  smsGateway.logStartupDiagnostic();
} catch (err) {
  logger.warn('[InfiniReach] Impossible d\'émettre le diagnostic de démarrage.', { error: err.message });
}

/* ── Démarrage serveur ───────────────────────────────────── */
server.keepAliveTimeout = 65000;
server.headersTimeout   = 66000;

server.listen(PORT, '0.0.0.0', () => {
  const lpOk       = checkLeekPay();
  const smsOk      = checkSmsProvider();
  const firebaseOk = checkFirebase();
  const redisOk    = checkRedis();
  const jwtOk      = !!process.env.JWT_SECRET;
  const groqOk     = !!process.env.GROQ_API_KEY;

  // Diagnostic fournisseur SMS au démarrage (aucun secret)
  const smsProviderName = (() => { try { return require('./services/smsProvider').getProviderStatus().activeProvider; } catch (_) { return 'none'; } })();

  logger.info('OmniSMS Backend v4.0 started', {
    port    : PORT,
    env     : process.env.NODE_ENV || 'development',
    node    : process.version,
    firebase: firebaseOk ? 'OK' : 'MISSING',
    jwt     : jwtOk      ? 'OK' : 'MISSING',
    smsProvider : smsProviderName,
    redis   : redisOk    ? 'CONFIGURED' : 'MISSING (memory fallback)',
    groq    : groqOk     ? 'OK' : 'MISSING',
  });

  console.log('\n╔══════════════════════════════════════════════════════╗');
  console.log('║       OmniSMS Backend v4.0 — Production             ║');
  console.log('╚══════════════════════════════════════════════════════╝');
  console.log('🚀 Port       : ' + PORT);
  console.log('🌍 ENV        : ' + (process.env.NODE_ENV || 'development'));
  console.log('🔥 Firebase   : ' + (firebaseOk ? '✅ configured' : '❌ MISSING — set FIREBASE_SERVICE_ACCOUNT_JSON'));
  console.log('🔑 JWT        : ' + (jwtOk ? '✅ configured' : '❌ MISSING — set JWT_SECRET'));
  console.log('💳 SaaSPay    : ' + (lpOk
    ? `✅ ACTIVE — ${getPaymentConfigStatus().baseUrl} (webhook ${getPaymentConfigStatus().webhookUrl})`
    : `⚠️  INACTIVE — variables manquantes : ${paymentEnv.getPaymentEnvStatus().missingRequired.join(', ') || 'SAASPAY_SECRET_KEY'}`));
  console.log('📡 SMS provider: ' + (smsOk
    ? `✅ ${smsProviderName}`
    : '⚠️  INACTIF — OFFLINE_SMS_PROVIDER + variables fournisseur requises'));
  console.log('🗄️  Redis      : ' + (redisOk ? '✅ CONFIGURED' : '⚠️  MISSING — using memory fallback (set REDIS_URL on Render)'));
  console.log('🤖 Groq       : ' + (groqOk  ? '✅ ACTIVE — Whisper transcription ready' : '❌ MISSING — set GROQ_API_KEY'));
  console.log('🔌 Socket.IO  : ' + (io ? '✅ ACTIVE' : '❌ INACTIVE'));
  console.log('📊 Diag       : GET /api/diag  (env var audit)');
  console.log('🔬 SMS Test   : POST /api/diag/sms-test  (x-admin-key: ADMIN_KEY requis)');
  console.log('❤️  Health     : GET /health');
  console.log('');
  // Validation des variables d'environnement (warn par défaut ; STRICT_ENV=true → échec du démarrage)
  try { require('./config/envValidation').validateEnvOrThrow(logger); } catch (err) {
    logger.error('[ENV] Arrêt : ' + err.message);
    process.exit(1);
  }
});

/* ── Graceful shutdown ───────────────────────────────────── */
let isShuttingDown = false;

function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info(`Signal ${signal} received — graceful shutdown…`);

  try { if (orgCampaignWorker) orgCampaignWorker.stopRecovery(); } catch (_) {}
  if (io) {
    io.close(() => logger.info('[Socket.IO] Closed.'));
  }

  server.close((err) => {
    if (err) {
      logger.error('Shutdown error', { error: err.message });
      process.exit(1);
    }
    logger.info('Server stopped cleanly.');
    process.exit(0);
  });

  setTimeout(() => {
    logger.warn('Forced shutdown after 30s.');
    process.exit(1);
  }, 30000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception', { error: err.message, stack: err.stack });
  process.exit(1);
});

let _lastRejectionLog = 0;
process.on('unhandledRejection', (reason) => {
  // Journal borné (1/min) : une erreur persistante (ex: quota Redis) ne doit
  // pas générer un log par seconde ni masquer les autres lignes utiles.
  const now = Date.now();
  if (now - _lastRejectionLog < 60000) return;
  _lastRejectionLog = now;
  logger.error('Unhandled promise rejection (log limité 1/min)', { reason: String(reason).slice(0, 300) });
});

module.exports = app;
