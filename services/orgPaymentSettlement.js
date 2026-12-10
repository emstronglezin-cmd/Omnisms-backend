'use strict';
/** Experimental settlement only. Not reachable from HTTP or payment webhooks.
 * `confirmed` MUST be obtained by a server-side authoritative provider lookup,
 * never from an untrusted webhook body or client. Caller must match checkoutId.
 */
const crypto=require('crypto');
const safeId=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,200}$/.test(s);
const error=code=>Object.assign(new Error('Organization payment settlement refused'),{code});
async function settleConfirmedPayment(db,{checkoutId,confirmed}) {
 if(!safeId(checkoutId)||!confirmed||confirmed.status!=='paid'||confirmed.checkoutId!==checkoutId||!Number.isSafeInteger(confirmed.amount)||confirmed.amount<1||confirmed.currency!=='XOF')throw error('UNVERIFIED_PAYMENT');
 const ref=db.collection('org_credit_checkouts').doc(checkoutId);
 const ledgerId='org-purchase-'+crypto.createHash('sha256').update(checkoutId).digest('hex');
 return db.runTransaction(async tx=>{
  const order=await tx.get(ref);
  if(!order.exists)throw error('CHECKOUT_NOT_FOUND');
  const v=order.data();
  if(!safeId(v.orgId)||v.checkoutId!==checkoutId||!Number.isSafeInteger(v.amount)||v.amount<1||v.amount!==confirmed.amount||v.currency!=='XOF'||v.currency!==confirmed.currency||!Number.isSafeInteger(v.credits)||v.credits<1)throw error('PAYMENT_MISMATCH');
  const balanceRef=db.collection('credit_balances').doc('org:'+v.orgId),ledgerRef=db.collection('credit_ledger').doc(ledgerId);
  const [balance,previous]=await Promise.all([tx.get(balanceRef),tx.get(ledgerRef)]);
  if(v.status==='settled') {
   if(!previous.exists||previous.data().ownerId!==v.orgId||previous.data().delta!==v.credits||previous.data().reference!==checkoutId)throw error('SETTLEMENT_CONFLICT');
   return {alreadyDone:true};
  }
  if(v.status!=='pending'||previous.exists)throw error('SETTLEMENT_CONFLICT');
  const b=balance.exists?balance.data():{ownerType:'org',ownerId:v.orgId,balance:0,reserved:0};
  const reserved=b.reserved===undefined?0:b.reserved;
  if(b.ownerType!=='org'||b.ownerId!==v.orgId||!Number.isSafeInteger(b.balance)||b.balance<0||!Number.isSafeInteger(reserved)||reserved<0||!Number.isSafeInteger(b.balance+v.credits))throw error('ACCOUNT_CONFLICT');
  const now=new Date().toISOString(),next=b.balance+v.credits;
  tx.set(balanceRef,{ownerType:'org',ownerId:v.orgId,balance:next,reserved,updatedAt:now},{merge:true});
  tx.create(ledgerRef,{ownerType:'org',ownerId:v.orgId,type:'PURCHASE',delta:v.credits,reference:checkoutId,balanceAfter:next,createdAt:now});
  tx.update(ref,{status:'settled',settledAt:now,updatedAt:now});
  return {alreadyDone:false,balance:next};
 });
}
module.exports={settleConfirmedPayment};
