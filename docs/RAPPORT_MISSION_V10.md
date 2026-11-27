# Rapport — Mission v10 : suppression de compte fiable et vérifiable

**Statut : implémenté et testé (23/23 dédiés, régression 37/37) — commité et poussé.**
**Note branche** : aucune branche `dev` n'existe dans le dépôt — commité sur `main` (comme les missions précédentes). Le push a été exécuté sur instruction explicite finale.

---

## 1. Fichiers modifiés

| Fichier | Modification |
|---|---|
| `services/accountCleanup.js` (**nouveau**) | Nettoyage centralisé et idempotent des données associées (détail §2) |
| `routes/accountDeletion.js` | `POST /delete` : lecture des téléphones AVANT scrub → `cleanupAssociatedData` → scrub étendu (`phoneRaw`, `password`, `smsFallbackEnabled`) → audit avec compteurs **sans PII** ; réponse enrichie du résumé. `purge-expired` : **re-nettoyage idempotent** de chaque compte avant suppression du doc |
| `routes/me.js` | `DELETE /me` : **même nettoyage** + scrub étendu (aligné sur `/account/delete`) |
| `routes/auth.js` | Login : garde `user.deleted === true` → **403 ACCOUNT_DELETED** |
| `services/googleOAuth.js` | `redeemLoginExchange` : compte supprimé → login refusé (null) |
| `test/v10-tests.js` (**nouveau**) | 23 vérifications |

## 2. Collections traitées (code vérifié, testé)

| Collection | Traitement | Base |
|---|---|---|
| `messages` (senderId = compte) | **Anonymisation** : `senderId:null`, `senderName:'Utilisateur supprimé'`, `audioUrl:null` ; **contenu + transcription conservés** | historique des destinataires préservé |
| `group_messages` (senderId = compte) | Anonymisation identique | idem |
| `groups` (members contient l'uid) | Retrait de l'uid (groupe conservé) | le groupe appartient aux autres |
| `external_conversations` (ownerUid = compte) | **Suppression** (SMS privés du compte supprimé) | l'externe n'a pas de compte |
| `audio_messages` (uploaderId) + `transcriptions` (userId) | Suppression des docs | contenu vocal du compte |
| **Fichiers audio disque** | **Unlink réel** (résolution sûre `/uploads/…`, anti path-traversal) + audioUrl nulle dans les messages | voix = donnée sensible |
| `device_tokens` (uid) | Suppression | plus aucun push vers le compte |
| `otp_codes` (`h:{hmac(phone)}`, formule otpService réutilisée) | Suppression du doc du numéro (lu avant scrub) | — |
| `adRevenues` (userId) | Suppression | résidu pub |
| `users` (au purge) | **Doc supprimé définitivement** (runBatched existant) | purge 30 j |
| `leekpay_payments`, `credit_ledger`, `subscriptions`, `incoming_payments`, `payment_intents`, `payment_logs`, `credit_balances` | **CONSERVÉS volontairement** | obligations comptables/fiscales, anti-fraude, idempotence paiements |
| `sms_fallback_dedup`, `queue_fallback`, `sms_outbox` | Conservés : **non associables à un uid sans index** (clés = messageId), éphémères, non-PII directe | limitation documentée |
| `account_deletions` | Conservé (audit minimal : compteurs sans PII) | preuve de suppression |

## 3. Empêcher toute reconnexion

1. Après scrub : `password:null` → aucune authentification mot de passe possible ; téléphone/e-mail supprimés → compte introuvable (login → 401).
2. Garde explicite : login (mot de passe) → **403 ACCOUNT_DELETED** ; login Google → refusé.
3. Tokens JWT émis avant suppression : valides ≤ 7 j (`signToken` TTL) — limitation assumée et documentée (une vérification `deleted` sur CHAQUE requête ajouterait une lecture Firestore à chaque appel authentifié) ; `revokeRefreshTokens` Firebase reste en best-effort.

## 4. Purge définitive (30 jours)

- **Idempotente** : `purge-expired` re-exécute `cleanupAssociatedData` sur chaque compte expiré (répare un nettoyage initial partiel), puis supprime le doc users ; exécutions répétées → 0 purgé, aucune erreur (testé).
- **Jamais d'autres comptes** : chaque étape filtre par uid (`where senderId/ownerId/uploaderId/userId/uid == uid`) ; les comptes non-expirés et les données des autres participants restent intacts (testé).
- Toujours protégée par `x-admin-key`. Non automatique (pas de cron Render) : **limitation inchangée** — à planifier côté Render (Cron Job) ; signalée dans l'audit v9.

## 5. Tests réellement exécutés — `test/v10-tests.js` : 23/23 + régression 37/37

Suppression (résumé renvoyé) · scrub étendu (phone/phoneRaw/password/fcmTokens/email) · messages anonymisés + contenu/transcription conservés · message de l'autre intact · **fichier audio réel supprimé du disque** · conversations externes (supprimée/conservée) · audio_messages+transcriptions · device_tokens (supprimé/conservé) · adRevenues · otp_codes hashés (supprimé/conservé) · groupes · **financier conservé** · audit · re-login post-scrub (401) · re-login legacy supprimé (**403 ACCOUNT_DELETED**) · `DELETE /me` aligné · purge idempotente ×2 · purge protégée · autres comptes intacts. **Simulé** (Firestore mémoire + vrai fichier audio temporaire sous `uploads/`, supprimé par le test) — aucune donnée réelle.

## 6. Limitations restantes (honnêteté)

- JWT déjà émis : valides ≤ 7 j (pas de blocage par requête) ;
- `sms_fallback_dedup`, `queue_fallback`, `sms_outbox` non purgés (non associables sans index ; éphémères) ;
- purge non automatique (cron à configurer côté Render) ;
- traitement des demandes web (`deletion_requests`) toujours manuel ;
- réel Firestore/Render : NON TESTÉ (tests simulés).

## 7. Statuts

| Élément | Statut |
|---|---|
| Scrub initial complet (phoneRaw, password, tokens FCM) | **RÉUSSI** (simulé) |
| Blocage reconnexion (login + Google) | **RÉUSSI** (simulé) |
| Données associées : anonymisation/suppression ciblée | **RÉUSSI** (simulé) |
| Conservation historique des autres + financier | **RÉUSSI** (simulé) |
| Suppression fichiers audio réels | **RÉUSSI** (fichier temporaire réel) |
| Purge idempotente + protection autres comptes | **RÉUSSI** (simulé) |
| Non-régression (37 suites, dont account-deletion & google-oauth) | **RÉUSSI** |
| Purge automatique (cron) + demandes web | **NON TESTÉ / hors périmètre** |
| Firestore réel | **NON TESTÉ** |
