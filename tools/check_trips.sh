#!/usr/bin/env bash
set -uo pipefail
cd /var/www/asgard-crm
cat > /tmp/trips.js <<'EOS'
const APP='/var/www/asgard-crm';process.chdir(APP);
const {Pool}=require(APP+'/node_modules/pg');
const p=new Pool({host:'localhost',user:'asgard',password:'123456789',database:'asgard_crm',max:2});
(async()=>{
const r=await p.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=2138 ORDER BY id DESC LIMIT 1');
const rj=r.rows[0].report_json||{};
const vp=rj.visit_plan||{};const cp=rj.calc_plan||{};
console.log('=== 1. visit_plan целиком (без positions):');
const vpSlim=Object.assign({},vp);delete vpSlim.visits;
console.log(JSON.stringify(vpSlim,null,1).slice(0,1200));
console.log('\n  visits:',JSON.stringify((vp.visits||[]).map(v=>({id:v.id,label:v.label,
  start:v.period_start,end:v.period_end,pos:(v.position_ids||[]).length,wd:v.work_days}))).slice(0,600));
console.log('\n=== 2. calc_plan trip-поля:');
console.log(JSON.stringify({trip_count:cp.trip_count,work_days:cp.work_days,visits_work:(cp.visits_work||[]).length,
  per_trip:cp.work_days_per_trip,window_check:(cp.visit_window_check||[]).length}));
console.log('\n=== 3. периоды позиций в карточке (топ):');
const per=new Map();
for(const x of (rj.dv_positions||[])){const k=String(x.period||'(нет)');per.set(k,(per.get(k)||0)+1);}
console.log(JSON.stringify([...per.entries()].sort((a,b)=>b[1]-a[1]).slice(0,12)));
console.log('уникальных периодов:',per.size);
console.log('\n=== 4. rj-поля про выезды:');
console.log(JSON.stringify({trip_count:rj.trip_count,visit_mode:rj.visit_mode,
  visit_conflicts:rj.visit_conflicts,incomplete:rj.dv_incomplete,expected:rj.dv_expected_rows}));
console.log('\n=== 5. смета params:');
const sm=rj.asgard_smeta||{};
console.log(JSON.stringify({params:sm.params&&{work_days:sm.params.work_days,trip_count:sm.params.trip_count,
  shifts:sm.params.shifts_per_day,shift_hours:sm.params.shift_hours}}));
const t=sm.totals||{};
console.log('totals:',JSON.stringify({work_days:t.work_days,travel:t.travel,person_shifts:t.person_shifts}));
// посмотреть строки дороги и пайковых
const rows=sm.rows||[];
console.log('строки C (командировочные) и A6:');
for(const x of rows.filter(z=>['a6','c1','c2','a1','a2','a3'].includes(z.id))){
  console.log('  ',x.id,x.name,'qty',x.qty,'price',x.price,'sum',x.sum);
}
await p.end();})().catch(async e=>{console.log('FAIL',e.message,(e.stack||'').split('\n')[1]);try{await p.end()}catch(_){}});
EOS
DB_PASSWORD=123456789 node /tmp/trips.js 2>&1 | head -60
