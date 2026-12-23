'use strict';
/** Tests — Anti-blocage SIM (simGuard) :
 *  heures creuses (différé au matin), warm-up progressif, jitter anti-pattern,
 *  composition avec le throttle (worker : différé « avant envoi »),
 *  pool multi-SIM : failover interrompu sur résultat ambigu, capacité warm-up. */
process.env.LOG_LEVEL='error';
process.env.SIM_GUARD_ENABLED='true';
process.env.SIM_QUIET_HOURS='22-06';
process.env.SIM_TZ_OFFSET_MINUTES='0';
process.env.SIM_WARMUP_ENABLED='true';
process.env.SIM_WARMUP_START_CAP='50';
process.env.SIM_WARMUP_DAILY_INCREMENT='50';
process.env.SIM_JITTER_FACTOR='0.5';
const assert=require('assert'),path=require('path');
const ROOT=path.join(__dirname,'..');
const simGuard=require(path.join(ROOT,'services','simGuard.js'));

const H=3600000;
const at=(h,min=0)=>Date.UTC(2026,11,10,h,min); // 2026-12-10 (BF = UTC+0)

(async()=>{
  /* ── 1. Heures creuses ── */
  assert.deepEqual(simGuard.checkSendWindow({now:at(7)}),{allowed:true},'07h autorisé');
  assert.deepEqual(simGuard.checkSendWindow({now:at(21,59)}),{allowed:true},'21h59 autorisé');
  const night=simGuard.checkSendWindow({now:at(23,30)});
  assert.equal(night.allowed,false);
  assert.equal(night.reason,'quiet_hours');
  assert.ok(night.retryAfterMs>=6*H&&night.retryAfterMs<=6.6*H,'différé ≈ 6h30 jusqu\'au matin : '+night.retryAfterMs);
  const early=simGuard.checkSendWindow({now:at(2)});
  assert.equal(early.allowed,false);
  assert.ok(early.retryAfterMs>=4*H&&early.retryAfterMs<=4.6*H,'02h → différé ≈ 4h');
  assert.equal(simGuard.checkSendWindow({now:at(22)}).allowed,false,'22h00 pile → bloqué');
  console.log('PASS heures creuses : 22h-6h → différé au matin, journée autorisée');

  /* ── 2. Désactivation → aucun changement de comportement ── */
  process.env.SIM_GUARD_ENABLED='false';
  assert.deepEqual(simGuard.checkSendWindow({now:at(23,30)}),{allowed:true},'désactivé : nuit autorisée');
  process.env.SIM_GUARD_ENABLED='true';
  console.log('PASS drapeau : SIM_GUARD_ENABLED=false → comportement historique');

  /* ── 3. Warm-up progressif ── */
  const today=at(12);
  const daysAgo=n=>new Date(today-n*86400000).toISOString();
  let w=simGuard.warmUpCapFor({dailyCapacity:500,createdAt:daysAgo(0)},{now:today});
  assert.deepEqual({cap:w.cap,day:w.day},{cap:50,day:0},'SIM neuve : 50/jour');
  w=simGuard.warmUpCapFor({dailyCapacity:500,createdAt:daysAgo(3)},{now:today});
  assert.equal(w.cap,200,'jour 3 : 50+3×50=200');
  w=simGuard.warmUpCapFor({dailyCapacity:500,createdAt:daysAgo(20)},{now:today});
  assert.equal(w.cap,500,'jour 20 : plafond d\'origine atteint');
  w=simGuard.warmUpCapFor({dailyCapacity:500},{now:today});
  assert.equal(w.cap,50,'sans date d\'activation : plafond le plus strict');
  w=simGuard.warmUpCapFor({dailyCapacity:100,createdAt:daysAgo(9)},{now:today});
  assert.equal(w.cap,100,'jamais au-delà de la capacité matérielle');
  console.log('PASS warm-up : 50 → +50/jour → plafond (jamais au-delà de la capacité)');

  /* ── 4. Jitter anti-pattern ── */
  assert.equal(simGuard.jitteredIntervalMs(30000,{rng:()=>0}),30000,'rng=0 → base');
  assert.equal(simGuard.jitteredIntervalMs(30000,{rng:()=>1}),45000,'rng=1 → base×1,5');
  for(let i=0;i<20;i++){
    const j=simGuard.jitteredIntervalMs(30000);
    assert.ok(j>=30000&&j<=45000,'jitter borné : '+j);
  }
  console.log('PASS jitter : intervalle randomisé dans [base, base×1,5]');

  /* ── 5. Composition avec le throttle + worker (différé AVANT envoi) ── */
  const {processTask}=require(path.join(ROOT,'services','orgCampaignWorker.js'));
  const innerCalls=[];let sent=0;
  const ids={orgId:'o',campaignId:'c',contactId:'r'};
  const outbox={acquire:async()=>({acquired:true,leaseId:'l'}),ownsLease:async()=>true,
    finish:async(_d,_i,o)=>{innerCalls.push(o);return{updated:true,status:o.outcome==='retry'?'pending':o.outcome};}};
  const inner={reserveSlot:async()=>({allowed:true})};
  const wrapped=simGuard.composeThrottle(inner);
  const mkTask=()=>processTask({db:{},ids,workerId:'w',outbox,throttle:wrapped,now:()=>at(23,30),
    loadPrepared:async()=>({message:'Bonjour',segments:1,phoneHash:'a'.repeat(64),channelPolicy:'sms_only'}),
    finalize:async()=>({updated:true}),completeCampaign:async()=>({}),deliverInApp:async()=>({state:'unlinked'}),
    readApp:async()=>false,dispatch:async()=>{sent++;return{state:'sent'};}});
  let r=await mkTask();
  assert.equal(r.status,'pending');
  assert.ok(innerCalls[0].retryDelayMs>=6*H,'worker différé jusqu\'au matin');
  assert.equal(sent,0,'AUCUN envoi pendant les heures creuses');
  r=await processTask({db:{},ids,workerId:'w',outbox,throttle:wrapped,now:()=>at(12),
    loadPrepared:async()=>({message:'Bonjour',segments:1,phoneHash:'a'.repeat(64),channelPolicy:'sms_only'}),
    finalize:async()=>({updated:true}),completeCampaign:async()=>({}),deliverInApp:async()=>({state:'unlinked'}),
    readApp:async()=>false,dispatch:async()=>{sent++;return{state:'sent'};}});
  assert.equal(r.status,'done');assert.equal(sent,1,'journée : envoi normal');
  console.log('PASS worker : nuit → tâche différée (0 envoi, 0 crédit), jour → envoi');

  /* ── 6. Pool multi-SIM : failover interrompu sur ambigu (anti-doublon) ── */
  const pool=require(path.join(ROOT,'services','gatewayPool.js'));
  const docs=new Map();
  const snap=p=>({exists:docs.has(p),id:p.split('/').at(-1),data:()=>docs.has(p)?JSON.parse(JSON.stringify(docs.get(p))):undefined});
  const realNow=Date.now();
  const realDaysAgo=n=>new Date(realNow-n*86400000).toISOString();
  const todayKey=new Date(realNow).toISOString().slice(0,10).replace(/-/g,'');
  const mkDevice=id=>({id,status:'online',dailyCapacity:500,minIntervalMs:0,messagesSentToday:0,dayKey:todayKey,lastHeartbeatAt:new Date(realNow).toISOString(),breaker:'closed'});
  const mockDb={collection:name=>({doc:id=>({get:async()=>snap(name+'/'+id),set:async(d,o)=>{docs.set(name+'/'+id,Object.assign(o&&o.merge?docs.get(name+'/'+id)||{}:{},JSON.parse(JSON.stringify(d))));},update:async d=>{const c=docs.get(name+'/'+id)||{};Object.assign(c,JSON.parse(JSON.stringify(d)));docs.set(name+'/'+id,c);}}),
    limit:()=>({get:async()=>({docs:[...docs.keys()].filter(k=>k.startsWith(name+'/')).map(k=>({id:k.split('/')[1],data:()=>JSON.parse(JSON.stringify(docs.get(k)))}))})}),
    get:async()=>({docs:[...docs.keys()].filter(k=>k.startsWith(name+'/')).map(k=>({id:k.split('/')[1],data:()=>JSON.parse(JSON.stringify(docs.get(k)))}))})}),
    runTransaction:async fn=>fn({get:async r=>snap(r.path||'x'),set:async()=>{},update:async()=>{}})};
  const deviceCalls=[];
  docs.set('gateway_devices/d1',mkDevice('d1'));
  docs.set('gateway_devices/d2',mkDevice('d2'));
  const outcome=await pool.sendViaPool({db:mockDb,payload:{to:'+22670000000',text:'x'},
    send:async(dev)=>{
      deviceCalls.push(dev.id);
      if(dev.id==='d1')return{success:false,ambiguous:true,stopPool:true,error:'timeout'};
      return{success:true};
    }});
  assert.equal(outcome.success,false);
  assert.deepEqual(deviceCalls,['d1'],'d2 JAMAIS tenté après un résultat ambigu');
  assert.equal(outcome.tried.length,1);
  // Échec FRANC → failover vers la SIM suivante
  const outcome2=await pool.sendViaPool({db:mockDb,payload:{to:'+22670000000',text:'x'},
    send:async(dev)=>{
      deviceCalls.push('hard:'+dev.id);
      if(dev.id==='d1')return{success:false,error:'AUTH_REJECTED'};
      return{success:true,providerMessageId:'gw-2'};
    }});
  assert.equal(outcome2.success,true);assert.equal(outcome2.deviceId,'d2');
  assert.ok(deviceCalls.includes('hard:d2'),'échec franc → bascule sur d2');
  console.log('PASS pool : ambigu → failover interrompu ; échec franc → SIM suivante');

  /* ── 7. Pool : capacité warm-up appliquée ── */
  docs.set('gateway_devices/dw',{...mkDevice('dw'),messagesSentToday:50,createdAt:realDaysAgo(0)});
  const avail=await pool.listAvailableDevices(mockDb);
  assert.ok(!avail.some(d=>d.id==='dw'),'SIM neuve à 50/50 (warm-up) retirée du pool aujourd\'hui');
  docs.set('gateway_devices/dw',{...mkDevice('dw'),messagesSentToday:50,createdAt:realDaysAgo(10)});
  const avail2=await pool.listAvailableDevices(mockDb);
  assert.ok(avail2.some(d=>d.id==='dw'),'SIM rodée (jour 10, cap 550→500) toujours disponible');
  console.log('PASS pool : warm-up borne la capacité quotidienne par SIM');

  /* ── 8. Diagnostic ── */
  const d=simGuard.diag();
  assert.equal(d.enabled,true);
  assert.deepEqual(d.quietHours,{window:'22-06',tzOffsetMinutes:0});
  assert.equal(d.warmUp.startCap,50);
  console.log('PASS diagnostic : /api/diag/sim-guard exposera la config (aucun secret)');

  console.log('SimGuard anti-blocage: PASS (aucun envoi réel)');
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
