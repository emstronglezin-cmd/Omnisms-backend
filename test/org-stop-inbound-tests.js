'use strict';
const assert=require('assert'),{handleStop}=require('../services/orgStopInbound');
const docs=new Map();let lock=Promise.resolve();
function snapshot(path){return{exists:docs.has(path),id:path.split('/').at(-1),data:()=>structuredClone(docs.get(path))};}
function ref(path){return{path,id:path.split('/').at(-1),collection:n=>collection(path+'/'+n),get:async()=>snapshot(path)};}
function collection(path,filters=[],max=100){
 return{doc:id=>ref(path+'/'+id),where:(field,op,value)=>collection(path,[...filters,[field,op,value]],max),orderBy:()=>collection(path,filters,max),limit:n=>collection(path,filters,n),get:async()=>({docs:[...docs.entries()].filter(([p,v])=>p.startsWith(path+'/')&&!p.slice(path.length+1).includes('/')&&filters.every(([k,op,x])=>op==='=='?v[k]===x:op==='<='?v[k]<=x:false)).slice(0,max).map(([p])=>snapshot(p))})};
}
function apply(path,patch,merge){const d=merge?structuredClone(docs.get(path)||{}):{};for(const [key,v] of Object.entries(patch)){const bits=key.split('.');let target=d;for(const p of bits.slice(0,-1))target=target[p]??={};const k=bits.at(-1);target[k]=v?.constructor?.name==='NumericIncrementTransform'?(target[k]||0)+v.operand:structuredClone(v);}docs.set(path,d);}
const db={collection,runTransaction(fn){const task=lock.then(async()=>{const ops=[];const tx={get:async r=>snapshot(r.path),create:(r,v)=>ops.push(['create',r.path,v]),update:(r,v)=>ops.push(['update',r.path,v]),set:(r,v,o)=>ops.push(['set',r.path,v,o])};const result=await fn(tx);for(const [op,path,v,o] of ops){if(op==='create'&&docs.has(path))throw Error('exists');if(op==='update'&&!docs.has(path))throw Error('missing');apply(path,v,op==='update'||o?.merge);}return result;});lock=task.catch(()=>{});return task;}};

(async()=>{
 let sends=0,marked=0,slots=0;const input={db,from:'+22670000000',text:'ARRÊT',now:()=>100000,markOptOut:async()=>{marked++;},throttle:{reserveSlot:async()=>{slots++;return{allowed:true};}},provider:{send:async()=>{sends++;return{providerMessageId:'confirmed-by-gateway'};}}};
 assert.deepEqual(await handleStop({...input,text:'#user STOP'}),{handled:false});assert.equal(marked,0);
 const all=await Promise.all(Array.from({length:8},()=>handleStop(input)));assert.equal(sends,1);assert.equal(all.filter(x=>!x.alreadyHandled).length,1);assert.equal(marked,8);
 const throttled={...input,from:'+22670000001',throttle:{reserveSlot:async()=>({allowed:false,retryAfterMs:1000})}};
 await assert.rejects(handleStop(throttled),e=>e.code==='STOP_THROTTLED');assert.equal(sends,1);
 let attempts=0;const ambiguous={...input,from:'+22670000002',provider:{send:async()=>{attempts++;throw Error('unknown');}}};
 assert.equal((await handleStop(ambiguous)).confirmation,'uncertain');assert.equal((await handleStop(ambiguous)).alreadyHandled,true);assert.equal(attempts,1);
 console.log('Organization STOP handler: PASS (at-most-once confirmation, opt-out first, throttle, ambiguous; simulated)');
})().catch(e=>{console.error(e);process.exitCode=1});
