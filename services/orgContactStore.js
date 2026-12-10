'use strict';
const {digestPhone}=require('./orgCampaignDispatch');
/** Caller must validate and normalize fields before calling. */
async function createContact(db,orgRef,input){
 const phone=input.phoneE164,hash=digestPhone(phone),contact=orgRef.collection('contacts').doc();
 const index=orgRef.collection('contact_phone_keys').doc(hash),global=db.collection('org_phone_optouts').doc(hash),now=new Date().toISOString();
 const data=await db.runTransaction(async tx=>{
  const [key,stop]=await Promise.all([tx.get(index),tx.get(global)]);
  if(key.exists&&key.data().contactId)throw Object.assign(new Error('Duplicate'),{code:'DUPLICATE_PHONE'});
  const optedOut=input.optedOut===true||(key.exists&&key.data().optedOut===true)||(stop.exists&&stop.data().optedOut===true);
  const value={displayName:input.displayName,phoneE164:phone,tags:input.tags||[],customFields:input.customFields||{},optedOut,optedOutAt:optedOut?now:null,source:input.source||'manual',linkedUserUid:null,createdAt:now,updatedAt:now};
  tx.create(contact,value);tx.set(index,{contactId:contact.id,optedOut},{merge:true});return value;
 });
 return {id:contact.id,...data};
}
module.exports={createContact};
