'use strict';
/**
 * OmniSMS — simGuard : politique anti-blocage opérateur pour les SIM passerelles.
 *
 * Les opérateurs (Orange BF, Moov, Telmob…) suspendent les SIM qui envoient du
 * volume « non humain » : rafales à intervalle fixe, envois nocturnes, volume
 * qui démarre à centaines/jour sur une SIM neuve, contenu identique en masse.
 * Ce service implémente les défenses côté backend :
 *
 *   1. HEURES CREUSES : aucun envoi organisation pendant la fenêtre configurée
 *      (défaut 22h-06h, heure du pays de la SIM). Les envois sont DIFFÉRÉS au
 *      matin (retryAfterMs), jamais abandonnés.
 *   2. WARM-UP PROGRESSIF : une SIM neuve ne peut pas dépasser un plafond
 *      quotidien qui monte progressivement (50/jour → +50/jour → plafond).
 *   3. JITTER : l'intervalle entre deux envois d'un même appareil est
 *      randomisé — des intervalles parfaitement fixes sont un signal robotique.
 *   4. ROTATION MULTI-SIM : via services/gatewayPool.js (déjà présent) — le
 *      volume est réparti sur plusieurs appareils, avec failover et circuit
 *      breaker. Le worker campagnes y est désormais raccordé.
 *
 * Activation explicite : SIM_GUARD_ENABLED=true (aucun changement de
 * comportement des parcours existants sinon). Burkina Faso = UTC+0 sans DST :
 * SIM_TZ_OFFSET_MINUTES=0 par défaut.
 *
 * Toutes les fonctions sont pures ou injectables (rng) pour les tests.
 */

const { logger } = require('../middleware/logger');

function isEnabled() {
  return String(process.env.SIM_GUARD_ENABLED || '').trim().toLowerCase() === 'true';
}

function num(v, def, min, max) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
}

/** Fenêtre nocturne : "22-06" (peut traverser minuit), "" ou "off" → désactivée. */
function parseQuietHours() {
  const raw = String(process.env.SIM_QUIET_HOURS || '').trim();
  if (!raw || raw.toLowerCase() === 'off' || raw.toLowerCase() === 'none') return null;
  const m = /^(\d{1,2})\s*[-–]\s*(\d{1,2})$/.exec(raw);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (start < 0 || start > 23 || end < 0 || end > 23 || start === end) return null;
  return { start: start * 60, end: end * 60, label: raw };
}

const QUIET_MARGIN_MS = num(process.env.SIM_QUIET_MARGIN_MS, 30000, 0, 15 * 60000);
const TZ_OFFSET_MIN = num(process.env.SIM_TZ_OFFSET_MINUTES, 0, -720, 840);

/**
 * Heures creuses : l'envoi est-il autorisé maintenant ?
 * @returns {{allowed:true} | {allowed:false, retryAfterMs:number, reason:'quiet_hours', until:string}}
 */
function checkSendWindow({ now = Date.now(), rng = Math.random } = {}) {
  if (!isEnabled()) return { allowed: true };
  const window = parseQuietHours();
  if (!window) return { allowed: true };
  void rng;
  const minutesOfDay = Math.floor(((now / 60000) + TZ_OFFSET_MIN) % 1440);
  const inWindow = window.start < window.end
    ? (minutesOfDay >= window.start && minutesOfDay < window.end)
    : (minutesOfDay >= window.start || minutesOfDay < window.end); // traverse minuit
  if (!inWindow) return { allowed: true };
  const minutesLeft = (window.end - minutesOfDay + 1440) % 1440;
  const retryAfterMs = minutesLeft * 60000 + QUIET_MARGIN_MS;
  logger.info('[SimGuard] Heures creuses — envoi différé', { window: window.label, deferMinutes: Math.ceil(retryAfterMs / 60000) });
  return { allowed: false, retryAfterMs, reason: 'quiet_hours', until: new Date(now + retryAfterMs).toISOString() };
}

/* ── Warm-up progressif ────────────────────────────────────── */
const WARMUP_START_CAP = num(process.env.SIM_WARMUP_START_CAP, 50, 1, 100000);
const WARMUP_DAILY_INCREMENT = num(process.env.SIM_WARMUP_DAILY_INCREMENT, 50, 1, 100000);
const WARMUP_ENABLED = String(process.env.SIM_WARMUP_ENABLED || '').trim().toLowerCase() === 'true';

function dayFloor(ts) { return Math.floor(ts / 86400000); }

/**
 * Capacité quotidienne EFFECTIVE d'un appareil/SIM :
 *   min(dailyCapacity, START + INCREMENT × jours écoulés depuis l'activation)
 * La date de référence est device.activatedAt || device.createdAt.
 * @returns {{cap:number, day:number, warmedUp:boolean, baseCap:number}}
 */
function warmUpCapFor(device, { now = Date.now() } = {}) {
  const baseCap = Number(device && (device.dailyCapacity || device.capacity)) || 500;
  if (!isEnabled() || !WARMUP_ENABLED) return { cap: baseCap, day: 0, warmedUp: true, baseCap };
  const startRaw = device && (device.activatedAt || device.createdAt);
  const startMs = startRaw ? new Date(startRaw).getTime() : NaN;
  if (!Number.isFinite(startMs)) return { cap: Math.min(baseCap, WARMUP_START_CAP), day: 0, warmedUp: false, baseCap };
  const day = Math.max(0, dayFloor(now) - dayFloor(startMs));
  const ramp = WARMUP_START_CAP + WARMUP_DAILY_INCREMENT * day;
  const cap = Math.min(baseCap, ramp);
  return { cap, day, warmedUp: cap >= baseCap, baseCap };
}

/* ── Jitter anti-pattern ───────────────────────────────────── */
const JITTER_FACTOR = num(process.env.SIM_JITTER_FACTOR, 0.5, 0, 5);

/** Intervalle entre deux envois d'un appareil, randomisé (jamais identique). */
function jitteredIntervalMs(baseMs, { rng = Math.random } = {}) {
  const base = Math.max(0, Number(baseMs) || 0);
  if (!isEnabled() || base <= 0) return base;
  return Math.round(base * (1 + rng() * JITTER_FACTOR));
}

/* ── Composition avec le throttle organisation ─────────────── */
/**
 * Enveloppe un throttle {reserveSlot} : les heures creuses s'appliquent AVANT.
 * La tâche est différée (retryAfterMs), jamais perdue — le worker recharge
 * la tâche via l'outbox (retry « prouvé avant envoi », sans coût de crédit).
 */
function composeThrottle(inner) {
  if (!inner || typeof inner.reserveSlot !== 'function') throw new TypeError('composeThrottle requires a throttle with reserveSlot');
  return {
    __simGuard: true,
    reserveSlot: async (db, opts = {}) => {
      const window = checkSendWindow({ now: opts.now ?? Date.now(), rng: opts.rng });
      if (!window.allowed) return window;
      return inner.reserveSlot(db, opts);
    },
  };
}

/* ── Diagnostic (aucun secret) ─────────────────────────────── */
function diag() {
  const window = parseQuietHours();
  return {
    enabled: isEnabled(),
    quietHours: window ? { window: window.label, tzOffsetMinutes: TZ_OFFSET_MIN } : 'off',
    warmUp: WARMUP_ENABLED ? { startCap: WARMUP_START_CAP, dailyIncrement: WARMUP_DAILY_INCREMENT } : 'off',
    jitterFactor: isEnabled() ? JITTER_FACTOR : 0,
  };
}

module.exports = {
  isEnabled,
  checkSendWindow,
  warmUpCapFor,
  jitteredIntervalMs,
  composeThrottle,
  diag,
  // exposition pour les tests
  _config: () => ({
    QUIET_MARGIN_MS, TZ_OFFSET_MIN,
    WARMUP_START_CAP, WARMUP_DAILY_INCREMENT, WARMUP_ENABLED: isEnabled() && WARMUP_ENABLED,
    JITTER_FACTOR,
  }),
};
