# Organisations — état de préparation

**MISE À JOUR (2026-12-10 — session d'activation).** Les routes organisation **sont montées** (`/api/orgs` + webhooks DLR et paiement org, fail-closed), le **worker campagnes** démarre avec `ORG_CAMPAIGN_WORKER_ENABLED=true`, et les trois chantiers restants sont livrés et testés : **annulation** (`services/orgCampaignCancel.js`), **reprise des échecs** (`services/orgCampaignRetry.js`) et **protection du compte propriétaire** (`services/orgAccountGuard.js` + refus 409 dans `routes/accountDeletion.js`). La récupération du worker fonctionne sans les index composites (requêtes mono-champ). Le drapeau `ORG_CAMPAIGN_SEND_ENABLED=true` peut être activé. Les validations restantes en environnement réel (staging, index Firestore recommandés, réconciliation fournisseur, config STOP/paiement) sont tracées ci-dessous.

### Historique (avant activation)

**Non prêt pour la production.** Le contrat OpenAPI est une cible pour le développement du client, pas une garantie que les opérations sont disponibles. Les routes de `routes/orgs.js` ne sont pas montées et les primitives d'envoi, de comptabilité et de désinscription ne sont pas raccordées au serveur ou aux webhooks.

## Déjà développé et testé en mémoire

- Contrat OpenAPI, modèle de données et définitions d'index.
- Middleware RBAC et routes isolées de création, lecture et modification d'organisation ; transfert transactionnel de propriété entre membres existants. L’ajout direct par téléphone exige désormais `phoneVerified === true` ; ce marqueur dépend de la politique de vérification du compte. La protection de la suppression de compte demeure à intégrer.
- CRUD isolés pour les contacts, listes et modèles ; les contacts appliquent une déduplication transactionnelle et conservent les oppositions après suppression/réimport. Ces routes ne sont pas montées.
- Parseur CSV, validation E.164 et estimation des segments et crédits.
- Primitives transactionnelles de réservation, allocation par destinataire, capture et remboursement de crédits. Une allocation ambiguë empêche la libération de la réservation.
- Garde expérimental par destinataire : un envoi déjà tenté ou ambigu n'est pas automatiquement répété ; la capture de crédits est idempotente. Ce garde nécessite un fournisseur injecté qui n'effectue qu'une seule tentative réseau.
- Primitives de file durable avec bail et limitation de débit globale transactionnelle ; elles ne sont pas encore raccordées au worker.
- Adaptateur SMSGate isolé avec option de tentative réseau unique ; le comportement par défaut des autres appelants est inchangé. Les webhooks de cet adaptateur et l’agrégateur restent désactivés.
- Primitives STOP : marqueur global par hachage, puis propagation aux seuls contacts d'organisations. Le garde expérimental vérifie le marqueur avant d'envoyer.

## Bloquants avant activation

1. Intégrer et tester les routes organisations, invitations, contacts, listes, modèles, CSV, campagnes, crédits et statistiques. Les opérations OTP/invitation et import asynchrone ne sont pas implémentées.
2. Intégrer les primitives dans BullMQ, les reprises durables, les planifications, l'annulation et la limitation globale d'envoi ; tester avec Redis et Firestore réels en environnement isolé. Le garde expérimental n'est pas un worker complet.
3. Implémenter les adaptateurs SMS et les webhooks authentifiés de livraison et de désinscription, y compris la réponse STOP unique et le suivi jusqu'à confirmation de livraison. Les primitives STOP ne sont pas branchées au webhook.
4. Le chemin SMSGate isolé possède une option de tentative réseau unique, mais n’est pas encore intégré au worker et SMSGate ne garantit pas une idempotence durable par référence client. Il faut une procédure de réconciliation fournisseur pour tout résultat ambigu. Sans cela, un redémarrage peut créer un doublon ou laisser un message en attente ; ne pas promettre un envoi exactement une fois.
5. Réserver les crédits en fonction des messages personnalisés réellement préparés ; garantir les transitions, les compteurs et le remboursement sous annulation et concurrence. Un envoi ambigu ne doit pas être remboursé ni relancé sans réconciliation.
6. Protéger la suppression de compte propriétaire et gérer transfert et purge ; tester les données des autres membres.
7. Implémenter le checkout d'organisation avec un catalogue serveur configuré explicitement et une confirmation de paiement idempotente. Aucun tarif commercial ne doit être inventé et aucun achat ne doit être accepté si le catalogue est absent.
8. Déployer les index Firestore et les règles appropriées dans un environnement d'essai, puis effectuer les tests de charge, sécurité, livraison, opt-out et reprise ; vérifier les politiques de protection des numéros et de consentement.

Tests isolés :

```sh
node test/org-rbac-tests.js
node test/org-routes-tests.js # composition réelle des routeurs avec base simulée
node test/org-api-wiring-tests.js
node test/org-contacts-routes-tests.js
node test/org-templates-routes-tests.js
node test/org-lists-routes-tests.js
node test/org-campaign-drafts-tests.js
node test/org-credits-routes-tests.js
node test/org-stats-tests.js
node test/org-campaign-outbox-tests.js
node test/org-sms-throttle-tests.js
node test/org-sms-adapter-tests.js
node test/org-smsgate-single-attempt-tests.js
node test/org-estimate-import-tests.js
node test/org-credits-ledger-tests.js
node test/org-campaign-dispatch-tests.js
node test/org-optout-tests.js
```

Ces tests utilisent des mocks en mémoire. Ils ne vérifient ni transactions Firestore concurrentes réelles, ni SMSGate, ni Firebase Messaging, ni Redis/BullMQ, ni paiement en production.

## Compléments et limites opérationnelles

- L'import CSV isolé traite au plus 500 lignes de façon synchrone ; au-delà il refuse sans écriture tant qu'un worker durable n'est pas intégré. En cas de panne durant un import, les lignes déjà enregistrées restent présentes et le rapport indique le nombre importé.
- L'outbox et le limiteur sont expérimentaux, non branchés. Une expiration de bail ne prouve pas qu'un envoi n'a pas eu lieu : une reprise ne doit jamais renvoyer automatiquement sans réconciliation du résultat fournisseur. Le limiteur couvre uniquement les futurs envois organisation qui l'appelleraient, pas le trafic individuel existant ; il suppose des horloges synchronisées.
- Les routes organisation restent non montées, les index non déployés et l'ensemble non validé sur Firestore ou fournisseurs réels. Aucune mise en production n'est revendiquée.

### Travaux complémentaires non activés

- `workers/campaignWorker.js` compose BullMQ, outbox, limitation et garde SMS, avec compteurs transactionnels et reprise des tâches en attente. Il n’est pas démarré par le serveur. Un test utilise Redis/BullMQ local réels avec Firestore et fournisseur simulés ; préparation des campagnes, annulation, push, DLR et réconciliation fournisseur restent à intégrer et valider. Les index de reprise sont définis mais non déployés.
- `orgCreditCatalog` valide un catalogue JSON strict et sans tarifs par défaut ; `orgPaymentSettlement` propose une écriture transactionnelle idempotente après confirmation supposée authentique. Aucun endpoint n'appelle ces fonctions : l'authentification fournisseur, la création et le rapprochement des paiements restent à raccorder. Ne jamais transmettre directement une confirmation issue d'un client ou d'un webhook non authentifié.
- `orgDeliveryReceipt` ne fait qu'une transition locale idempotente liée à l'identifiant du message. Il manque l'authentification du webhook, le mapping fournisseur fiable et la mise à jour atomique des compteurs : il ne doit pas être exposé.

Le worker local inclut maintenant un parcours app puis SMS : message Firestore déterministe, push au plus une tentative, délai configurable, nouvelle vérification du statut lu dans la transaction de prise en charge SMS, et remboursement du solde réservé non utilisé. Les tests `org-app-delivery-tests.js`, `org-app-worker-tests.js` et `org-campaign-dispatch-tests.js` utilisent une base et un push simulés. Le rattachement vérifié des contacts, la préparation effective de campagne et le démarrage du worker restent à raccorder. Une panne après création du message mais avant push peut laisser le message sans notification ; une panne après envoi externe peut nécessiter une réconciliation manuelle. Aucun résultat réel n'est revendiqué.

Le code local des webhooks organisation propose une route DLR HMAC basée sur `SMS_GATEWAY_WEBHOOK_SECRET` et un mapping créé côté serveur depuis l'identifiant fournisseur. Cette nouvelle route n'est pas encore montée. L'inbound existant ne traite STOP organisation et n'exige HMAC strict que si `ORG_STOP_ENABLED=true` ; laisser désactivé tant que la passerelle ne signe pas correctement. La confirmation STOP est au plus une tentative, sous throttle ; après crash/résultat ambigu elle peut nécessiter une réconciliation. `PAYMENT_WEBHOOK_REQUIRE_SIGNATURE=true` impose une signature HMAC aux contrôleurs paiement existants et doit être activé uniquement après configuration des secrets fournisseur respectifs. Les tests locaux ne prouvent pas la compatibilité du format ni les retries avec les fournisseurs réels.

Le checkout organisation local utilise un catalogue explicite `ORG_CREDIT_PACKS_JSON` sans prix par défaut, puis stocke les valeurs serveur avant de renvoyer une URL. Son webhook distinct exige HMAC et interroge SaaSPay côté serveur avant règlement Firestore idempotent. `test/org-checkout-e2e-tests.js` remplace le fournisseur et Firestore par des mocks ; aucune transaction réelle ou sandbox n'a été effectuée. La route webhook reste non montée et la configuration fournisseur (URL, secret, retries, catalogue) doit être vérifiée en staging. Le statut et la création de paiement individuel requièrent désormais l'identité authentifiée et refusent une identité client divergente : les clients doivent transmettre leur jeton.

### Publication de campagne en cours de raccordement

`services/orgCampaignPublish.js` prépare une publication atomique bornée à 150 destinataires : vérification transactionnelle de l'acteur, du brouillon, des listes, des contacts et des STOP, réservation des crédits et création des destinataires et entrées d'outbox dans une même transaction. Les appels simultanés sont idempotents. Les tests de publication et de traitement par worker utilisent Firestore et SMS simulés ; le test BullMQ/Redis utilise Redis local réel. La borne actuelle de 150 est une limite explicite, pas une prise en charge des campagnes de 5 000 destinataires.

La route `send` exige `ORG_CAMPAIGN_SEND_ENABLED=true` et le worker `ORG_CAMPAIGN_WORKER_ENABLED=true`. L'annulation, la reprise des échecs et la protection du compte propriétaire sont désormais implémentées et testées (voir `CHANGELOG.md` 4.8.0) ; la composition d'API et les webhooks org sont montés dans `server.js`. Les états `uncertain` demandent toujours une réconciliation et ne sont jamais renvoyés automatiquement. Restent à faire en environnement réel : essais staging, déploiement des index Firestore (recommandé, non bloquant pour la reprise), configuration STOP (`ORG_STOP_ENABLED`) uniquement si la passerelle signe correctement, activation de `PAYMENT_WEBHOOK_REQUIRE_SIGNATURE` après configuration des secrets, et réconciliation fournisseur des résultats ambigus.
