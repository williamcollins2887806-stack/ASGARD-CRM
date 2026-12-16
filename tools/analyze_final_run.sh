#!/usr/bin/env bash
set -uo pipefail
echo "=== JSON-отчёт ПОСЛЕДНЕГО прогона (/tmp/rerun3.log):"
python3 - <<'PY'
import json, re
t = open('/tmp/rerun3.log', encoding='utf-8', errors='replace').read()
starts = [m.start() for m in re.finditer(r'^\{', t, re.M)]
if not starts:
    print('JSON не найден'); raise SystemExit
raw = t[starts[-1]:]
try:
    d = json.loads(raw)
except Exception as e:
    print('парсинг не удался:', e); raise SystemExit
for k in ['positions','norm_filled','with_period','with_clean_count','with_objects',
          'mtr_suggestions','visits','trip_count','visit_mode','incomplete','elapsed_sec']:
    print(f'{k}: {d.get(k)}')
print('calc_plan:', d.get('calc_plan'))
print('smeta:', d.get('smeta'))
per = d.get('periods') or []
print('периодов:', len(per))
PY
echo
echo "=== что записалось в карточку:"
cd /var/www/asgard-crm && node /tmp/card-state.js
echo
echo "=== подробности карточки:"
cat > /tmp/card-deep.js <<'EOS'
const APP='/var/www/asgard-crm';process.chdir(APP);
const {Pool}=require(APP+'/node_modules/pg');
const p=new Pool({host:'localhost',user:'asgard',password:'123456789',database:'asgard_crm',max:2});
(async()=>{
const r=await p.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=2138 ORDER BY id DESC LIMIT 1');
const rj=r.rows[0].report_json||{};
const pos=rj.dv_positions||[];const cp=rj.calc_plan||{};const vp=rj.visit_plan||{};
console.log('позиций в карточке:',pos.length);
console.log('с объёмом:',pos.filter(x=>Number(x.volume)>0).length);
console.log('с objects:',pos.filter(x=>Array.isArray(x.objects)&&x.objects.length).length);
console.log('с clean_count:',pos.filter(x=>Number(x.clean_count)>0).length);
console.log('с mh:',pos.filter(x=>Number(x.mh)>0).length);
console.log('с days:',pos.filter(x=>Number(x.days)>0).length);
console.log('с period:',pos.filter(x=>x.period).length);
console.log('dv_incomplete:',rj.dv_incomplete,'| reason:',rj.dv_incomplete_reason,'| expected:',rj.dv_expected_rows);
console.log('calc_plan:',JSON.stringify({work_days:cp.work_days,crews:cp.crews,trip_count:cp.trip_count,
 per_trip:cp.work_days_per_trip,man_hours:cp.man_hours,fronts:cp.fronts,src:cp.work_days_source}));
console.log('visit_plan:',JSON.stringify({mode:vp.mode,trip_count:vp.trip_count,visits:(vp.visits||[]).length}));
console.log('report trip_count:',rj.trip_count,'| visit_mode:',rj.visit_mode);
// Итоги сметы
const sm=rj.asgard_smeta&&rj.asgard_smeta.totals;
if(sm)console.log('смета totals:',JSON.stringify({cost:sm.cost,price_no_vat:sm.price_no_vat,fot:sm.fot,travel:sm.travel,work_days:sm.work_days,trip_count:sm.trip_count}));
await p.end();})().catch(async e=>{console.log('FAIL',e.message);try{await p.end()}catch(_){}});
EOS
node /tmp/card-deep.js
