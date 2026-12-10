'use strict';
const { parse } = require('csv-parse/sync');
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const MAX_BYTES = 5 * 1024 * 1024;

function normalizePhone(input, region = process.env.DEFAULT_PHONE_REGION || 'BF') {
  if (typeof input !== 'string' || !input.trim() || !/^[A-Z]{2}$/.test(region)) return null;
  try {
    const parsed = parsePhoneNumberFromString(input.trim(), region);
    return parsed && parsed.isValid() ? parsed.number : null;
  } catch (_) { return null; }
}

// Parses and validates only; the caller persists contacts transactionally and
// checks duplicates already present in Firestore. No network or SMS side effect.
function parseImport(buffer, { region = process.env.DEFAULT_PHONE_REGION || 'BF', maxRows = null } = {}) {
  if (maxRows !== null && (!Number.isSafeInteger(maxRows) || maxRows < 1)) throw Object.assign(new Error('Limite invalide.'), { code: 'INVALID_ARGUMENT' });
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_BYTES) throw Object.assign(new Error('Fichier CSV trop volumineux.'), { code: 'IMPORT_TOO_LARGE' });
  let rows, headerSeen=false;
  try {
    rows = parse(buffer, { bom: true, columns: headers => {
      headerSeen=true;
      if (!headers.includes('name') || !headers.includes('phone') || new Set(headers).size !== headers.length || headers.some(h => ['__proto__','prototype','constructor'].includes(h))) throw new Error('invalid headers');
      return headers;
    }, skip_empty_lines: true, trim: true, max_record_size: 65536, relax_column_count: false, ...(maxRows ? { to: maxRows } : {}) });
  } catch (_) { throw Object.assign(new Error('CSV invalide.'), { code: 'INVALID_CSV' }); }
  if(!headerSeen) throw Object.assign(new Error('En-têtes CSV requis.'), { code: 'INVALID_CSV' });
  const contacts = [], invalid = [], seen = new Set();
  let duplicates = 0;
  for (const [index, row] of rows.entries()) {
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    const phone = normalizePhone(row.phone, region);
    if (!name || name.length > 200 || !phone) {
      invalid.push({ row: index + 2, reason: !name ? 'name requis' : name.length > 200 ? 'name trop long' : 'phone invalide' });
      continue;
    }
    const tags=String(row.tags || '').split(/[|;]/).map(x=>x.trim()).filter(Boolean);
    const fields=Object.entries(row).filter(([key])=>!['name','phone','tags'].includes(key));
    if(tags.length>50 || tags.some(x=>x.length>80) || fields.length>50 || fields.some(([key,value])=>!(/^[\p{L}\p{N}_ -]{1,80}$/u.test(key)) || String(value).length>1000)) {
      invalid.push({row:index+2,reason:'tags ou champs libres invalides'}); continue;
    }
    if (seen.has(phone)) { duplicates++; continue; }
    seen.add(phone);
    const customFields = {};
    for (const [key, value] of fields) customFields[key] = String(value);
    contacts.push({ displayName: name, phoneE164: phone, tags,
      customFields, optedOut: false, optedOutAt: null, source: 'csv', linkedUserUid: null });
  }
  return { contacts, duplicates, invalid, rowCount: rows.length };
}
module.exports = { normalizePhone, parseImport, MAX_BYTES };
