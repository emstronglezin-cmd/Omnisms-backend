'use strict';
const assert = require('assert');
const http = require('http');
const express = require('express');
const crypto = require('crypto');
process.env.NODE_ENV = 'test';
const data = new Map();
function ref(col, id) { const key = `${col}/${id}`; return { key, async get() { return snap(key); } }; }
function snap(key) { return { exists: data.has(key), data: () => structuredClone(data.get(key)) }; }
const db = {
 collection: col => ({ doc: id => ref(col, id) }),
 async runTransaction(fn) {
  const writes = [];
  const tx = { get: async r => snap(r.key),
    set: (r, d, opt) => writes.push(() => data.set(r.key, opt?.merge ? { ...data.get(r.key), ...structuredClone(d) } : structuredClone(d))),
    update: (r, d) => writes.push(() => data.set(r.key, { ...data.get(r.key), ...structuredClone(d) })),
    delete: r => writes.push(() => data.delete(r.key)) };
  const result = await fn(tx); writes.forEach(f => f()); return result;
 }
};
const auth = (req, res, next) => { if (!req.headers.authorization) return res.status(401).json({error:'auth'}); req.user = {uid:req.headers.authorization}; next(); };
for (const [p, exports] of [['../config/firebase',db],['../middleware/firebaseAuth',auth]]) { const id=require.resolve(p); require.cache[id]={id,filename:id,loaded:true,exports}; }
const app = express(); app.use(express.json()); app.use('/api/me', require('../routes/me'));
const server = http.createServer(app);
(async () => {
 await new Promise(r=>server.listen(0,'127.0.0.1',r)); const root=`http://127.0.0.1:${server.address().port}/api/me`;
 const call = async (method, path, body, user) => { const res=await fetch(root+path,{method,headers:{'content-type':'application/json',...(user?{authorization:user}:{})},...(body?{body:JSON.stringify(body)}:{})}); return {status:res.status,json:await res.json()}; };
 const { withAvatarFields } = require('../services/profileSerializer');
 assert.equal(withAvatarFields({fcmTokens:['private'],fcmToken:'private'}).fcmTokens, undefined);
 assert.equal(withAvatarFields({fcmTokens:['private'],fcmToken:'private'}).fcmToken, undefined);
 const token='test-token-0123456789abcdef', hash=crypto.createHash('sha256').update(token).digest('hex');
 data.set('users/u1',{displayName:'test'}); data.set('users/u2',{});
 assert.equal((await call('POST','/push-token',{fcmToken:token,platform:'android'})).status,401);
 assert.equal((await call('POST','/push-token',{fcmToken:'x',platform:'android'},'u1')).status,400);
 assert.equal((await call('POST','/push-token',{fcmToken:token,platform:'invalid'},'u1')).status,400);
 assert.equal((await call('POST','/push-token',{fcmToken:token,platform:'android'},'u1')).status,200);
 assert.equal((await call('POST','/push-token',{fcmToken:token,platform:'ios'},'u1')).status,200);
 assert.equal(data.get('users/u1').fcmTokens.length,1); assert.equal(data.get('users/u1').fcmTokens[0].platform,'ios');
 assert.equal(data.get('device_tokens/'+hash).uid,'u1');
 assert.equal((await call('GET','/',null,'u1')).json.fcmTokens,undefined);
 assert.equal((await call('DELETE','/push-token',{fcmToken:token},'u2')).status,403);
 assert.equal((await call('POST','/push-token',{fcmToken:token,platform:'android'},'u2')).status,200);
 assert.equal(data.get('users/u1').fcmTokens.length,0); assert.equal(data.get('device_tokens/'+hash).uid,'u2');
 assert.equal((await call('DELETE','/push-token',{fcmToken:token},'u2')).status,200);
 assert.equal(data.get('users/u2').fcmTokens.length,0); assert.equal(data.has('device_tokens/'+hash),false);
 assert.equal((await call('DELETE','/push-token',{fcmToken:token},'u2')).status,200);
 console.log('Push token integration: PASS (auth, validation, dedup, reassignment, logout, no token disclosure)');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>server.close(() => process.exit(process.exitCode || 0)));
