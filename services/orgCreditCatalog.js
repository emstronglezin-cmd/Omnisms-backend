'use strict';
/** Server-owned organization packs. No implicit commercial pricing. */
function unavailable() { return Object.assign(new Error('Organization credit catalog unavailable'), { code: 'CATALOG_UNAVAILABLE' }); }
function loadCatalog(raw = process.env.ORG_CREDIT_PACKS_JSON) {
  if (typeof raw !== 'string' || !raw.trim() || Buffer.byteLength(raw, 'utf8') > 16384) throw unavailable();
  let items;
  try { items = JSON.parse(raw); } catch (_) { throw unavailable(); }
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) throw unavailable();
  const ids = new Set();
  return items.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).some(k => !['id','credits','amount','currency'].includes(k)) ||
        typeof item.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(item.id) || ids.has(item.id) ||
        !Number.isSafeInteger(item.credits) || item.credits < 1 || item.credits > 10000000 ||
        !Number.isSafeInteger(item.amount) || item.amount < 1 || item.amount > 1000000000 ||
        item.currency !== 'XOF') throw unavailable();
    ids.add(item.id);
    return { id:item.id, credits:item.credits, amount:item.amount, currency:item.currency };
  });
}
function getPack(id, raw) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw Object.assign(new Error('Invalid pack'), { code:'INVALID_PACK' });
  const pack=loadCatalog(raw).find(item=>item.id===id);
  if (!pack) throw Object.assign(new Error('Unknown pack'), { code:'PACK_NOT_FOUND' });
  return pack;
}
module.exports={loadCatalog,getPack};
