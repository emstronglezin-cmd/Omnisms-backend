'use strict';
const assert = require('assert');
const { normalizeBackendUrl } = require('../config/backendUrl');
let env = { RENDER_EXTERNAL_URL: 'https://example.onrender.com/' };
assert.equal(normalizeBackendUrl(env).source, 'RENDER_EXTERNAL_URL');
assert.equal(env.BACKEND_URL, 'https://example.onrender.com');
const { validateEnv } = require('../config/envValidation');
const validation = validateEnv({ ...env, JWT_SECRET: 'x'.repeat(40), FIREBASE_SERVICE_ACCOUNT_JSON: '{}' });
assert(!validation.errors.some(x => x.includes('BACKEND_URL')));
env = { BACKEND_URL: 'https://explicit.example/base', RENDER_EXTERNAL_URL: 'https://example.onrender.com' };
assert.equal(normalizeBackendUrl(env).source, 'BACKEND_URL');
assert.equal(env.BACKEND_URL, 'https://explicit.example/base');
for (const url of ['', 'http://example.com', 'https://user:pass@example.com', 'https://example.com/path', 'not-a-url', 'https://example.com/?x=1']) {
  env = { RENDER_EXTERNAL_URL: url }; assert.equal(normalizeBackendUrl(env).source, null); assert.equal(env.BACKEND_URL, undefined);
}
const source = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
assert(!source.includes('process.env.REDIS_URL.slice('), 'startup must not print a Redis credential prefix');
console.log('Backend URL configuration: PASS (explicit priority, Render HTTPS fallback, no Redis URL in startup)');
