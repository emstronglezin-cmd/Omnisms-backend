# RAPPORT — Organisations & Transcription audio (backend)

**Date :** 2026-12-28 · **Portée :** système Organisations (Partie A) + transcription audio (Partie B)
**Contraintes respectées :** SMSGateway, webhooks, SMS classiques, auth, console admin : **non touchés**. Aucun commit/push/déploiement sans autorisation. Corrections réelles + tests réels (pas un audit).

---

## PARTIE A — SYSTÈME ORGANISATIONS

### A.1 Causes identifiées (« les organisations disparaissent »)

**Cause prouvée (code + logs app) :** la création (`POST /api/orgs`) a **toujours** persisté réellement dans Firestore (transaction : doc `organizations/{id}` + `members/{uid}` rôle owner) — il n'y a **jamais eu de stockage mémoire** côté backend. En revanche, la **liste** (`GET /api/orgs`) combinait :

```
collectionGroup('members').where('uid','==',…).orderBy('orgId').limit(…)
```

→ requête **collection-group avec where + orderBy sur deux champs** : exige un **index composite** (`members` : uid ASC, orgId ASC) déployé dans le projet Firebase. Le fichier `firestore.indexes.json` du dépôt le déclare, mais son déploiement effectif dans Firebase est hors de notre contrôle — et si l'index manque, la requête échoue (`FAILED_PRECONDITION`) → `503 ORG_UNAVAILABLE`. Côté app (`lib/providers/organization_provider.dart`) : l'org créée est insérée dans l'état local de la session ; au relancement, `refresh()` appelle la liste — si elle échoue, **liste vide** → « elles disparaissent ». C'est exactement le symptôme rapporté, et le même type d'incident déjà corrigé sur `messages` (commit `1fa0ebc` : suppression d'un `orderBy` créant une dépendance d'index).

**Correction appliquée :** `GET /api/orgs` interroge désormais **sans `orderBy` ni curseur** (égalité + `limit(100)` : aucun index composite requis, marche que l'index soit déployé ou non), puis trie en mémoire (plus récentes d'abord). `nextCursor` renvoyé `null` (compatible avec le modèle de l'app). Recommandation : déployer quand même `firestore.indexes.json` (`firebase deploy --only firestore:indexes`) — d'autres index servent aux campagnes/crédits.

### A.2 Membres — mécanismes existants inspectés (rien de dupliqué)

Déjà présents et conservés tels quels (vérifiés par tests) :
- `POST /:orgId/members/invite` (admin+) : téléphone vérifié obligatoire, échec fermé si compte inconnu, **doublon → 409 MEMBER_EXISTS**, création d'admin réservée au owner, tout en transaction.
- `DELETE /:orgId/members/:uid` (admin+) : owner non retirable sans transfert (`409 OWNER_TRANSFER_REQUIRED`), un admin ne peut pas retirer un admin.
- `POST /:orgId/members/:uid/transfer-ownership` (owner uniquement).
- Droits : middleware `requireOrgRole` (sender < admin < owner) + re-vérification transactionnelle du rôle de l'acteur.

**Route ajoutée : `GET /api/orgs/:orgId/members`** (sender+) — liste des membres (`uid`, `role`, `joinedAt`, téléphone **masqué** — aucune donnée PII en clair).

### A.3 Diffusion des messages aux membres — route ajoutée

**`POST /api/orgs/:orgId/messages` {content ≤ 2000}** (sender+) :
1. Message org original conservé dans `organizations/{id}/messages/{orgMsgId}` (audit/source de vérité).
2. Une **copie par membre** (hors expéditeur) dans la collection `messages`, avec **ID déterministe** `org-{orgMsgId}-{uid}` → **aucun doublon possible** même en cas de reprise.
3. Copie = message personnel de l'expéditeur vers le membre (`conversationId` déterministe, `senderId`/`senderName` conservés) → affiché par l'app existante sans modification du frontend, sans créer de « conversation publique ».
4. **Membre online** (présence Redis) → statut `sent` + émission Socket.IO `message:receive` immédiate. **Membre offline** → statut `pending` (livré automatiquement par `deliverPendingMessages` à la reconnexion) + **push FCM audible** (canal `omnisms_messages`).
5. Erreurs isolées par destinataire (un membre indisponible n'empêche pas les autres) ; réponse 201 avec le détail par membre.
6. **Non public** : route réservée aux membres (requireOrgRole) ; copies adressées uniquement aux membres — testé (un étranger ne reçoit rien, nulle part dans la base).

---

## PARTIE B — TRANSCRIPTION AUDIO

### B.4 État de la chaîne (10 étapes, après corrections)

| # | Étape | État |
|---|---|---|
| 1 | Réception du fichier | ✅ base64 data URI dans Firestore (chemin actuel de l'app) |
| 2 | Upload/stockage | ✅ durable côté base ; disque éphémère compensé (cf. B.5) |
| 3 | Création du job | ✅ (auto à l'envoi vocal) |
| 4 | Mise en file | ✅ BullMQ/Redis + outbox de secours |
| 5 | Récupération worker | ✅ |
| 6 | Accès au fichier | ✅ **corrigé** (commit `c622751` déjà déployé : réécriture depuis l'audioUrl base64 si le tmp a disparu + idempotence) — l'anomalie historique « fichier temporaire introuvable » (log 14:01:39) est couverte |
| 7 | Appel fournisseur | ✅ **corrigé cette fois** : sniffing du conteneur (cf. B.5) |
| 8 | Récupération du texte | ✅ temperature=0 + prompt français déjà en place ; retry unique si texte vide |
| 9 | Transmission au SMS | ✅ **testé** : texte transmis au secours SMS après transcription |
| 10 | Mise à jour du statut | ✅ done/error + événement socket |

### B.5 Fiabilisations appliquées (cette intervention)

1. **Mauvais format MIME (réel)** : les payloads Flutter envoient parfois `data:application/octet-stream` → fichier temporaire `.applicationoctetstream` → Groq recevait un nom de fichier invalide avec MIME générique `audio/mpeg`. **Correctif** : le service **sniffe les magic bytes** du contenu (EBML→webm, ftyp→m4a, OggS→ogg, RIFF→wav, ID3→mp3, fLaC, AMR) et envoie à Groq `audio.webm`/`audio.m4a`… avec le vrai MIME. Fichier valide inchangé (non-régression testée).
2. **Tâches bloquées en `pending`** : vocal référençant un fichier disque (`/uploads/audio/…`) disparu au moment de la mise en file → désormais **`transcriptionStatus:'error'` explicite** au lieu d'un `pending` éternel ; idem dans le sweep des orphelines (>10 min) : fichier disque absent → `error` + secours SMS marqué `skipped_no_audio_file` (déjà existant).
3. **Reprise après erreur temporaire** : déjà en place et conservé — BullMQ (attempts + stalled jobs), outbox de secours (Redis indisponible), sweep des `pending` > 10 min, récupération base64 dans le worker.
4. **Indépendance au disque/à l'instance** : les vocaux de l'app sont en base64 dans Firestore ; le worker reconstruit le fichier depuis la base, donc un redémarrage ou un changement d'instance Render ne perd plus la transcription. (Les uploads `/uploads` de l'ancienne route restent éphémères — voir recommandation Firebase Storage.)

### B.7 Livraison SMS préservée (testée)

- **Chaîne** : transcription `done` → `resumeAudioSms` → `continueAudioSmsAfterTranscription` (chemin externe) puis `smsFallback.resumeAfterTranscription` (secours V3.2, destinataire armé) → SMS texte avec identité (« [OmniSMS Vocal] {nom} : … ») via le transport existant. **Aucune modification** de SMSGate, de ses webhooks, de ses routes ou variables.
- **Aucun SMS vide** : garde `!text` → `skipped_empty_transcription` (« AUCUN SMS envoyé ») ; échec fournisseur → `markAudioSmsTranscriptionFailed` (statut erreur propre, jamais de SMS) — **les deux sont désormais couverts par des tests**.

---

## Tests

**Réussis (toutes suites exit 0) :**
- `test/org-system-tests.js` (NOUVEAU, 9 vérifications) : création → persistance base réelle ; reconnexion → liste retrouvée ; étranger 404 ; liste membres + téléphone masqué ; invitation/doublon 409/retraits avec droits (sender interdit, owner protégé) ; diffusion org (online sent+socket, offline pending+push, un push par offline, **zéro doublon**, identité conservée, **étranger ne reçoit rien**) ; contenu vide refusé ; /api/status inchangé.
- `test/transcription-fallback-tests.js` (6 vérifications, +2) : transcription réussie → **texte transmis au système SMS** ; échec Groq → échec propre, **aucun SMS vide**.
- `test/audio-sniff-tests.js` (NOUVEAU, 3 vérifications) : magic bytes ; fichier à extension invalide → envoyé à Groq sous son vrai conteneur (interception HTTPS, zéro réseau) ; fichier .wav inchangé ; fichier vide → erreur sans appel API.
- Non-régression : org-owner-protection (6), admin-console (10), push-sound (3), offline-sms, gateway-pool (11), sim-guard (9), admin-payment (63), google-oauth (31), `npm test` — **toutes vertes**.

**Échoués :** aucun (2 échecs de test pendant l'écriture, corrigés côté test : compteur de pushes dépendant du nombre de membres offline ; rejet attendu du processor sur échec Groq).

**Non réalisés :**
- Test du **déploiement réel de l'index Firestore** `members(uid,orgId)` (accés console Firebase requis de votre côté ; la route n'en dépend plus, mais déployez le fichier pour les autres requêtes).
- Appels **réels** Groq/FCM (mockés ; aucun quota consommé) et test sur appareils réels (APK).
- Vérification par vous-même dans les logs Render post-déploiement : `[Transcription] Groq request started {filename:"audio.webm", sniffedExt:"webm"}` puis `Groq response received`.

## Évaluation des moteurs (aucune migration effectuée)

Moteur actif réel : **Groq `whisper-large-v3-turbo`** (`GROQ_WHISPER_MODEL`, défaut turbo) ; chaîne de repli : service faster-whisper HTTP → whisper CLI. ⚠️ **L'offre gratuite Groq n'est PAS illimitée** : 20 req/min, **2 000 req/jour**, 2 h d'audio/heure et **8 h/jour** — au-delà, erreurs 429 (déjà retrayées par BullMQ/outbox).

| Critère | Groq whisper-large-v3-turbo (actuel) | Groq whisper-large-v3 | AssemblyAI STT-3.7 | Deepgram Nova-3 |
|---|---|---|---|---|
| Prix | **$0.04/h** (batch −50 %) | $0.111/h | $0.21/h | $0.258/h |
| WER (board déc. 2026) | ~Whisper large | ~Whisper large | **2.44 %** (meilleur) | 5.10 % |
| Code-switching/fr+autres | n.c. | n.c. | **6.2 %** (meilleur) | 49.4 % (mauvais) |
| Gratuit | 2 000 req/j, 8 h audio/j | idem | **185 h pré-enregistrées**, sans carte | $200 crédits (~43 000 min) |
| Vitesse | **la plus rapide** (LPU) | rapide | standard | standard |
| Facturation | **minimum 10 s par requête** | idem | à la seconde | à la minute |

**Coût pour ~10 000 vocaux de 30 s (~83 h/mois)** : Groq turbo ≈ **$3.3** ; AssemblyAI ≈ $17 ; Deepgram ≈ $21. Pour des messages courts, le minimum de facturation de Groq (10 s) gonfle le coût des clips de 3–10 s (~×3) mais reste le moins cher en absolu.

**Qualité français/accents ouest-africains** : aucun benchmark public spécifique « français Burkina » n'existe à ma connaissance ; les mesures AssemblyAI sont les meilleures sur audio accentué/code-switché. **Recommandation : rester sur Groq turbo** (le moins cher, le plus rapide, déjà intégré et fiabilisé) ; **si des retours qualité arrivent**, organiser un A/B sur ~200 vrais vocaux via le tier gratuit AssemblyAI (185 h suffisent largement) — migration uniquement avec votre autorisation. Amélioration possible à moindre coût sans changer de fournisseur : passer `whisper-large-v3` ($0.111/h) pour les cas où turbo bafouille — un flag par message suffit.

## Fichiers modifiés (backend, NON commités)

| Fichier | Changement |
|---|---|
| `routes/orgs.js` | `GET /` sans dépendance d'index composite (tri mémoire) ; **nouveau** `GET /:orgId/members` (téléphone masqué) ; **nouveau** `POST /:orgId/messages` (fanout online/offline, anti-doublon, identité, non public) |
| `services/transcriptionService.js` | `detectAudioExt` (magic bytes) + filename/MIME corrigés avant l'appel Groq + log `sniffedExt` |
| `routes/messages.v2.js` | Fichier disque absent à la mise en file → `transcriptionStatus:'error'` explicite (fini les `pending` éternels) |
| `workers/transcriptionWorker.js` | Sweep : audio disque disparu → `error` explicite |
| `test/org-system-tests.js` (nouveau), `test/transcription-fallback-tests.js` (+2 cas), `test/audio-sniff-tests.js` (nouveau) | Tests |

## Ce qui n'a PAS été touché
SMSGateway et ses webhooks/routes/variables, SMS classiques, authentification/comptes, console admin et maintenance, paiements/abonnements, campagnes organisations existantes, aucune variable d'environnement.
