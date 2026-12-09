'use strict';
/**
 * OmniSMS — Stockage durable des fichiers audio (optionnel, C-03 / V13)
 * ════════════════════════════════════════════════════════════════════
 *
 * Contexte : le disque de Render est éphémère — les fichiers audio de
 * `uploads/audio/` disparaissent à chaque redéploiement. Les petits vocaux
 * (≤ MAX_AUDIO_B64 dans routes/audio.v2.js) sont déjà conservés en base64
 * dans Firestore ; ce service couvre les fichiers plus volumineux via
 * Firebase Storage (SDK firebase-admin DÉJÀ installé — aucune dépendance
 * ajoutée, aucun compte externe créé par ce code).
 *
 * Activation (aucune activation implicite) :
 *   1. Dans la console Firebase du projet : activer « Storage »
 *      (un bucket <projet>.appspot.com est alors provisionné par Firebase —
 *      ce code ne crée jamais de bucket).
 *   2. Variable d'environnement à ajouter (Render → Environment) :
 *        FIREBASE_STORAGE_BUCKET = <nom-du-bucket>   (ex. mon-projet.appspot.com)
 *   3. Redéployer. Sans cette variable, le service est INACTIF et le
 *      comportement actuel (base64 Firestore / URL disque) est inchangé.
 *
 * Sécurité : les objets restent PRIVÉS côté bucket ; l'URL produite contient
 * un jeton de téléchargement aléatoire (firebaseStorageDownloadTokens) —
 * URL-capacité, comme les URLs-UUID actuelles de /uploads. Les règles
 * Firebase Storage peuvent en outre refuser toute lecture sans jeton.
 *
 * Aucune valeur secrète n'est manipulée ici : l'authentification réutilise
 * FIREBASE_SERVICE_ACCOUNT_JSON déjà configurée.
 */

const crypto = require('crypto');
const { logger } = require('../middleware/logger');

const PREFIX = 'audio/';

/** Nom du bucket configuré (chaîne vide = service inactif). */
function bucketName() {
  return (process.env.FIREBASE_STORAGE_BUCKET || '').trim();
}

/**
 * Instance bucket ou null.
 * Require paresseux : le wrapper firebase-admin peut être stubbé en test.
 */
function getBucket() {
  const name = bucketName();
  if (!name) return null;
  try {
    const admin = require('../firebase-admin');
    if (!admin || admin._stub || typeof admin.storage !== 'function') return null;
    return admin.storage().bucket(name);
  } catch (err) {
    logger.warn('[AudioStorage] Bucket indisponible', { error: err.message });
    return null;
  }
}

/** Service actif uniquement si la variable est posée ET le SDK opérationnel. */
function isEnabled() {
  return getBucket() !== null;
}

/**
 * Téléverse un buffer audio vers le bucket.
 * @param {Buffer} buffer        contenu du fichier
 * @param {string} destName      nom d'objet (ex. « audio/<uuid>.ogg »)
 * @param {string} contentType   MIME
 * @returns {Promise<{storagePath:string, downloadUrl:string}>}
 *   downloadUrl : URL-capacité permanente (jeton), directement lisible par
 *   les lecteurs audio des clients.
 */
async function uploadBuffer(buffer, destName, contentType) {
  const bucket = getBucket();
  if (!bucket) throw new Error('Firebase Storage non configuré (FIREBASE_STORAGE_BUCKET).');

  const token       = crypto.randomUUID();
  const storagePath = destName.startsWith(PREFIX) ? destName : `${PREFIX}${destName}`;

  await bucket.file(storagePath).save(buffer, {
    resumable : false,
    metadata  : {
      contentType: contentType || 'application/octet-stream',
      metadata   : { firebaseStorageDownloadTokens: token },
    },
  });

  const downloadUrl =
    `https://firebasestorage.googleapis.com/v0/b/${bucket.name}` +
    `/o/${encodeURIComponent(storagePath)}?alt=media&token=${token}`;

  logger.info('[AudioStorage] Fichier téléversé', { storagePath, size: buffer.length });
  return { storagePath, downloadUrl };
}

/**
 * Télécharge un objet du bucket vers un fichier local temporaire
 * (utilisé par la transcription quand le disque éphémère a perdu le fichier).
 * @returns {Promise<void>}
 */
async function downloadToFile(storagePath, destPath) {
  const bucket = getBucket();
  if (!bucket) throw new Error('Firebase Storage non configuré (FIREBASE_STORAGE_BUCKET).');
  await bucket.file(storagePath).download({ destination: destPath });
  logger.info('[AudioStorage] Fichier récupéré depuis le bucket', { storagePath });
}

module.exports = { isEnabled, uploadBuffer, downloadToFile, bucketName };
