'use strict';

// Routes autonomes, non montées tant que la couche organisation est incomplète.
const express = require('express');
const { body, validationResult } = require('express-validator');
const db = require('../config/firebase');
const auth = require('../middleware/firebaseAuth');
const requireOrgRole = require('../middleware/requireOrgRole');
const { logger } = require('../middleware/logger');
const router = express.Router();
const types = ['school', 'association', 'worship', 'business', 'ngo', 'other'];
const policies = ['app_then_sms', 'sms_only', 'app_only'];
const validate = (req, res, next) => validationResult(req).isEmpty() ? next() : res.status(400).json({ code: 'INVALID_INPUT', message: 'Données invalides.' });
const settingsValidation = [
  body('settings').optional().isObject({ strict: true }),
  body('settings.senderName').optional().isString().isLength({ min: 1, max: 80 }),
  body('settings.defaultChannelPolicy').optional().isIn(policies),
  body('settings.timezone').optional().isString().isLength({ min: 1, max: 100 }).custom(v => { try { Intl.DateTimeFormat('fr', { timeZone: v }); return true; } catch (_) { return false; } }),
];
const fail = (res, err) => { logger.error('[Org] Opération impossible', { error: err.message }); return res.status(503).json({ code:'ORG_UNAVAILABLE', message:'Service indisponible.' }); };
router.use(auth);

router.post('/', [body('name').isString().trim().isLength({min:1,max:200}), body('type').isIn(types), ...settingsValidation], validate, async (req, res) => {
  try {
    const ref = db.collection('organizations').doc();
    const member = ref.collection('members').doc(req.user.uid);
    const now = new Date().toISOString();
    const supplied = req.body.settings || {};
    const organization = { name:req.body.name, type:req.body.type, ownerUid:req.user.uid, createdAt:now, plan:'free',
      settings:{ senderName:supplied.senderName || req.body.name, defaultChannelPolicy:supplied.defaultChannelPolicy || 'app_then_sms', timezone:supplied.timezone || 'UTC' }, stats:{} };
    await db.runTransaction(async tx => {
      tx.create(ref, organization);
      tx.create(member, { uid:req.user.uid, orgId:ref.id, role:'owner', invitedBy:req.user.uid, joinedAt:now, phoneE164:req.user.phone || null });
    });
    return res.status(201).json({ id:ref.id, ...organization });
  } catch (err) { return fail(res, err); }
});

router.get('/', async (req, res) => {
  try {
    const n = Number(req.query.limit || 50);
    if (!Number.isInteger(n) || n < 1 || n > 100) return res.status(400).json({code:'INVALID_INPUT',message:'Limite invalide.'});
    // FIX « organisations disparues » : l'ancienne requête combinait
    // collectionGroup('members') + where('uid') + orderBy('orgId') → index
    // composite COLLECTION_GROUP requis. Si cet index n'est pas déployé dans
    // le projet Firebase, la liste échouait (503) ALORS QUE la création
    // marchait : l'app affichait l'org depuis son état local puis, après
    // relance, une liste vide. On interroge désormais SANS orderBy ni curseur
    // (aucun index composite requis — une simple égalité + limit), puis on
    // trie en mémoire. Le fichier firestore.indexes.json reste présent pour
    // les autres usages mais la route n'en dépend plus.
    const snap = await db.collectionGroup('members').where('uid','==',req.user.uid).limit(100).get();
    const orgIds = [...new Set((snap.docs || []).map(m => m.data().orgId).filter(Boolean))];
    const docs = await Promise.all(orgIds.map(id => db.collection('organizations').doc(String(id)).get()));
    const items = docs.filter(d => d.exists)
      .map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, n);
    return res.json({items, nextCursor: null});
  } catch (err) { return fail(res, err); }
});

router.get('/:orgId', requireOrgRole(['sender']), (req, res) => {
  const { role, ...org } = req.org;
  return res.json(org);
});

/* ── Liste des membres ───────────────────────────────────────
   GET /:orgId/members — tout membre (sender+) peut consulter la liste.
   Le téléphone est masqué (PII) : seule la fin du numéro est visible. */
router.get('/:orgId/members', requireOrgRole(['sender']), async (req, res) => {
  try {
    const snap = await req.orgRef.collection('members').orderBy('joinedAt').limit(200).get();
    const items = (snap.docs || []).map(d => {
      const m = d.data() || {};
      const phone = typeof m.phoneE164 === 'string' ? m.phoneE164 : null;
      return {
        uid      : m.uid || d.id,
        role     : m.role || null,
        joinedAt : m.joinedAt || null,
        phoneMask: phone ? phone.slice(0, Math.max(4, phone.length - 4)).replace(/\d/g, '*') + phone.slice(-4) : null,
      };
    });
    return res.json({ items, total: items.length });
  } catch (err) { return fail(res, err); }
});

/* ── Message à l'organisation ────────────────────────────────
   POST /:orgId/messages {content} — un membre (sender+) écrit UNE fois,
   tous les AUTRES membres reçoivent une copie :
   - membre online (présence Redis + socket) → statut 'sent' + émission Socket.IO
     immédiate dans sa conversation avec l'expéditeur ;
   - membre offline → statut 'pending' (livré par deliverPendingMessages à la
     reconnexion) + notification push FCM audible.
   Aucun doublon : ids de documents déterministes (org-<msgId>-<uid>).
   Identité conservée : senderId/senderName dans chaque copie.
   Non public : seuls les membres de l'org reçoivent une copie — la route est
   réservée aux membres (requireOrgRole) et ne s'appuie sur aucune lecture
   publique. L'original est conservé dans organizations/{id}/messages. */
router.post('/:orgId/messages', requireOrgRole(['sender']), [
  body('content').isString().trim().isLength({ min: 1, max: 2000 }),
], validate, async (req, res) => {
  try {
    const content = req.body.content.trim();
    const now = new Date().toISOString();
    const senderUid = req.user.uid;
    const senderName = req.user.name || req.org.name || null;

    // Source de vérité : le message org lui-même (audit + déduplication).
    const orgMsgRef = req.orgRef.collection('messages').doc();
    const orgMsgId = orgMsgRef.id;
    await orgMsgRef.set({
      senderUid, senderName, orgId: req.org.id,
      content, type: 'text', createdAt: now,
    });

    const socketSvc = require('../services/socketService');
    const pushService = require('../services/pushService');

    const membersSnap = await req.orgRef.collection('members').limit(200).get();
    const memberUids = (membersSnap.docs || [])
      .map(d => (d.data() || {}).uid || d.id)
      .filter(uid => uid && uid !== senderUid);

    const delivered = [];
    for (const uid of memberUids) {
      // ID déterministe → une reprise/relance ne peut pas créer de doublon.
      const docId = `org-${orgMsgId}-${String(uid).replace(/[^a-zA-Z0-9_-]/g, '')}`;
      try {
        let online = false;
        try { online = await socketSvc.isUserOnline(uid) === true; } catch (_) {}
        const copy = {
          senderId       : senderUid,
          senderName,
          receiverId     : uid,
          orgId          : req.org.id,
          orgMessageId   : orgMsgId,
          conversationId : [senderUid, uid].sort().join('-'),
          content, type: 'text', channel: 'app',
          status         : online ? 'sent' : 'pending',
          reactions      : [],
          createdAt      : now, updatedAt: now,
        };
        await db.collection('messages').doc(docId).set(copy);
        if (online) {
          try { socketSvc.emitToUser(uid, 'message:receive', { ...copy, id: docId }); } catch (_) {}
        } else {
          try {
            pushService.sendPushToUser(uid, {
              title: 'OmniSMS',
              body : `${senderName || 'Nouveau message'} · ${req.org.name}: ${content.slice(0, 100)}`,
              data : { type: 'new_message', messageId: docId, conversationId: copy.conversationId, senderId: senderUid, orgId: req.org.id, channel: 'app' },
            }).catch(() => {});
          } catch (_) {}
        }
        delivered.push({ uid, status: online ? 'sent' : 'pending' });
      } catch (memberErr) {
        // Un destinataire indisponible n'empêche jamais la diffusion aux autres.
        logger.warn('[Org] Copie membre impossible', { orgId: req.org.id, orgMsgId, uid, error: memberErr.message });
        delivered.push({ uid, status: 'failed', error: memberErr.message });
      }
    }
    const sent = delivered.filter(d => d.status === 'sent').length;
    const pending = delivered.filter(d => d.status === 'pending').length;
    const failed = delivered.filter(d => d.status === 'failed').length;
    logger.info('[Org] Message diffusé aux membres', { orgId: req.org.id, orgMsgId, senderUid, sent, pending, failed });
    return res.status(201).json({ orgMessageId: orgMsgId, recipients: delivered, sent, pending, failed });
  } catch (err) { return fail(res, err); }
});
router.patch('/:orgId', requireOrgRole(['admin']), [body('name').optional().isString().trim().isLength({min:1,max:200}), body('type').optional().isIn(types), ...settingsValidation], validate, async (req, res) => {
  try {
    const patch = {};
    if (req.body.name !== undefined) patch.name = req.body.name;
    if (req.body.type !== undefined) patch.type = req.body.type;
    if (req.body.settings) for (const k of ['senderName','defaultChannelPolicy','timezone']) if (req.body.settings[k] !== undefined) patch[`settings.${k}`] = req.body.settings[k];
    if (Object.keys(patch).length) await req.orgRef.update(patch);
    const snap = await req.orgRef.get();
    return res.json({ id:snap.id,...snap.data() });
  } catch (err) { return fail(res, err); }
});
// Until the OTP invitation transport is integrated, unknown numbers fail closed.
// No SMS is sent by these isolated routes.
router.post('/:orgId/members/invite', requireOrgRole(['admin']), [
  body('phoneE164').isString().custom(v => /^\+[1-9]\d{6,14}$/.test(v) && require('../services/orgContactImport').normalizePhone(v) === v),
  body('role').isIn(['admin','sender']),
], validate, async (req,res) => {
  try {
    const users=await db.collection('users').where('phone','==',req.body.phoneE164).limit(3).get();
    const candidates=users.docs.filter(d=>{const u=d.data();return u.deleted!==true&&u.phoneVerified===true;});
    if(candidates.length===0)return res.status(503).json({code:'INVITATION_SMS_UNAVAILABLE',message:'Invitation par SMS indisponible.'});
    if(candidates.length!==1)return res.status(409).json({code:'AMBIGUOUS_PHONE',message:'Compte non identifiable.'});
    const user=candidates[0], actorRef=req.orgRef.collection('members').doc(req.user.uid), memberRef=req.orgRef.collection('members').doc(user.id);
    const outcome=await db.runTransaction(async tx=>{
      const [org,actor,existing,verified]=await Promise.all([tx.get(req.orgRef),tx.get(actorRef),tx.get(memberRef),tx.get(user.ref)]);
      if(!org.exists||!actor.exists||!['owner','admin'].includes(actor.data().role))return 'FORBIDDEN';
      if(req.body.role==='admin'&&actor.data().role!=='owner')return 'FORBIDDEN';
      if(!verified.exists||verified.data().deleted===true||verified.data().phone!==req.body.phoneE164||verified.data().phoneVerified!==true)return 'USER_CHANGED';
      if(existing.exists)return 'MEMBER_EXISTS';
      tx.create(memberRef,{uid:user.id,orgId:req.org.id,role:req.body.role,invitedBy:req.user.uid,joinedAt:new Date().toISOString(),phoneE164:req.body.phoneE164});
      return 'ADDED';
    });
    if(outcome==='FORBIDDEN')return res.status(403).json({code:'INSUFFICIENT_ORG_ROLE',message:'Rôle insuffisant.'});
    if(outcome!=='ADDED')return res.status(409).json({code:outcome,message:'Invitation impossible.'});
    return res.status(200).json({status:'added',uid:user.id});
  } catch(err){return fail(res,err);}
});
// Explicit ownership transfer is separate from membership removal. It is
// transactionally authorized and never creates a new/unverified member.
router.post('/:orgId/members/:uid/transfer-ownership', requireOrgRole(['owner']), async (req,res)=>{
  const target=req.params.uid;
  if(!target||target.includes('/')||target.length>500)return res.status(400).json({code:'INVALID_INPUT',message:'Membre invalide.'});
  try {
    const actorRef=req.orgRef.collection('members').doc(req.user.uid), targetRef=req.orgRef.collection('members').doc(target);
    const outcome=await db.runTransaction(async tx=>{
      const [org,actor,member]=await Promise.all([tx.get(req.orgRef),tx.get(actorRef),tx.get(targetRef)]);
      if(!org.exists||!actor.exists||actor.data().role!=='owner'||org.data().ownerUid!==req.user.uid)return 'FORBIDDEN';
      if(target===req.user.uid)return 'ALREADY_OWNER';
      if(!member.exists||!['admin','sender'].includes(member.data().role))return 'MEMBER_NOT_FOUND';
      const now=new Date().toISOString();
      tx.update(req.orgRef,{ownerUid:target,updatedAt:now});
      tx.update(actorRef,{role:'admin'});
      tx.update(targetRef,{role:'owner'});
      return 'TRANSFERRED';
    });
    if(outcome==='FORBIDDEN')return res.status(403).json({code:'INSUFFICIENT_ORG_ROLE',message:'Rôle insuffisant.'});
    if(outcome==='MEMBER_NOT_FOUND')return res.status(404).json({code:outcome,message:'Membre introuvable.'});
    if(outcome==='ALREADY_OWNER')return res.status(409).json({code:outcome,message:'Membre déjà propriétaire.'});
    return res.json({ok:true,ownerUid:target});
  }catch(err){return fail(res,err);}
});
router.delete('/:orgId/members/:uid', requireOrgRole(['admin']), async (req,res)=>{
  try {
    const target=req.params.uid;
    if(!target||target.includes('/')||target.length>500)return res.status(400).json({code:'INVALID_INPUT',message:'Membre invalide.'});
    const actorRef=req.orgRef.collection('members').doc(req.user.uid),targetRef=req.orgRef.collection('members').doc(target);
    const outcome=await db.runTransaction(async tx=>{
      const [org,actor,member]=await Promise.all([tx.get(req.orgRef),tx.get(actorRef),tx.get(targetRef)]);
      if(!org.exists||!actor.exists||!['owner','admin'].includes(actor.data().role))return 'FORBIDDEN';
      if(!member.exists)return 'NOT_FOUND';
      if(member.data().role==='owner'||org.data().ownerUid===target)return 'OWNER_TRANSFER_REQUIRED';
      if(member.data().role==='admin'&&actor.data().role!=='owner')return 'FORBIDDEN';
      tx.delete(targetRef);return 'REMOVED';
    });
    if(outcome==='FORBIDDEN')return res.status(403).json({code:'INSUFFICIENT_ORG_ROLE',message:'Rôle insuffisant.'});
    if(outcome==='NOT_FOUND')return res.status(404).json({code:'MEMBER_NOT_FOUND',message:'Membre introuvable.'});
    if(outcome==='OWNER_TRANSFER_REQUIRED')return res.status(409).json({code:outcome,message:'Transfert de propriété requis.'});
    return res.json({ok:true});
  }catch(err){return fail(res,err);}
});
module.exports = router;
