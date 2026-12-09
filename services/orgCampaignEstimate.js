'use strict';
const { gsm7Units } = require('./segmentCalculator');

function segmentsForText(text) {
  const value = String(text ?? '');
  const gsm = gsm7Units(value);
  // UCS-2/SMS counts UTF-16 code units, so supplementary Unicode characters
  // occupy two units (not one JavaScript code point).
  const units = gsm === null ? value.length : gsm;
  const single = gsm === null ? 70 : 160;
  const multi = gsm === null ? 67 : 153;
  return { encoding: gsm === null ? 'UCS2' : 'GSM7', units,
    segments: units === 0 ? 0 : units <= single ? 1 : Math.ceil(units / multi) };
}

function renderBody(template, contact) {
  const pieces = String(contact.displayName || '').trim().split(/\s+/).filter(Boolean);
  const custom = contact.customFields && typeof contact.customFields === 'object' ? contact.customFields : {};
  const values = { ...custom, prenom: pieces[0] || '', nom: pieces.slice(1).join(' ') };
  return String(template).replace(/\{([\p{L}\p{N}_-]+)\}/gu, (match, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key] ?? '') : match);
}

function estimate({ body, contacts, channelPolicy }) {
  if (typeof body !== 'string' || !body.trim() || !Array.isArray(contacts) ||
      !['app_then_sms', 'sms_only', 'app_only'].includes(channelPolicy)) throw new TypeError('Invalid estimate input');
  const unique = new Map();
  for (const contact of contacts) {
    if (!contact || !contact.phoneE164) continue;
    const previous = unique.get(contact.phoneE164);
    // An opt-out is never silently lost if data contains duplicate numbers.
    if (!previous || contact.optedOut === true) unique.set(contact.phoneE164, contact);
  }
  let optedOut = 0, worstCaseCredits = 0, probableCredits = 0;
  const distributions = new Map();
  for (const contact of unique.values()) {
    if (contact.optedOut === true) { optedOut++; continue; }
    const analysis = segmentsForText(renderBody(body, contact));
    const key = `${analysis.encoding}:${analysis.segments}`;
    const entry = distributions.get(key) || { encoding: analysis.encoding, segments: analysis.segments, recipients: 0 };
    entry.recipients++; distributions.set(key, entry);
    if (channelPolicy !== 'app_only') worstCaseCredits += analysis.segments;
    if (channelPolicy === 'sms_only' || (channelPolicy === 'app_then_sms' && !contact.linkedUserUid)) probableCredits += analysis.segments;
  }
  return { uniqueRecipients: unique.size - optedOut, optedOut,
    segmentDistribution: [...distributions.values()], worstCaseCredits, probableCredits };
}
module.exports = { segmentsForText, renderBody, estimate };
