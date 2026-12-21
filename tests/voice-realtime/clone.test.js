'use strict';
// Явный запуск: node tests/voice-realtime/clone.test.js [--apply-v578]
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const env = require('dotenv').parse(fs.readFileSync('.env'));
const pool = new (require('pg').Pool)({host:'127.0.0.1', port:5432, database:'asgard_crm_test', user:env.DB_USER || 'asgard', password:env.DB_PASSWORD, connectionTimeoutMillis:3000});
async function schema() {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const name = 'V578__voice_realtime_core';
    const sql = fs.readFileSync(`migrations/${name}.sql`,'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const {rows:[db]} = await c.query(`SELECT current_database() AS db, host(inet_server_addr()) AS host`);
    assert.deepEqual(db,{db:'asgard_crm_test',host:'127.0.0.1'});
    console.log(db);
    const log = await c.query(`SELECT name, checksum FROM public.migrations WHERE name LIKE 'V578%'`);
    if (!log.rowCount && process.argv.includes('--apply-v578')) {
      await c.query('SET LOCAL search_path=public');
      await c.query(sql);
      await c.query(`INSERT INTO public.migrations(name,checksum,applied_by,source) VALUES($1,$2,CURRENT_USER,'targeted')`,[name,checksum]);
    }
    assert.deepEqual((await c.query(`SELECT name, checksum FROM public.migrations WHERE name LIKE 'V578%'`)).rows,[{name,checksum}]);
    for (const table of ['actions','calls','campaigns','targets','callbacks','dnc','leads']) assert.ok((await c.query('SELECT to_regclass($1) AS t',['public.voice_realtime_'+table])).rows[0].t);
    await c.query('COMMIT');
    console.log('PASS V578: 7 tables, 1 journal entry, checksum');
  } catch(e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
async function run() {
  await schema();
  process.env.VOICE_REALTIME_TOKEN=randomUUID();
  process.env.VOICE_REALTIME_DRY_RUN='1';
  process.env.VOICE_REALTIME_CAMPAIGNS_ENABLED='1';
  process.env.VOICE_REALTIME_MAX_ATTEMPTS='3';
  const db = {pool,query:pool.query.bind(pool)};
  const {claimNext,dispatch}=require('../../tools/voice-realtime/campaign-runner');
  const {finishTarget}=require('../../src/services/voice-queue');
  async function create(mode) {
    process.env.VOICE_REALTIME_DRY_RUN=mode;
    const app = require('fastify')();
    app.decorate('db',db);
    app.decorate('authenticate',async()=>{throw Error('No UI');});
    await app.register(require('../../src/routes/voice-realtime'));
    return app;
  }
  let app = await create('1');
  const post=async(url,payload)=>{
    const r=await app.inject({method:'POST',url,payload,headers:{'x-voice-token':process.env.VOICE_REALTIME_TOKEN}});
    return r.json();
  };
  const call_id=randomUUID();
  const phone='+7000'+require('node:crypto').randomInt(1000000,9999999);
  const ids=[];
  const when=new Date('2099-12-21T10:00:00Z');
  while([0,6].includes(when.getUTCDay())) when.setUTCDate(when.getUTCDate()+1);
  const claim=(id,preview=false,date=when)=>claimNext(db,id,preview,0,date);
  assert.equal((await pool.query('SELECT 1 FROM voice_realtime_dnc WHERE phone_e164=$1',[phone])).rowCount,0);
  try {
    const start=await post('/calls',{call_id,phone_e164:phone,scenario_id:'ov-invoices',status:'in_progress',dry_run:false});
    assert.equal(start.call_id,call_id); assert.equal(start.crm_dry_run,true); assert.equal(start.dry_run,true);
    assert.equal((await post('/calls',{call_id,status:'in_progress',scenario_id:'tickets'})).code,'call_conflict');
    const decide={call_id,action:'approve',payment_source:'regular',ids:[9001,9002],confirmed:true};
    const results=await Promise.all([post('/invoices/decide',decide),post('/invoices/decide',decide)]);
    for (const r of results) assert.deepEqual(r.results.map(x=>[x.id,x.applied]),[[9001,false],[9002,false]]);
    assert.equal((await pool.query('SELECT 1 FROM voice_realtime_actions WHERE call_id=$1',[call_id])).rowCount,0);
    assert.equal((await post('/callbacks',{call_id,confirmed:true,at:when})).ok,false);
    await post('/calls',{call_id,status:'completed',ended_at:new Date()});
    console.log('PASS pilot, UUID, no invoice effects, no callback');
    await app.close(); app=await create('0');
    for(let i=0;i<2;i++) {
      const {rows:[g]}=await pool.query(`INSERT INTO voice_realtime_campaigns(type,status,title) VALUES('tickets','active',$1) RETURNING id`,[call_id]);
      ids.push(g.id);
      await pool.query(`INSERT INTO voice_realtime_targets(campaign_id,phone_e164) VALUES($1,$2)`,[g.id,phone]);
    }
    assert.equal((await claim(ids[0],true)).attempts,0);
    assert.equal(await claim(ids[0],false,new Date('2099-12-21T22:00:00Z')),null);
    const targets=(await Promise.all(ids.map(id=>claim(id)))).filter(Boolean);
    assert.equal(targets.length,1);
    const t=targets[0]; assert.equal(t.attempts,1);
    let sent=0;
    const send=x=>dispatch(db,x,()=>sent++,when);
    await Promise.all([send(t),send(t)]); assert.equal(sent,1);
    assert.equal((await finishTarget(db,t.id,t.call_id,'busy')).status,'retry');
    assert.equal((await finishTarget(db,t.id,t.call_id,'busy')).ok,false);
    const next=await claim(t.campaign_id); assert.equal(next.attempts,2);
    assert.notEqual(next.call_id,t.call_id); assert.equal(await send(t),false);
    assert.equal(await send(next),true);
    console.log('PASS concurrent campaigns, preview, dispatch once, retry, stale UUID');
    const begin=await post('/calls',{call_id:next.call_id,status:'in_progress',scenario_id:'tickets',dry_run:false});
    assert.equal(begin.target_id,t.id); assert.equal(begin.crm_dry_run,false);
    const cb={call_id:next.call_id,confirmed:true,at:when.toISOString()};
    assert.equal((await post('/callbacks',{...cb,confirmed:false})).ok,false);
    assert.equal((await post('/callbacks',{...cb,at:'2020-01-01T00:00:00Z'})).ok,false);
    const [a,b]=await Promise.all([post('/callbacks',cb),post('/callbacks',cb)]);
    assert.ok(a.scheduled,JSON.stringify(a)); assert.equal(a.id,b.id);
    const moved=await post('/callbacks',{...cb,replace_id:a.id,at:new Date(+when+60000)});
    assert.equal(moved.scheduled,true);
    assert.equal((await post('/callbacks',{...cb,cancel:true,replace_id:moved.id})).cancelled,true);
    assert.equal((await post('/callbacks',cb)).code,'stale_callback');
    assert.equal((await post('/callbacks',{...cb,at:new Date(+when-30000)})).scheduled,true);
    assert.equal((await post('/calls',{call_id:next.call_id,status:'completed',ended_at:new Date()})).ok,true);
    assert.equal(await claim(t.campaign_id,false,new Date(+when-60000)),null);
    await app.close(); app=await create('0');
    const due=(await Promise.all([claim(t.campaign_id),claim(t.campaign_id)])).filter(Boolean);
    assert.equal(due.length,1); assert.equal(due[0].attempts,3);
    await Promise.all([send(due[0]),send(due[0])]); assert.equal(sent,3);
    assert.equal((await finishTarget(db,t.id,due[0].call_id,'no_answer')).status,'failed');
    console.log('PASS confirmation, duplicate, move, cancel, restart, callback once, limit');
    const other=await claim(ids.find(id=>id!==t.campaign_id)); assert.ok(other);
    assert.equal((await post('/dnc',{call_id,phone_e164:'+70000000001'})).ok,false);
    for(const r of await Promise.all([post('/dnc',{call_id}),post('/dnc',{call_id})])) assert.equal(r.dnc,true);
    assert.equal(await send(other),false); assert.equal(sent,3);
    assert.equal((await pool.query(`SELECT 1 FROM voice_realtime_dnc WHERE phone_e164=$1`,[phone])).rowCount,1);
    await app.close(); app=await create('1');
    assert.equal((await post('/calls',{call_id:randomUUID(),status:'in_progress',phone_e164:phone,scenario_id:'ov-invoices'})).code,'dnc');
    console.log('PASS persistent DNC, no dispatch after claim');
  } finally {
    await app.close();
    await pool.query('DELETE FROM voice_realtime_actions WHERE call_id IN (SELECT call_id FROM voice_realtime_calls WHERE campaign_id=ANY($1))',[ids]);
    await pool.query('DELETE FROM voice_realtime_callbacks WHERE target_id IN (SELECT id FROM voice_realtime_targets WHERE campaign_id=ANY($1))',[ids]);
    await pool.query('DELETE FROM voice_realtime_calls WHERE call_id=$1 OR campaign_id=ANY($2)',[call_id,ids]);
    await pool.query('DELETE FROM voice_realtime_campaigns WHERE id=ANY($1)',[ids]);
    await pool.query(`DELETE FROM voice_realtime_dnc WHERE phone_e164=$1 AND source='voice-realtime'`,[phone]);
  }
}
run().catch(e=>{console.error(e.code,e.stack.split('\n').slice(0,7).join('\n'));process.exitCode=1;}).finally(()=>pool.end());
