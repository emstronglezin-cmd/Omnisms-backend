# Organisations — étape 0 : ligne de base

Référence locale avant raccordement : les 14 suites ci-dessous ont terminé avec code 0 ; ce sont des tests locaux/simulés, pas une preuve d'envoi réel :

```sh
for f in test/smsgate-provider-tests.js test/smsgate-auth401-tests.js \
 test/smsgate-restore-tests.js test/smsgate-routing-isolation-tests.js \
 test/smsgate-aliases-tests.js test/sms-inbound-tests.js \
 test/routing-matrix-tests.js test/routing-offline-hold-tests.js \
 test/routing-presence-tests.js test/offline-sms-tests.js \
 test/sms-fallback-tests.js test/android-gateway-tests.js \
 test/gateway-pool-tests.js test/session11-inbound-routing-tests.js; do
  node "$f" || exit 1
done
npm test
```

Résultats détaillés : inbound 23/23, matrice de routage 57/57, session inbound 19/19 ; `npm test` : 62/62 et OAuth 31/31. La suite `smsgate-auth401-tests.js` inclut une sonde publique avec de faux identifiants, sans envoi de SMS ; les autres essais cités utilisent des mocks ou des serveurs locaux. Aucun SMS ni paiement réel n'a été effectué. Les tests existants ne prouvent pas que le service Render ou un opérateur effectue réellement les livraisons.

Hygiène Git : `env.save` était suivi (initialisation du dépôt), mais sa version HEAD est vide hormis un caractère. Il est retiré de l'index, conservé localement et ignoré pour la suite. Les motifs de sauvegardes sont ignorés ; des sauvegardes de code précédemment suivies nécessitent un nettoyage distinct. Un balayage non exhaustif de l'historique selon des signatures de tokens GitHub, clés API Google, clés SaaSPay et blocs PEM a relevé des marqueurs PEM dans `.env.example`, `test/offline-sms-tests.js` et d'anciennes copies de documentation dotenv ; des occurrences restent à vérifier manuellement, sans conclure à une fuite de clé privée réelle. Ce balayage ne prouve pas l'absence d'autres secrets. Le token GitHub communiqué dans la conversation doit être révoqué ; le fragment Redis affiché dans les logs doit être considéré comme exposé et les identifiants Redis vérifiés/renouvelés selon la politique de sécurité.
