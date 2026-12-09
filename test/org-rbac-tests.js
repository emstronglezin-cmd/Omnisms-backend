'use strict';
const assert = require('assert');
const express = require('express');
const http = require('http');
const roles = { owner: 'owner', admin: 'admin', sender: 'sender', unknown: 'invalid' };
const db = { collection: () => ({ doc: id => ({
  async get() { return { id, exists: id === 'org1', data: () => ({ name: 'Example' }) }; },
  collection: () => ({ doc: uid => ({ async get() { return { exists: !!roles[uid], data: () => ({ role: roles[uid] }) }; } }) }),
}) }) };
const key = require.resolve('../config/firebase');
require.cache[key] = { id: key, filename: key, loaded: true, exports: db };
const requireOrgRole = require('../middleware/requireOrgRole');
const app = express();
app.use((req, _res, next) => { if (req.headers.authorization) req.user = { uid: req.headers.authorization }; next(); });
app.post('/orgs/:orgId/invite', requireOrgRole(['admin']), (req, res) => res.json({ org: req.org.id, role: req.org.role }));
app.get('/orgs/:orgId', requireOrgRole(['sender']), (_req, res) => res.json({ ok:true }));
const server = http.createServer(app);
(async () => {
 await new Promise(r => server.listen(0, '127.0.0.1', r));
 const url = `http://127.0.0.1:${server.address().port}`;
 const post = async (org, token) => (await fetch(`${url}/orgs/${org}/invite`, {method:'POST',headers:token?{authorization:token}:{}})).status;
 assert.equal(await post('org1'),401);
 assert.equal(await post('org1','sender'),403);
 assert.equal(await post('org1','admin'),200);
 assert.equal(await post('org1','owner'),200);
 assert.equal(await post('org1','unknown'),403);
 assert.equal(await post('missing','owner'),404);
 assert.throws(() => requireOrgRole(['bad']));
 console.log('RBAC org : PASS (401, roles, owner/admin, sender refusé, masquage organisation)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close(()=>process.exit(process.exitCode||0)));
