'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const routes=require('../../../src/routes/voice-realtime');

async function server(t,mode,token=randomUUID()) {
  if(mode==null) delete process.env.VOICE_REALTIME_DRY_RUN; else process.env.VOICE_REALTIME_DRY_RUN=mode;
  process.env.VOICE_REALTIME_TOKEN=token;
  const app=require('fastify')();
  t.after(()=>app.close());
  const queries=[];
  app.decorate('authenticate',async()=>{ throw Error('No UI'); });
  app.decorate('db',{query: async(sql,args)=>{
    queries.push(sql);
    assert.match(sql,/INSERT INTO voice_realtime_calls/);
    return {rows:[{id:1,call_id:args[0],dry_run:args[15]}]};
  }});
  await app.register(routes);
  const request=(url,payload,extra={})=>app.inject({url,method:payload?'POST':'GET',payload,headers:{'x-voice-token':token},...extra});
  return {request,queries};
}
test('loopback, Origin, неверный и короткий токен',async t=>{
  const {request}=await server(t,'1');
  for(const extra of [{headers:{}},{headers:{'x-voice-token':'bad'}},{headers:{origin:'https://example.org'}},{remoteAddress:'192.0.2.1',headers:{'x-forwarded-for':'127.0.0.1'}}]) assert.equal((await request('/invoices/queue',null,extra)).statusCode,403);
  assert.equal((await (await server(t,'1','short')).request('/invoices/queue')).statusCode,503);
});
for (const mode of ['0','1',undefined,'true']) test(`режим ${mode}: токен не даёт прав директора`,async t=>{
  const {request,queries}=await server(t,mode);
  const call_id=randomUUID();
  assert.equal((await request('/invoices/queue')).statusCode,403);
  for(const action of ['approve','reject']) {
    const b={call_id,action,ids:[9001,9002],payment_source:'obs',reason:'дорого',confirmed:true,dry_run:false};
    for(const ids of [[1,1],[1,'2'],[],Array.from({length:21},(_,i)=>i+1)]) assert.equal((await request('/invoices/decide',{...b,ids})).statusCode,400);
    for(const r of await Promise.all([request('/invoices/decide',b),request('/invoices/decide',{...b,dry_run:true})])) {
      assert.equal(r.statusCode,403); assert.equal(r.json().ok,false);
      assert.deepEqual(r.json().results.map(x=>[x.id,x.applied]),[[9001,false],[9002,false]]);
    }
  }
  assert.deepEqual(queries,[]);
  const r=(await request('/calls',{call_id,scenario_id:'ov-invoices',dry_run:false,crm_dry_run:mode!=='1'})).json();
  assert.equal(r.call_id,call_id); assert.equal(r.crm_dry_run,mode==='1'); assert.equal(r.dry_run,true);
});
test('журнал ИИ: только роли с доступом к финансовым данным',async t=>{
  for (const [role, allowed] of [['DIRECTOR_GEN', true], ['BUH', true], ['PROC', true], ['OFFICE_MANAGER', true], ['WAREHOUSE', false], ['TO', false], ['HEAD_TO', false]]) {
    const app=require('fastify')(); t.after(()=>app.close());
    app.decorate('authenticate',async request=>{ request.user={role}; });
    app.decorate('requireRoles',roles=>async(request,reply)=>{
      await app.authenticate(request,reply);
      if(reply.sent) return;
      if(!roles.includes(request.user?.role)) return reply.code(403).send({error:'Недостаточно прав'});
    });
    app.decorate('db',{query:async(sql)=>({rows:/COUNT\(\*\)::int AS total/i.test(sql)?[{total:0,bugs:0,warn:0,good:0}]:/COUNT\(\*\)::int AS c/i.test(sql)?[{c:0}]:[]})});
    await app.register(routes);
    for (const url of ['/journal','/journal/summary']) {
      const r=await app.inject({url,method:'GET',headers:{'x-voice-token':process.env.VOICE_REALTIME_TOKEN||''}});
      if (allowed) assert.equal(r.statusCode,200,`${role} ${url}`);
      else assert.equal(r.statusCode,403,`${role} ${url}`);
    }
  }
});
