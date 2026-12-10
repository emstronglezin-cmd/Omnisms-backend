'use strict';
/** Server-priced organization checkout. Never accepts an amount from a client. */
const crypto=require('crypto');
const {getPack}=require('./orgCreditCatalog');
const valid=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,200}$/.test(s);
const validDoc=s=>typeof s==='string'&&s.length>0&&s.length<=500&&!s.includes('/');
const err=code=>Object.assign(new Error('Organization checkout unavailable'),{code});
function origin(raw){try{const u=new URL(raw);if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash)return null;return u.origin;}catch(_){return null;}}
async function createOrgCheckout({db,provider,orgId,actorUid,packId}){
 if(!valid(orgId)||!validDoc(actorUid))throw err('INVALID_REFERENCE');
 const pack=getPack(packId);
 const backend=origin(process.env.BACKEND_URL||process.env.RENDER_EXTERNAL_URL),frontend=origin(process.env.FRONTEND_URL);
 if(!backend||!frontend||!String(process.env.SAASPAY_WEBHOOK_SECRET||'').trim()||!provider?.isConfigured?.())throw err('CHECKOUT_UNAVAILABLE');
 const orderId=crypto.randomUUID(),order=db.collection('org_credit_orders').doc(orderId),org=db.collection('organizations').doc(orgId),member=org.collection('members').doc(actorUid);
 await db.runTransaction(async tx=>{
  const [o,m]=await Promise.all([tx.get(org),tx.get(member)]);
  if(!o.exists||!m.exists||!['owner','admin'].includes(m.data().role))throw err('FORBIDDEN');
  tx.create(order,{orderId,orgId,actorUid,packId:pack.id,credits:pack.credits,amount:pack.amount,currency:pack.currency,status:'creating',createdAt:new Date().toISOString()});
 });
 let checkout;
 try{checkout=await provider.createCheckout({amount:pack.amount,currency:pack.currency,description:'OmniSMS crédits organisation',returnUrl:`${frontend}/payment/success`,cancelUrl:`${frontend}/payment/cancel`,metadata:{orderId,kind:'org_credits',webhookUrl:`${backend}/api/payment/webhook/org-credits`}});}catch(_){throw err('PROVIDER_UNAVAILABLE');}
 if(!valid(checkout?.checkoutId)||!origin(checkout?.paymentUrl))throw err('PROVIDER_RESPONSE_INVALID');
 if(checkout.amount!==undefined&&(!Number.isFinite(Number(checkout.amount))||Number(checkout.amount)!==pack.amount))throw err('PROVIDER_RESPONSE_INVALID');
 if(checkout.currency!==undefined&&checkout.currency!==null&&String(checkout.currency).toUpperCase()!==pack.currency)throw err('PROVIDER_RESPONSE_INVALID');
 const checkoutRef=db.collection('org_credit_checkouts').doc(checkout.checkoutId);
 await db.runTransaction(async tx=>{
  const [o,existing]=await Promise.all([tx.get(order),tx.get(checkoutRef)]);
  if(!o.exists||o.data().status!=='creating'||existing.exists)throw err('CHECKOUT_CONFLICT');
  const at=new Date().toISOString();
  tx.create(checkoutRef,{checkoutId:checkout.checkoutId,orderId,orgId,packId:pack.id,credits:pack.credits,amount:pack.amount,currency:pack.currency,status:'pending',createdAt:at});
  tx.update(order,{checkoutId:checkout.checkoutId,status:'pending',updatedAt:at});
 });
 return {checkoutId:checkout.checkoutId,checkoutUrl:checkout.paymentUrl,packId:pack.id,credits:pack.credits,amount:pack.amount,currency:pack.currency};
}
module.exports={createOrgCheckout};
