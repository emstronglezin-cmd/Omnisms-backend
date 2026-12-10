'use strict';
/** Resolve the external origin supplied by Render only if no URL was configured.
 * Never silently override a configured URL, even if it is malformed. */
function normalizeBackendUrl(env = process.env) {
  if (String(env.BACKEND_URL || '').trim()) return { source: 'BACKEND_URL' };
  const raw = String(env.RENDER_EXTERNAL_URL || '').trim();
  if (!raw) return { source: null };
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return { source: null };
    env.BACKEND_URL = parsed.origin;
    return { source: 'RENDER_EXTERNAL_URL' };
  } catch (_) { return { source: null }; }
}
module.exports = { normalizeBackendUrl };
