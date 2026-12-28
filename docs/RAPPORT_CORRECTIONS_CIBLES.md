# RAPPORT — Correction ciblée des derniers bugs avant déploiement OmniSMS

**Date :** 2026-12-28 · **Portée :** messagerie online/offline, notifications, transcription audio
**Méthode :** logs Render fournis → lecture du code → causes prouvées → corrections minimales → tests ciblés → non-régression. **Aucun commit/push/déploiement effectué (en attente de votre autorisation).**

---

## 1. Problèmes réellement identifiés (3)

### T1 — Transcription audio : « FAILED — audio file not found » ✅ corrigé
**Preuve (log prod 14:01:39) :**
```
[Transcription] FAILED — audio file not found
messageId: abcn4ijqs1Yrws5wMuVk
audioFilePath: /opt/render/project/src/uploads/audio/tmp_auto_abcn4ijqs1Yrws5wMuVk_1798466295216.applicationoctetstream
[TranscriptionWorker] Firestore updated → transcriptionStatus, transcriptionError
[Queue] Outbox secours : {"done":0,"queued":0,"failed":1,"skipped":0}
```
**Cause technique prouvée :**
- Upload du vocal à **13:58:15** (timestamp dans le nom du tmp), échec à **14:01:39** → 3 min 24 s d'écart.
- Le message vocal part en **base64 data URI** ; `routes/messages.v2.js` (cas 1) écrit un fichier **temporaire** `tmp_auto_<id>_<ts>` sur le disque local de l'instance web, puis empile un job **BullMQ**.
- **Le job survit dans Redis, pas le fichier** : le disque Render est éphémère — tout redéploiement/redémarrage entre l'envoi et le traitement du job détruit le fichier, et le worker (`workers/transcriptionWorker.js`) n'avait **aucun secours** : échec définitif (`transcriptionStatus: 'error'`), alors que le document Firestore contient l'audio complet en base64.
- Le `failed:1` de l'outbox à la même seconde : reprise du même job via le secours → échouait à nouveau (même cause).

### N1 — Notifications reçues « sans son » ✅ corrigé (backend + app)
**Preuve (lecture du payload, services/pushService.js avant correctif) :**
```js
android: { priority: 'high' }   // ← ni channel_id, ni sound
apns: { headers: { 'apns-priority': '10' } }  // ← pas de aps.sound
```
**Cause technique :** sur Android 8+, **le son dépend du canal de notification**. Sans `channel_id`, FCM livre dans le canal par défaut « Miscellaneous », souvent silencieux selon les appareils. Côté app, `MainActivity.kt` était vide (aucun canal créé) et aucun `flutter_local_notifications` n'est installé — donc aucun canal sonore n'existait nulle part.

### N2 — Notifications perdues quand l'app est en arrière-plan ✅ corrigé (app)
**Preuve (code app, lib/services/realtime_service.dart) :** sur `AppLifecycleState.paused` le socket **restait connecté** (case vide, commentée volontairement pour éviter le SMS externe). Conséquence mesurable côté backend (`services/messageRouter.js`) : présence Redis encore active → `recipientIsOnline=true` → **livraison Socket.IO uniquement** → l'app suspendue par Android ne traite jamais l'événement → **aucune notification** tant que l'utilisateur ne rouvre pas l'app. Le scénario « app fermée » (socket mort) fonctionnait, lui : push FCM partiellement efficace mais silencieux (N1).

**Scénarios vérifiés par ce diagnostic :**
| Scénario | Avant | Après |
|---|---|---|
| 2 utilisateurs online (premier plan) | ✅ inchangé | ✅ inchangé (aucune modification du chemin socket) |
| online → destinataire app fermée | push sans son | push **avec son** + canal dédié |
| online → destinataire app en arrière-plan | ❌ rien (socket gelé) | socket libéré proprement → hold + **push avec son** |
| retour online (reconnexion) | ✅ deliverPendingMessages | ✅ inchangé |
| réponse après reconnexion | ✅ | ✅ inchangé |
| vocal → transcription | ❌ échec si restart | récupération base64 + transcription |

**Anti-doublon :** la livraison socket et le push restent **mutuellement exclusifs par présence** (online → socket ; offline → push). Le correctif N2 rend cette frontière exacte au lieu d'approximative. Côté app, la bannière in-app déduplique déjà par `messageId`.

## 2. Pipeline transcription — état étape par étape (logs + code)
1. **Réception du fichier** : ✅ OK (base64 data URI dans Firestore, tmp écrit — la preuve : le job s'exécute et l'audioUrl est en base dans le chemin qui a échoué).
2. **Création de la tâche** : ✅ OK (`addTranscriptionJob` → BullMQ/Redis).
3. **Récupération par le worker** : ✅ OK (`[Transcription] Job received`).
4. **Appel du service** : ❌ **interrompu avant l'appel Groq** (fichier absent — cause racine T1).
5. **Résultat en conversation** : ✅ OK quand le fichier existe (chemin inchangé, re-testé).
6. **Le contenu-type exotique** `.applicationoctetstream` : bénin — l'app envoie `data:application/octet-stream`, l'extension est nettoyée pour Groq qui accepte le fichier (aucune action requise).

## 3. Fichiers modifiés

**Backend (`/home/user/Omnisms-backend`, NON commité) :**
| Fichier | Changement |
|---|---|
| `workers/transcriptionWorker.js` | Étape 2 : si le fichier est absent → (a) job déjà transcrit → ignore idempotemment (statut remis à `done`) ; (b) sinon réécrit le fichier depuis l'`audioUrl` base64 du document et poursuit ; échec historique conservé si récupération impossible. |
| `services/pushService.js` | Payload FCM : `android.notification.channel_id` (défaut `omnisms_messages`, surchargeable via `FCM_ANDROID_CHANNEL_ID`), `sound: 'default'`, `default_vibrate_timings` ; APNs : `aps.sound: 'default'`. Appliqué aux deux branches d'envoi. |

**App Flutter (`/home/user/Omnisms-frontend`, clone local, NON commité) :**
| Fichier | Changement |
|---|---|
| `lib/services/realtime_service.dart` | `paused/detached/hidden` (mobile uniquement, web exclu) → déconnexion propre du socket + arrêt heartbeat ; `resumed` reconnecte déjà (code existant) et `deliverPendingMessages` côté serveur renvoie les messages en attente. |
| `android/app/src/main/kotlin/com/omnisms/app/MainActivity.kt` | Création du canal Android `omnisms_messages` (IMPORTANCE_HIGH + son + vibration) — pendant du `channel_id` du payload FCM. |

**Tests nouveaux :** `test/transcription-fallback-tests.js` (4 vérifications), `test/push-sound-tests.js` (3 vérifications).
**Non touché (garantie) :** SMSGateway et sa configuration, SMS externes, authentification/comptes, dashboard admin et mode maintenance, paiements/abonnements, routes de messagerie existantes (aucun renommage), système de transcription lui-même (le correctif ne fait que réparer la localisation du fichier), variables d'environnement et secrets de prod.

## 4. Tests réussis
- `test/transcription-fallback-tests.js` — **4/4** : récupération base64 → transcription done ; fichier disparu sans audioUrl → erreur propre (chemin historique) ; re-run après succès → ignoré idempotent ; fichier présent → chemin inchangé.
- `test/push-sound-tests.js` — **3/3** : canal + son dans `sendEachForMulticast` ; data/token préservés + branche `send()` identique ; préférence `notificationsEnabled=false` toujours respectée.
- **Non-régression (toutes exit=0)** : audio-storage-v13, offline-sms, admin-payment, google-oauth, gateway-pool (11 PASS), sim-guard (9 PASS), admin-console (10 PASS), `npm test` (63 PASS + 31 PASS).
- 2 échecs initiaux des tests (idempotence/compteur) provenaient **du test lui-même** : l'étape 1 du worker passe le statut à `processing` avant la vérification, et un compteur global trop strict — corrigés dans le test + le statut remis à `done` au skip (cohérence Firestore pour l'app).

## 5. Tests échoués
- Aucun. (`phone-resolution-tests` échoue sur `routes/messages.js` — fichier supprimé **avant** cette intervention, casse pré-existante hors périmètre.)

## 6. Tests non réalisés (honnêteté)
- **Compilation/lint du patch Flutter et Kotlin** : SDK Dart/Flutter absent de cet environnement. Les modifications sont standards mais doivent passer par un `flutter analyze` + build APK chez vous (ou je les refais après connexion d'un environnement avec SDK).
- **Test sur appareils réels** : son effectif des notifications, comportement OEM en arrière-plan (Xiaomi/Samsung varient), délai réel de détection offline (~30-60 s par heartbeat Socket.IO après une mort brutale de socket).
- **Appels réels Groq/FCM** : mocks uniquement dans les tests (aucun quota consommé).
- **Logs complets de messagerie/notification** : votre extrait couvre ~40 s autour de l'échec de transcription + un 403 console ; les traces `[ROUTING] Recipient online/offline`, `[NOTIFICATION] … socketsInRoom` et `[Socket] Client connected/disconnected` confirmeront le correctif N2 après déploiement (je peux re-vérifier si vous me recollez des logs post-déploiement).

## 7. Points nécessitant encore une intervention
1. **Autoriser commit/push** des deux repos (backend : 2 fichiers + 2 tests ; frontend : 2 fichiers) — je prépare les commandes dès votre accord, ou vous poussez vous-même.
2. **`ADMIN_KEY` sur Render toujours absente** : log 14:02 `[ADMIN_AUTH] Accès admin refusé — clé invalide` (UA `OmniSMS-Admin/1.0`) → la console reçoit encore 403. Poser `ADMIN_KEY=bfed6bee…95` sur Render (déjà rappelé au chantier E).
3. **Rebuild de l'app mobile** après le patch Flutter/Kotlin (APK + store) — le correctif son/notifications n'atteint les utilisateurs qu'après installation de la nouvelle version. Le correctif backend du son est actif dès le déploiement Render (sans canal côté app, comportement = actuel, jamais pire).
4. **Optionnel (plus tard, sans urgence)** : activer `FIREBASE_STORAGE_BUCKET` (service `audioStorage` existant, inactif) pour rendre durables les vocaux > seuil base64 et les uploads `/uploads` — le correctif T1 ne couvre que les messages en data URI, qui sont le chemin actuel de l'app.

## 8. Ce qui reste rigoureusement inchangé
- Le chemin online→online (Socket.IO) : zéro modification de code.
- Le comportement de transcription quand le fichier existe : re-testé identique.
- Les routes, leurs formes de réponse, les protections de sécurité (rate limiters, auth, timing-safe), les variables d'environnement de prod.
- Aucun commit, push ou déploiement n'a été effectué.
