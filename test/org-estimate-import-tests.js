'use strict';
const assert = require('assert');
const { segmentsForText, renderBody, estimate } = require('../services/orgCampaignEstimate');
const { parseImport, normalizePhone } = require('../services/orgContactImport');
assert.equal(segmentsForText('a'.repeat(160)).segments, 1);
assert.equal(segmentsForText('a'.repeat(161)).segments, 2);
assert.equal(segmentsForText('^'.repeat(81)).segments, 2); // GSM extension = 2 septets
assert.equal(segmentsForText('é'.repeat(161)).segments, 2); // GSM alphabet
assert.equal(segmentsForText('中'.repeat(70)).segments, 1);
assert.equal(segmentsForText('中'.repeat(71)).segments, 2);
assert.equal(segmentsForText('😀'.repeat(36)).segments, 2); // 72 UTF-16 units
assert.equal(renderBody('Bonjour {prenom} {nom} {classe}', {displayName:'Awa Traoré',customFields:{classe:'CP'}}), 'Bonjour Awa Traoré CP');
const rows = [
 {phoneE164:'+22670000000',displayName:'Awa',linkedUserUid:'uid'},
 {phoneE164:'+22670000001',displayName:'B',linkedUserUid:null},
 {phoneE164:'+22670000001',displayName:'B',linkedUserUid:null},
 {phoneE164:'+22670000002',displayName:'C',optedOut:true},
];
assert.deepEqual(estimate({body:'Bonjour',contacts:rows,channelPolicy:'app_then_sms'}), { uniqueRecipients:2,optedOut:1,segmentDistribution:[{encoding:'GSM7',segments:1,recipients:2}],worstCaseCredits:2,probableCredits:1 });
assert.equal(estimate({body:'Bonjour',contacts:rows,channelPolicy:'app_only'}).worstCaseCredits,0);
assert.equal(normalizePhone('70000000','BF'),'+22670000000');
assert.equal(normalizePhone('invalid','BF'),null);
const csv = Buffer.from('name,phone,tags,classe\nAwa,70000000,parents|CP,CP\nDuplicate,+22670000000,,CP\nNoPhone,xxx,,\n,70000001,,\n');
const parsed = parseImport(csv,{region:'BF'});
assert.equal(parsed.contacts.length,1); assert.equal(parsed.contacts[0].customFields.classe,'CP');
assert.equal(parsed.duplicates,1); assert.equal(parsed.invalid.length,2);
assert.throws(() => parseImport(Buffer.alloc(5*1024*1024+1)), /volumineux/);
console.log('Estimation, segments, opt-out et CSV : PASS (tests unitaires simulés)');
