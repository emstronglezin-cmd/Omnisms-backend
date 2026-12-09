'use strict';

// Marqueur, abonnement et activation sont écrits atomiquement : une panne ou
// deux instances concurrentes ne peuvent laisser un marqueur sans activation.
const crypto = require('crypto');

async function activate({ userId, checkoutId, transactionId, amount, currency, paidAt, verifiedVia }) {
  if (!checkoutId || String(checkoutId).includes('/')) throw new Error('Invalid checkout id');
  const db = require('../config/firebase');
  const id = String(checkoutId);
  const marker = db.collection('payment_intents').doc(id);
  const payment = db.collection('leekpay_payments').doc(id);
  const user = db.collection('users').doc(String(userId));
  const sub = db.collection('subscriptions').doc('payment_' + crypto.createHash('sha256').update(id).digest('hex'));
  return db.runTransaction(async tx => {
    const [intentSnap, paymentSnap] = await Promise.all([tx.get(marker), tx.get(payment)]);
    if ((intentSnap.exists && intentSnap.data()?.processed === true) ||
        (paymentSnap.exists && paymentSnap.data()?.premiumActivated === true)) return false;
    if (intentSnap.exists && intentSnap.data()?.type !== 'premium') throw new Error('Payment intent id already used');
    const now = new Date().toISOString();
    tx.set(marker, { type: 'premium', processed: true, checkoutId: id, userId, processedAt: now }, { merge: true });
    tx.set(user, { isSubscribed: true, premium: true, subscribedAt: paidAt || now,
      paymentMethod: 'leekpay', paymentProvider: 'leekpay', transactionId: transactionId || id,
      checkoutId: id, updatedAt: now }, { merge: true });
    tx.set(sub, { userId, isSubscribed: true, subscribedAt: paidAt || now, paymentMethod: 'leekpay',
      transactionId: transactionId || id, checkoutId: id, amount, currency, app: 'OmniSMS', createdAt: now });
    tx.set(payment, { premiumActivated: true, activatedAt: now, activatedUserId: userId, verifiedVia, updatedAt: now }, { merge: true });
    return true;
  });
}
module.exports = { activate };
