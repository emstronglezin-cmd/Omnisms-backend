# 📵 Anti-blocage SIM — Empêcher l'opérateur de suspendre la passerelle SMS

**Problème** : la SIM du téléphone passerelle (Z Fold2 / téléphones Android) qui envoie les SMS organisation finit **bloquée par le réseau** (Orange BF, Moov Africa, Telmob). Les opérateurs détectent et suspendent automatiquement les SIM qui se comportent comme des robots de spam.

**Solution mise en place** : 6 défenses côté backend (déployées v4.10.0) + règles d'exploitation. Ce document explique chaque défense, comment l'activer et quoi faire en cas de blocage.

---

## 1. Pourquoi une SIM se fait bloquer (les 6 signaux que l'opérateur détecte)

| Signal détecté | Ce que voit l'opérateur | Défense OmniSMS |
|---|---|---|
| **Rafales à intervalle fixe** | Un SMS exactement toutes les 30 s = machine, pas humain | ✅ **Jitter** (intervalle randomisé) |
| **Envois la nuit** (22h-6h) | Personne n'écrit 500 SMS à 3h du matin | ✅ **Heures creuses** (différé au matin) |
| **Montée en charge brutale** | SIM neuve → 300 SMS le premier jour | ✅ **Warm-up progressif** (50 → +50/jour) |
| **Volume journalier élevé sur une SIM** | Au-delà de ~200-500 SMS/jour une SIM prépayée devient suspecte | ✅ **Capacité quotidienne par SIM** + **pool multi-SIM** |
| **Contenu identique en masse** | Même texte envoyé à 200 numéros | ⚠️ Règle d'exploitation (personnalisation `{prenom}`, variants) |
| **Réclamations / STOP** | Les destinataires signalent le spam | ✅ STOP déjà impliqué (org_phone_optouts) + app-first |

---

## 2. Les défenses implémentées (déployées — v4.10.0)

### 2.1 Heures creuses (`SIM_QUIET_HOURS`)
Aucun SMS organisation n'est envoyé pendant la fenêtre nocturne. Les tâches sont **différées au matin** (retry automatique via l'outbox, aucun crédit consommé, aucune perte).

```
SIM_GUARD_ENABLED=true
SIM_QUIET_HOURS=22-06          # fenêtre nocturne (peut traverser minuit)
SIM_TZ_OFFSET_MINUTES=0        # Burkina Faso = UTC+0, pas de DST
```

### 2.2 Warm-up progressif (`SIM_WARMUP_*`)
Une SIM neuve est plafonnée à 50 SMS/jour, puis +50 chaque jour (50, 100, 150…), jusqu'à la capacité matérielle définie par appareil (défaut 500/jour). La date de référence est le champ `createdAt` du document `gateway_devices/<deviceId>`.

```
SIM_WARMUP_ENABLED=true
SIM_WARMUP_START_CAP=50
SIM_WARMUP_DAILY_INCREMENT=50
```

**Planning recommandé pour une SIM neuve** :

| Jour | Volume max/jour | Conseil |
|---|---|---|
| 1-2 | 50 | SMS vers des numéros qui vous connaissent si possible |
| 3-5 | 100-200 | Surveiller les échecs de livraison |
| 6-10 | 250-500 | Si taux de livraison > 95 % → continuer |
| > 10 | capacité (500) | Régime de croisière |

### 2.3 Jitter anti-pattern (`SIM_JITTER_FACTOR`)
L'intervalle minimum entre deux envois d'une même SIM (30 s par défaut) est **randomisé** : 30 s × [1 → 1,5] ⇒ l'opérateur ne voit jamais deux intervalles identiques.

```
SIM_JITTER_FACTOR=0.5
```

### 2.4 Capacité quotidienne par SIM (`GW_DEFAULT_DAILY_CAPACITY`)
Chaque appareil du registre `gateway_devices` a un plafond journalier (défaut 500) et un intervalle minimum (défaut 30 s). Ces valeurs se règlent **par SIM** dans Firestore : `gateway_devices/<deviceId>.dailyCapacity` et `.minIntervalMs` (ex. : SIM récente → 200/jour, intervalle 45 s).

### 2.5 Pool multi-SIM (`GATEWAY_POOL_ENABLED`) — LA défense principale
Répartir le volume sur **plusieurs téléphones/SIM** : routage « moins chargé d'abord », failover sur échec franc, circuit breaker (3 échecs consécutifs → SIM retirée 5 min + alerte), et **interruption du failover sur résultat ambigu** (anti-doublon : réconciliation obligatoire).

```
GATEWAY_POOL_ENABLED=true     # activer UNIQUEMENT quand ≥ 2 appareils sont enregistrés
GW_DEFAULT_DAILY_CAPACITY=500
GW_DEFAULT_MIN_INTERVAL_MS=30000
```

**Comment ajouter un appareil au pool** :
1. Installer l'app passerelle (SMSGate / app OmniSMS gateway) sur le 2ᵉ téléphone avec une SIM d'un **opérateur différent** si possible (Orange + Moov) ;
2. Vérifier que les heartbeats arrivent : `gateway_devices/<deviceId>` apparaît avec `status:"online"` ;
3. Ajuster `dailyCapacity` de la nouvelle SIM selon son warm-up ;
4. Mettre `GATEWAY_POOL_ENABLED=true` sur Render → redéploiement.

> ⚠️ Avec 1 seule SIM, ne pas activer le pool (aucun intérêt) — les autres défenses s'appliquent quand même.

### 2.6 Monitoring : `GET /api/diag/sim-guard`
Diagnostic protégé (x-admin-key) : état du guard, pool (appareils dispo, breaker ouverts, volume du jour), conseils. Surveiller aussi les logs `[GatewayPool] ALERTE : circuit breaker OUVERT` — c'est le signal qu'une SIM ne passe plus.

---

## 3. Règles d'exploitation (côté contenu et usage)

1. **Personnaliser systématiquement** : le modèle supporte `{prenom}` — un message rendu unique par destinataire est indiscernable d'un message humain. Éviter les corps strictement identiques à de grands volumes.
2. **Inclure la désinscription** dans les campagnes : « Répondez STOP pour ne plus recevoir. » Le STOP entrant alimente `org_phone_optouts` (déjà câblé).
3. **Éviter** : liens raccourcis identiques en masse, majuscules excessives, mots « GAGNEZ / GRATUIT / URGENT » répétés.
4. **Pousser le canal app** : `channelPolicy: app_then_sms` (défaut) n'envoie un SMS qu'aux utilisateurs qui n'ont pas lu dans l'app — chaque utilisateur qui installe OmniSMS réduit le volume SMS de la SIM.
5. **Ne jamais relancer les `uncertain`** : c'est déjà bloqué dans le code (réconciliation obligatoire) — ne pas contourner.

---

## 4. La solution définitive à l'échelle : la route officielle opérateur

Les défenses ci-dessus rendent le trafic « indétectable » jusqu'à quelques centaines de SMS/jour par SIM. **Au-delà, la seule solution stable est d'aller par la porte officielle** :

| Option | Coût | Avantage |
|---|---|---|
| **Pack SMS business** chez l'opérateur (Orange BF / Moov / Telmob) | tarif dégressif par SMS | zéro blocage, volume illimité contractuel, support dédié |
| **Agrégateur SMS** avec Sender ID alpha (ex. « OmniSMS ») | contrat mensuel | pas de SIM du tout, DLR fiable, sender ID brandé |
| Passerelle SS7 / SMPP directe | élevé | pour très gros volumes |

**Action recommandée dès que le volume dépasse ~1 000 SMS/jour** : contacter les agences Orange BF / Moov Burkina (offre SMS entreprise) et comparer. L'architecture backend est déjà prête : ajouter ce canal = un nouveau provider dans `services/sms/` + configuration, sans toucher aux campagnes/crédits/worker. Noter que le démarchage SMS non sollicité est régulé par l'**ARCEP Burkina Faso** — la route officielle couvre aussi ce point de conformité.

---

## 5. Que faire si une SIM est déjà bloquée ?

1. **Identifier** : `GET /api/diag/sim-guard` → l'appareil apparaît en `breakerOpen` / échecs consécutifs ; ou échec systématique avec livraison nulle.
2. **Retirer la SIM du trafic** : mettre `gateway_devices/<deviceId>.status="offline"` (le pool la saute immédiatement). Si mono-SIM : basculer `OFFLINE_SMS_PROVIDER` ou attendre.
3. **Débloquer** : attendre 24-72 h (blocage doux par volume — souvent auto-levé), ou appeler le service client de l'opérateur avec la pièce d'identité du titulaire de la SIM (déblocage SIM filtrage anti-spam). Les blocages pour « activité anormale » nécessitent parfois un justificatif d'activité.
4. **Reprendre en warm-up** : remettre `messagesSentToday=0`, `consecutiveFailures=0`, et repartir du cap 50/jour (le champ `createdAt` peut être réinitialisé pour relancer le ramp).
5. **Si récidive** : cette SIM est grillée auprès de l'opérateur → la remplacer et suivre le planning warm-up, ou passer à la route officielle (§4).

---

## 6. Récapitulatif des variables (render.yaml, déjà positionnées)

```yaml
SIM_GUARD_ENABLED=true
SIM_QUIET_HOURS=22-06
SIM_TZ_OFFSET_MINUTES=0
SIM_WARMUP_ENABLED=true
SIM_WARMUP_START_CAP=50
SIM_WARMUP_DAILY_INCREMENT=50
SIM_JITTER_FACTOR=0.5
GATEWAY_POOL_ENABLED=(activer quand ≥2 appareils enregistrés)
GW_DEFAULT_DAILY_CAPACITY=500
GW_DEFAULT_MIN_INTERVAL_MS=30000
```

**Tests** : `node test/sim-guard-tests.js` (8 vérifications : heures creuses, warm-up, jitter, différé worker sans envoi ni crédit, failover prudent du pool, capacité warm-up, diagnostic).
