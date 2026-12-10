'use strict';
const assert=require('assert'),{loadCatalog,getPack}=require('../services/orgCreditCatalog');
for(const value of ['', 'bad','[]','{}',JSON.stringify([{id:'x',credits:1,amount:0,currency:'XOF'}]),JSON.stringify([{id:'x',credits:1,amount:100,currency:'USD'}]),JSON.stringify([{id:'x',credits:1,amount:100,currency:'XOF'},{id:'x',credits:1,amount:100,currency:'XOF'}]),JSON.stringify([{id:'x',credits:1,amount:100,currency:'XOF',extra:true}])])assert.throws(()=>loadCatalog(value),e=>e.code==='CATALOG_UNAVAILABLE');
const valid=JSON.stringify([{id:'test',credits:10,amount:200,currency:'XOF'}]);assert.deepEqual(getPack('test',valid),{id:'test',credits:10,amount:200,currency:'XOF'});assert.throws(()=>getPack('other',valid),e=>e.code==='PACK_NOT_FOUND');
console.log('Organization catalog: PASS (no defaults, configured server values, strict validation; simulated)');
