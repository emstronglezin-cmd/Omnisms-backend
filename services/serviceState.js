'use strict';
/**
 * OmniSMS — État de service public (maintenance + annonces) et journal d'audit admin.
 *
 * Spécification : Omnisms-frontend/docs/PROMPT_BACKEND_ADMIN_MAINTENANCE.md
 *  - maintenance : une seule ligne de config → Firestore `settings/service`
 *    (enabled/message/startsAt/endsAt/blockedSurfaces/updatedAt/updatedBy) ;
 *  - `enabled` effectif = drapeau actif OU heure courante entre startsAt et
 *    endsAt (calculé à la requête, aucune tâche planifiée) ;
 *  - annonces : collection `announcements` ; l'annonce active la plus récente
 *    est exposée dans GET /api/status ;
 *  - audit admin : collection `admin_audit` (action/target/payload/createdAt) —
 *    payload jamais sensible, IP jamais en clair ;
 *  - lecture publique avec cache court + FAIL-OPEN : si Firestore est
 *    indisponible, l'état renvoyé est « tout normal » (les clients échouent
 *    ouvert de leur côté aussi).
 *
 * Convention projet : AUCUN index composite (requêtes mono-champ + tri
 * mémoire), comme routes/admin.js.
 */

const { logger } = require('../middleware/logger');

const SETTINGS_PATH = { col: 'settings', doc: 'service' };
const ANNOUNCEMENTS_COL = 'announcements';
const AUDIT_COL = 'admin_audit';
const SURFACES = ['android', 'ios', 'web'];
const LEVELS = ['info', 'warning', 'critical'];

/* ── Cache lecture publique (TTL court, fail-open) ────────── */
const CACHE_TTL_MS = Math.max(2000, Math.min(Number(process.env.SERVICE_STATE_CACHE_MS) || 10000, 60000));
let _cache = { at: 0, data: null };

function getDb() {
  try {
    const db = require('../config/firebase');
    if (db._stub) return null;
    return db;
  } catch (_) { return null; }
}

function isSafeId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 500 && !id.includes('/');
}

function isValidIso(v) {
  if (v === null || v === undefined || v === '') return true;
  if (typeof v !== 'string') return false;
  const t = Date.parse(v);
  return Number.isFinite(t);
}

/* ── Maintenance ──────────────────────────────────────────── */
const DEFAULT_MAINTENANCE = Object.freeze({
  enabled: false, message: '', startsAt: null, endsAt: null,
  blockedSurfaces: [], updatedAt: null, updatedBy: null,
});

function normalizeMaintenance(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: d.enabled === true,
    message: typeof d.message === 'string' ? d.message : '',
    startsAt: isValidIso(d.startsAt) ? (d.startsAt || null) : null,
    endsAt: isValidIso(d.endsAt) ? (d.endsAt || null) : null,
    blockedSurfaces: Array.isArray(d.blockedSurfaces) ? d.blockedSurfaces.filter(s => SURFACES.includes(s)) : [],
    updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : null,
    updatedBy: typeof d.updatedBy === 'string' ? d.updatedBy.slice(0, 120) : null,
  };
}

/** Fenêtre planifiée contient-elle `now` ? (les deux bornes requises) */
function inScheduledWindow(state, now) {
  if (!state.startsAt || !state.endsAt) return false;
  const s = Date.parse(state.startsAt), e = Date.parse(state.endsAt);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return false;
  return now >= s && now <= e;
}

/** État EFFECTIF (additif, exposé publiquement — aucun champ interne). */
function effectiveMaintenance(state, now = Date.now()) {
  return {
    enabled: state.enabled === true || inScheduledWindow(state, now),
    message: state.message,
    startsAt: state.startsAt,
    endsAt: state.endsAt,
    blockedSurfaces: state.blockedSurfaces,
    updatedAt: state.updatedAt,
  };
}

async function fetchMaintenanceState(db) {
  const snap = await db.collection(SETTINGS_PATH.col).doc(SETTINGS_PATH.doc).get();
  return normalizeMaintenance(snap.exists ? snap.data() : {});
}

async function readMaintenance(db) {
  if (!db) return DEFAULT_MAINTENANCE;
  try { return await fetchMaintenanceState(db); }
  catch (err) {
    logger.warn('[ServiceState] Lecture maintenance impossible (fail-open)', { error: err.message });
    return DEFAULT_MAINTENANCE;
  }
}

async function writeMaintenance(db, patch, updatedBy) {
  const ref = db.collection(SETTINGS_PATH.col).doc(SETTINGS_PATH.doc);
  const now = new Date().toISOString();
  const current = await fetchMaintenanceState(db).catch(() => ({}));
  const next = normalizeMaintenance({ ...current, ...patch, updatedAt: now, updatedBy: String(updatedBy || 'admin').slice(0, 120) });
  await ref.set(next, { merge: true });
  _cache = { at: 0, data: null };
  return next;
}

/* ── Annonces ─────────────────────────────────────────────── */
function normalizeAnnouncement(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  return {
    title: typeof d.title === 'string' ? d.title.trim().slice(0, 120) : '',
    message: typeof d.message === 'string' ? d.message.trim().slice(0, 500) : '',
    level: LEVELS.includes(d.level) ? d.level : 'info',
    active: d.active === true,
    startsAt: isValidIso(d.startsAt) ? (d.startsAt || null) : null,
    endsAt: isValidIso(d.endsAt) ? (d.endsAt || null) : null,
    createdAt: typeof d.createdAt === 'string' ? d.createdAt : null,
  };
}

/** Annonce active la plus récente (fenêtre temps optionnelle). */
async function readActiveAnnouncement(db, now = Date.now()) {
  if (!db) return { id: null, title: '', message: '', level: 'info', active: false };
  try {
    // Mono-champ (index automatique) + tri mémoire : aucun index composite.
    const snap = await db.collection(ANNOUNCEMENTS_COL).where('active', '==', true).limit(50).get();
    const rows = (snap.docs || [])
      .map(d => ({ id: d.id, ...normalizeAnnouncement(d.data()) }))
      .filter(a => a.title && a.message)
      .filter(a => {
        const s = a.startsAt ? Date.parse(a.startsAt) : null;
        const e = a.endsAt ? Date.parse(a.endsAt) : null;
        if (s !== null && Number.isFinite(s) && now < s) return false;
        if (e !== null && Number.isFinite(e) && now > e) return false;
        return true;
      })
      .sort((x, y) => String(y.createdAt || '').localeCompare(String(x.createdAt || '')));
    const a = rows[0];
    if (!a) return { id: null, title: '', message: '', level: 'info', active: false };
    return { id: a.id, title: a.title, message: a.message, level: a.level, active: true };
  } catch (err) {
    logger.warn('[ServiceState] Lecture annonce impossible (fail-open)', { error: err.message });
    return { id: null, title: '', message: '', level: 'info', active: false };
  }
}

/* ── Lecture publique combinée (cache + fail-open) ────────── */
/** Invalide le cache public (à appeler après toute mutation d'annonce). */
function invalidateCache() { _cache = { at: 0, data: null }; }

async function publicServiceState({ now = Date.now(), force = false } = {}) {
  if (!force && _cache.data && now - _cache.at < CACHE_TTL_MS) {
    const c = _cache.data;
    return { maintenance: effectiveMaintenance(c.maintenance, now), announcement: c.announcement };
  }
  const db = getDb();
  const maintenance = await readMaintenance(db);
  const announcement = await readActiveAnnouncement(db, now);
  _cache = { at: now, data: { maintenance, announcement } };
  return { maintenance: effectiveMaintenance(maintenance, now), announcement };
}

/* ── Journal d'audit admin ────────────────────────────────── */
const SECRET_HINT = /key|secret|token|password|authorization|adminAuth/i;

/** Écrit une ligne d'audit (best-effort : ne doit jamais faire échouer la route). */
async function writeAudit(db, { action, target, payload, actor }) {
  if (!db) return false;
  try {
    const safe = {};
    for (const [k, v] of Object.entries(payload && typeof payload === 'object' ? payload : {})) {
      if (SECRET_HINT.test(k)) continue;                    // jamais de clé/jeton
      safe[k] = typeof v === 'string' ? v.slice(0, 300) : v;
    }
    await db.collection(AUDIT_COL).add({
      action: String(action || 'unknown').slice(0, 80),
      target: String(target || '').slice(0, 200),
      actor: String(actor || 'admin').slice(0, 120),
      payload: safe,
      createdAt: new Date().toISOString(),
    });
    return true;
  } catch (err) {
    logger.warn('[ServiceState] Écriture audit impossible', { error: err.message, action });
    return false;
  }
}

/** Liste paginée (ordre décroissant). Total par agrégat si disponible. */
async function listAudit(db, { page = 1, limit = 50 } = {}) {
  if (!db) return { items: [], total: 0 };
  const offset = (Math.max(1, page) - 1) * limit;
  const cap = Math.min(offset + limit, 1000);
  const snap = await db.collection(AUDIT_COL).orderBy('createdAt', 'desc').limit(cap).get();
  const all = (snap.docs || []).map(d => ({ id: d.id, ...(d.data() || {}) }));
  let total = all.length;
  try {
    const agg = await db.collection(AUDIT_COL).count().get();
    const n = agg && agg.data ? (agg.data().count ?? agg.data().size) : null;
    if (Number.isSafeInteger(n)) total = n;
  } catch (_) { /* agrégat indisponible → approximation page courante */ }
  return { items: all.slice(offset, offset + limit), total };
}

module.exports = {
  SURFACES, LEVELS, SETTINGS_PATH, ANNOUNCEMENTS_COL, AUDIT_COL,
  DEFAULT_MAINTENANCE, normalizeMaintenance, effectiveMaintenance,
  writeMaintenance, readMaintenance, readActiveAnnouncement, publicServiceState,
  invalidateCache, normalizeAnnouncement, isValidIso, isSafeId, writeAudit, listAudit,
};
