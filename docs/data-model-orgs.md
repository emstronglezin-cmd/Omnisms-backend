# Modèle Firestore — organisations (contrat cible)

Les collections ci-dessous sont créées par les écritures du backend, pas par une opération administrative sur la production. Tous les accès sont autorisés côté serveur ; les règles clients Firestore ne doivent pas permettre l'écriture directe des soldes, des rôles ou des campagnes. Le modèle est additif : aucune migration des données personnelles n'est supposée.

## Organisations

- `organizations/{orgId}` : `name`, `type` (`school|association|worship|business|ngo|other`), `ownerUid`, `createdAt`, `plan` (`free|pilot|pro`), `settings` (`senderName`, `defaultChannelPolicy`, `timezone`) et `stats` agrégées.
- `organizations/{orgId}/members/{uid}` : `role` (`owner|admin|sender`), `invitedBy`, `joinedAt`, `phoneE164`. Le document propriétaire et le champ `ownerUid` doivent être créés et transférés atomiquement ; le dernier propriétaire ne peut pas être supprimé.
- `organizations/{orgId}/contacts/{contactId}` : `displayName`, `phoneE164`, `tags[]`, `customFields`, `optedOut`, `optedOutAt`, `source`, `linkedUserUid`. Pour éviter deux contacts avec le même numéro sous concurrence, utiliser une clé déterministe ou un index d'unicité transactionnel, et ne jamais fusionner silencieusement un consentement STOP.
- `organizations/{orgId}/lists/{listId}` : `name`, `description`, `contactIds[]` **ou** `tagFilter[]`, `count`. `count` est une valeur dérivée ; une campagne déduplique les contacts de toutes les listes.
- `organizations/{orgId}/templates/{templateId}` : `name`, `body` et variables autorisées.
- `organizations/{orgId}/campaigns/{campaignId}` : `title`, `body`, `listIds[]`, `channelPolicy`, `scheduledAt`, `status`, `counts` (`total`, `queued`, `sentApp`, `sentSms`, `delivered`, `failed`, `optedOut`), `estimatedCredits`, `consumedCredits`, `createdBy`, dates et informations de réservation.
- `organizations/{orgId}/campaigns/{campaignId}/recipients/{contactId}` : `channelUsed`, `status`, `providerMessageId`, `error` et dates. L'identifiant du contact constitue une clé idempotente par campagne. Les compteurs sont mis à jour dans la même transaction que le changement d'état ; `sent` n'est pas `delivered`.

## Crédits et comptabilité

Les collections existantes `credit_balances` et `credit_ledger` sont conservées. Pour les organisations, employer un espace de clés distinct de celui des UID personnels, par exemple `credit_balances/org:{orgId}` ; écrire `ownerType: org` et `ownerId: orgId` dans les nouveaux soldes et écritures. Les anciens documents personnels, sans ces champs, restent des crédits individuels : aucune réinterprétation ni migration implicite. Les écritures du ledger sont immuables et idempotentes, avec réservation/capture/remboursement atomiques et solde jamais négatif. L'achat d'un pack est désactivé si les prix et quantités ne sont pas explicitement configurés côté serveur.

## Fiabilité et confidentialité

Une clé Firestore permet de dédupliquer les traitements et débits, mais **ne prouve pas à elle seule l'absence de double SMS** : si le fournisseur accepte un SMS puis que la connexion tombe avant l'enregistrement de la réponse, le résultat est inconnu. Un envoi exactement une fois nécessite une idempotence fournisseur basée sur `clientRef`, ou une réconciliation fournisseur avant toute nouvelle tentative ; à défaut, l'état ambigu doit rester en attente de réconciliation, sans renvoi aveugle.

Les listes volumineuses et les campagnes peuvent dépasser les limites d'un document, d'une transaction ou d'un lot Firestore : fractionner les travaux et ne pas dépendre d'une seule transaction pour créer tous les destinataires. La pagination doit utiliser un ordre déterministe et un curseur opaque. Les numéros ne doivent pas apparaître en clair dans les logs ; les champs de données restent nécessaires au routage et doivent être protégés par les règles d'accès.

Les index ajoutés dans `firestore.indexes.json` sont des définitions à déployer séparément ; leur présence dans le dépôt ne prouve pas qu'ils sont actifs en production.

### Index d'unicité et désinscription (primitives locales)

`organizations/{orgId}/contact_phone_keys/{sha256(phoneE164)}` conserve `contactId` et `optedOut` : la création ou modification d'un contact et sa clé sont atomiques. Une clé sans `contactId` est une tombstone évitant de perdre une désinscription après suppression puis réimport. `org_phone_optouts/{sha256(phoneE164)}` est un marqueur global d'opposition. Ces documents ne contiennent pas de numéro en clair, mais le hachage non salé d'un numéro reste une donnée sensible et ne doit pas être accessible aux clients. L'annulation d'une opposition exige un mécanisme de réinscription vérifié ; une simple mise à jour de contact ne peut pas l'effacer.
