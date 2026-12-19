# 📦 Guide de migration — Fonctionnalité Organisation (OmniSMS)

**Date** : 2026-12-10 · **Version backend** : 4.8.0 → 4.9.0 · **Commit d'activation** : `07648b9` (déployé sur Render)

Ce document explique **ce qui a été migré**, **comment ça marche** et **comment l'utiliser** de bout en bout — pour le backend, l'app Flutter et les opérations.

---

## 1. Résumé de la migration

| Élément | Avant | Après |
|---|---|---|
| API Organisation (`/api/orgs`) | Développée mais **non montée** (404) | ✅ **Montée** : RBAC complet, contacts, listes, modèles, campagnes, crédits, stats |
| Annulation de campagne | Stub 503 | ✅ Réelle : transactionnelle, remboursement prudent, idempotente |
| Reprise des échecs | Stub 503 | ✅ Réelle : STOP re-vérifié, crédits re-réservés, ambigu jamais relancé |
| Protection du compte propriétaire | Absente | ✅ Suppression refusée (409) tant que la propriété n'est pas transférée |
| Worker campagnes | Non démarré | ✅ Démarré via `ORG_CAMPAIGN_WORKER_ENABLED=true` (outbox durable) |
| Webhooks org (DLR + paiement) | Non montés | ✅ Montés, **fail-closed** (HMAC obligatoire) |
| Mot de passe oublié | **Inexistant** | ✅ Par SMS : `/api/auth/password/forgot` + `/reset` (v4.9.0) |
| Limiteur `/api/auth` | Comptait 4× par requête (bug) | ✅ Monté une seule fois (30 req/15 min réellement effectives) |

**Tests** : 35 suites org (34 passent, 1 exige un Redis local réel), `npm test` 93/93, E2E mot de passe oublié 9/9, smoke tests production OK.

---

## 2. Architecture (ce qui a été câblé)

```
Client (app Flutter / web)
   │  JWT Firebase
   ▼
server.js
   ├── /api/orgs            ← routes/orgApi.js (NOUVEAU MONTAGE)
   │     ├── /:orgId/contacts   (CRUD + import CSV ≤500 lignes, dédup, opt-out conservé)
   │     ├── /:orgId/lists      (CRUD, résolution multi-listes)
   │     ├── /:orgId/templates  (CRUD modèles de messages {prenom}…)
   │     ├── /:orgId/campaigns  (brouillons, estimate, send, cancel, retry-failed)
   │     ├── /:orgId/credits    (solde, packs, checkout SaaSPay)
   │     ├── /:orgId/stats      (statistiques d'envoi)
   │     └── /                  (création/lister orgs, membres, transfert propriété)
   ├── /api/webhooks
   │     ├── /sms-gateway/inbound    (existant — SMS entrants)
   │     ├── /sms-gateway/delivery   ← NOUVEAU : DLR organisation (HMAC)
   │     └── /webhook/org-credits    ← NOUVEAU : confirmation crédits org (HMAC + SaaSPay)
   └── worker campagnes (NOUVEAU, si ORG_CAMPAIGN_WORKER_ENABLED=true)
         outbox Firestore → BullMQ/inline → app push → SMS (throttle global) → compteurs
```

**Collections Firestore utilisées** : `organizations`, `organizations/*/members|contacts|lists|templates|campaigns|recipients|rate_limits`, `org_campaign_outbox`, `org_phone_optouts`, `org_credit_reservations`, `org_sms_delivery_map`, `credit_balances` (`org:<id>`), `credit_ledger`, `password_reset_codes` (nouveau), `otp_codes`.

**Rôles (RBAC)** : `owner` (3) > `admin` (2) > `sender` (1). Seuil minimal par route ; les non-membres voient **404** (jamais l'existence d'une org).

---

## 3. Configuration (Render → Environment)

| Variable | Valeur | Rôle |
|---|---|---|
| `ORG_CAMPAIGN_SEND_ENABLED` | `true` | Active `POST …/campaigns/:id/send` et `retry-failed` |
| `ORG_CAMPAIGN_WORKER_ENABLED` | `true` | Démarre le worker campagnes dans le process web |
| `SMS_GATEWAY_MAX_PER_MINUTE` | ex. `20` | Débit global SMS organisations (défaut 20/min) |
| `CAMPAIGN_APP_FALLBACK_MINUTES` | ex. `30` | Délai avant bascule app → SMS (défaut 30) |
| `ORG_STOP_ENABLED` | ⚠️ seulement si la passerelle signe les webhooks | STOP entrant organisation |
| `ORG_CREDIT_PACKS_JSON` | JSON strict des packs | Catalogue checkout org (aucun tarif par défaut) |
| `PAYMENT_WEBHOOK_REQUIRE_SIGNATURE` | `true` recommandé | HMAC strict sur les webhooks paiement individuels |

> ℹ️ `ORG_CAMPAIGN_SEND_ENABLED` / `ORG_CAMPAIGN_WORKER_ENABLED` doivent être ajoutés dans le Dashboard Render (le Deploy Hook ne synchronise pas les `value:` du `render.yaml`).

---

## 4. Parcours d'utilisation (bout en bout)

Toutes les requêtes nécessitent l'en-tête `Authorization: Bearer <JWT>` (auth Firebase de l'app). Base : `https://omnisms-backend.onrender.com`.

### Étape 1 — Créer l'organisation
```bash
curl -X POST $BASE/api/orgs \
  -H "Authorization: Bearer $JWT" -H "Content-Type: application/json" \
  -d '{"name":"École Sabou","type":"school","settings":{"senderName":"Sabou","defaultChannelPolicy":"app_then_sms","timezone":"Africa/Ouagadougou"}}'
# 201 → {"id":"<orgId>", "role":"owner", ...}
```

### Étape 2 — Ajouter des membres
L'ajout direct exige un compte **existant, vérifié (`phoneVerified`)** — aucun SMS d'invitation n'est envoyé (fail-closed) :
```bash
curl -X POST $BASE/api/orgs/$ORG/members/invite \
  -H "Authorization: Bearer $JWT" -H "Content-Type: application/json" \
  -d '{"phoneE164":"+22670000002","role":"sender"}'
# 200 {status:"added"} · 409 AMBIGUOUS_PHONE · 503 INVITATION_SMS_UNAVAILABLE (compte inconnu)
```
Transfert de propriété (owner → admin/sender existant) :
```bash
curl -X POST $BASE/api/orgs/$ORG/members/$UID/transfer-ownership \
  -H "Authorization: Bearer $JWT"   # transactionnel : org.ownerUid + 2 rôles
```

### Étape 3 — Contacts et listes
```bash
# Contact unique
curl -X POST $BASE/api/orgs/$ORG/contacts -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" -d '{"phoneE164":"+22670000003","displayName":"Awa"}'
# Import CSV (≤ 500 lignes synchrones ; E.164 validé ; doublons dédupliqués ; opt-out conservés)
curl -X POST $BASE/api/orgs/$ORG/contacts/import -H "Authorization: Bearer $JWT" \
  -F 'file=@contacts.csv'
# Liste de diffusion
curl -X POST $BASE/api/orgs/$ORG/lists -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" -d '{"name":"Parents 6e A","contactIds":["<contactId1>","<contactId2>"]}'
```

### Étape 4 — Modèle + estimation + brouillon de campagne
```bash
curl -X POST $BASE/api/orgs/$ORG/templates -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" -d '{"name":"Rappel","body":"Bonjour {prenom}, reunion demain 8h."}'

curl -X POST $BASE/api/orgs/$ORG/campaigns/estimate -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{"body":"Bonjour {prenom}, reunion demain 8h.","listIds":["<listId>"],"channelPolicy":"app_then_sms"}'
# → {uniqueRecipients, segments, worstCaseCredits, probableCredits, optedOut, invalid}

curl -X POST $BASE/api/orgs/$ORG/campaigns -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{"title":"Rappel octobre","body":"Bonjour {prenom}, reunion demain 8h.","listIds":["<listId>"],"channelPolicy":"app_then_sms"}'
# 201 → {"id":"<campaignId>","status":"draft",...}  (plan free : 10 campagnes/h)
```
> `channelPolicy` : `app_then_sms` (push d'abord, SMS après délai si non lu) · `sms_only` · `app_only`.

### Étape 5 — Envoyer (publication atomique ≤ 150 destinataires)
```bash
curl -X POST $BASE/api/orgs/$ORG/campaigns/$CAMPAIGN/send -H "Authorization: Bearer $JWT"
# 202 {status:"sending", recipients:N, reservedCredits:N} · 200 alreadyDone (idempotent)
# 409 INSUFFICIENT_CREDITS / ATOMIC_CAMPAIGN_LIMIT (>150) / NO_ELIGIBLE_RECIPIENTS
```
Le worker traite ensuite chaque destinataire : **push in-app** → si non lu après `CAMPAIGN_APP_FALLBACK_MINUTES` → **SMS** (crédits capturés, throttle global, STOP re-vérifié). Suivi :
```bash
curl "$BASE/api/orgs/$ORG/campaigns/$CAMPAIGN" -H "Authorization: Bearer $JWT"      # counts + status
curl "$BASE/api/orgs/$ORG/campaigns/$CAMPAIGN/recipients?status=queued" -H "Authorization: Bearer $JWT"
```

### Étape 6 — Annuler ou reprendre (NOUVEAU)
```bash
# ANNULER : transition atomique, rembourse du SEUL reste prouvé inutilisé
# (les envois déjà remis au fournisseur restent dus — jamais remboursés à l'aveugle)
curl -X POST $BASE/api/orgs/$ORG/campaigns/$CAMPAIGN/cancel -H "Authorization: Bearer $JWT"
# 200 {status:"cancelled", cancelledRecipients:N, refundedCredits:N, claimedCredits:N} · idempotent

# REPRENDRE LES ÉCHECS : réinitialise recipients 'failed' + tâches outbox terminales 'failed',
# re-vérifie STOP/contact, re-réserve les crédits sur la MÊME référence.
# Un résultat 'uncertain' n'est JAMAIS relancé (409 RECONCILIATION_REQUIRED si claimed>0).
curl -X POST $BASE/api/orgs/$ORG/campaigns/$CAMPAIGN/retry-failed -H "Authorization: Bearer $JWT"
# 200 {retried:N, skippedOptOut:N, skippedInvalid:N, reservedCredits:N}
```

### Étape 7 — Crédits d'organisation (paiement)
```bash
curl "$BASE/api/orgs/$ORG/credits" -H "Authorization: Bearer $JWT"                 # solde + packs
curl -X POST $BASE/api/orgs/$ORG/credits/checkout -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" -d '{"packId":"starter"}'
# 201 → {checkout_url, checkout_id, amount, currency}  → payer via SaaSPay
```
Le webhook `POST /api/webhooks/webhook/org-credits` (HMAC + **statut re-confirmé côté serveur**) crédite le compte de façon **idempotente**. Le paiement individuel Premium (`POST /api/payment/leekpay`) exige l'identité du token et **refuse toute identité client divergente** (403 `IDENTITY_MISMATCH`) ; l'activation Premium exige une confirmation SaaSPay serveur + idempotence (anti-replay).

### Étape 8 — Statistiques
```bash
curl "$BASE/api/orgs/$ORG/stats" -H "Authorization: Bearer $JWT"
```

---

## 5. Protection du compte propriétaire (NOUVEAU)

`POST /api/account/delete` (suppression in-app, conformité Play) :

| Situation | Réponse |
|---|---|
| Propriétaire effectif d'une org (`members.role=owner` **et** `organizations.ownerUid`) | **409 `OWNER_TRANSFER_REQUIRED`** + `organizations:[{orgId,name}]` — compte **intact** |
| Membre non propriétaire | **200** — PII scrubée + ses memberships retirées (les autres membres ne voient plus le compte) |
| Firestore illisible | **503 fail-closed** — retentable, jamais de suppression à l'aveugle |
| Propriété déjà transférée | **200** — l'org continue de vivre sous le nouveau propriétaire |

**Parcours attendu dans l'app** : `Profil → Paramètres → Supprimer` → si 409, proposer « Transférer la propriété » (Étape 2) puis retenter.

---

## 6. Mot de passe oublié (NOUVEAU — v4.9.0)

Fonctionnel **par SMS**, réutilise le transporteur OTP (SMSGate privé) :

```bash
# 1. Demander un code (réponse NEUTRE même si le numéro est inconnu — aucune énumération)
curl -X POST $BASE/api/auth/password/forgot -H "Content-Type: application/json" \
  -d '{"phone":"+226 70 00 00 01"}'
# 200 {"success":true,"message":"Si un compte existe pour ce numéro, un code vient de lui être envoyé…"}

# 2. Réinitialiser (code à 6 chiffres reçu par SMS, valable 10 min, 5 essais max)
curl -X POST $BASE/api/auth/password/reset -H "Content-Type: application/json" \
  -d '{"phone":"+22670000001","code":"483920","newPassword":"nouveau-mot-de-passe"}'
# 200 → l'utilisateur se connecte ensuite normalement (POST /api/auth/login)
```

**Sécurité** : code jamais stocké en clair (HMAC-SHA256), comparaison temps constant, consommation transactionnelle, cooldown de renvoi 60 s, limites 5/h par numéro et 20/h par IP, comptes supprimés ignorés, bcrypt(12) identique à l'inscription, `passwordChangedAt` horodaté. Un compte Google peut **définir** un mot de passe (possession du SIM prouvée).

**UI à prévoir dans l'app** : écran « Mot de passe oublié » (saisie téléphone → écran code + nouveau mot de passe → retour login).

---

## 7. Vérification de la page de paiement (statut au 2026-12-10)

Vérifié en **production** (https://omnisms-backend.onrender.com) :

| Contrôle | Résultat |
|---|---|
| `/health` → `payments` | ✅ **ACTIVE** (SaaSPay configuré) |
| Création de paiement sans token | ✅ 401 (identité du JWT obligatoire) |
| `userId` client ≠ token | ✅ 403 `IDENTITY_MISMATCH` (liant d'identité) |
| Statut de transaction | ✅ aucun PII exposé (statut/montant/devise seulement) |
| Webhook sans signature | ✅ 200 mais **activation impossible sans confirmation SaaSPay serveur** + idempotence/anti-replay |
| Webhook org-credits sans signature | ✅ 401 fail-closed (HMAC strict, toujours actif) |
| Checkout org sans token | ✅ 401 (rôle admin requis + catalogue serveur) |
| Tarifs | ✅ côté serveur uniquement (constantes / `ORG_CREDIT_PACKS_JSON`, aucun prix client accepté) |

**Recommandation (1 action)** : ajouter `PAYMENT_WEBHOOK_REQUIRE_SIGNATURE=true` sur Render (le secret `SAASPAY_WEBHOOK_SECRET` est déjà configuré) pour exiger la HMAC sur les webhooks paiement individuels — la défense en profondeur reste active sans ça.

---

## 8. Tests & opérations

```bash
# Suites organisation (locales, Firestore simulé)
for f in test/org-*.js; do node "$f" || exit 1; done
# Mot de passe oublié (serveur réel, SMS simulé)
node test/password-reset-tests.js
# Baseline
npm test
```

**Limites assumées (à retenir)** :
- Publication atomique bornée à **150 destinataires** par transaction (au-delà → 409 `ATOMIC_CAMPAIGN_LIMIT`) ;
- import CSV **≤ 500 lignes** en synchrone ;
- états `uncertain` (résultat fournisseur ambigu) → **réconciliation manuelle**, jamais de renvoi automatique ;
- `ORG_STOP_ENABLED` à activer uniquement quand la passerelle signe correctement les webhooks ;
- les index Firestore composites sont recommandés (la reprise du worker fonctionne sans eux) ;
- `org-bullmq-redis-integration-tests.js` exige un Redis local réel (prérequis d'environnement).

**Journal des déploiements** : push `07648b9` → GitHub Actions SUCCESS → Render redéployé (vérifié via `/api/status` → `orgs.api=MOUNTED`). Les variables `ORG_*` restent à poser dans le Dashboard (voir §3).
