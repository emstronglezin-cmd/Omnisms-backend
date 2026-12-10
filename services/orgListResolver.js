'use strict';
/** Resolve list membership without trusting client-provided counts. */
function byId(a,b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; }
async function resolveContacts(db,orgRef,def){
 if(Array.isArray(def.tagFilter)){
  if(!def.tagFilter.length||def.tagFilter.length>10) throw Object.assign(new Error('Invalid tag filter'),{code:'INVALID_SELECTION'});
  const snap=await orgRef.collection('contacts').where('tags','array-contains-any',def.tagFilter).limit(5001).get();
  if(snap.docs.length>5000) throw Object.assign(new Error('List too large'),{code:'LIST_TOO_LARGE'});
  return snap.docs.map(d=>({...d.data(),id:d.id})).sort(byId);
 }
 const ids=Array.isArray(def.contactIds)?def.contactIds:[];
 if(ids.length>500 || ids.some(x=>typeof x!=='string'||!x||x.includes('/'))) throw Object.assign(new Error('Invalid contact list'),{code:'INVALID_SELECTION'});
 if(!ids.length)return [];
 const snaps=await db.getAll(...ids.map(id=>orgRef.collection('contacts').doc(id)));
 return snaps.filter(d=>d.exists).map(d=>({...d.data(),id:d.id})).sort(byId);
}
module.exports={resolveContacts};
