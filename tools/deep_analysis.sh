#!/usr/bin/env bash
set -uo pipefail
cd /var/www/asgard-crm
cat > /tmp/deep.js <<'EOS'
const APP='/var/www/asgard-crm';process.chdir(APP);
const {Pool}=require(APP+'/node_modules/pg');
const XLSX=require(APP+'/node_modules/xlsx');
const fs=require('fs');
const es=require(APP+'/src/services/excel-structure');
const p=new Pool({host:'localhost',user:'asgard',password:'123456789',database:'asgard_crm',max:2});
(async()=>{
const r=await p.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=2138 ORDER BY id DESC LIMIT 1');
const rj=r.rows[0].report_json||{};const pos=rj.dv_positions||[];
console.log('=== 1. clean_count в карточке:');
const cc=new Map();
for(const x of pos){const k=String(x.clean_count==null?'null':x.clean_count);cc.set(k,(cc.get(k)||0)+1);}
console.log('  ',JSON.stringify([...cc.entries()]));
console.log('=== 2. без нормы (нет mh/days):',pos.filter(x=>!(Number(x.mh)>0)).length,'из',pos.length);
const noNorm=pos.filter(x=>!(Number(x.mh)>0));
const byCat=new Map();
for(const x of noNorm){const k=String(x.category_code||'(нет)')+'.'+String(x.method_code||'(нет)');byCat.set(k,(byCat.get(k)||0)+1);}
console.log('   по категориям (топ-10):',JSON.stringify([...byCat.entries()].sort((a,b)=>b[1]-a[1]).slice(0,10)));
console.log('   примеры без нормы:');
noNorm.slice(0,3).forEach(x=>console.log('    ',JSON.stringify({name:String(x.name).slice(0,60),vol:x.volume,unit:x.unit,cat:x.category_code,meth:x.method_code,norm:x.norm&&x.norm.error})));
console.log('=== 3. что реально в файле по чиcткам:');
const q=await p.query("SELECT id,original_name AS name,COALESCE(file_url,download_url,filename) AS path FROM documents WHERE tender_id=2138 AND original_name ~* '\\.xlsx?$' ORDER BY id LIMIT 2");
let parsed=null;
for(const d of q.rows){const rel=String(d.path||'').replace(/^\/+/,'');let buf=null;
 for(const c of [d.path,APP+'/public/'+rel,APP+'/'+rel]){try{if(c&&fs.existsSync(c)){buf=fs.readFileSync(c);break}}catch(_){}}
 if(!buf)continue;const wb=XLSX.read(buf,{type:'buffer',cellDates:false,cellText:true});
 const pp=es.parseWorkbook(XLSX,wb);
 if(pp&&pp.stats.positions>(parsed?parsed.stats.positions:0))parsed=pp;console.log('  файл',d.id,d.name,'->',pp.stats.positions,'поз.');
 console.log('  mapped clean_count → колонка',JSON.stringify(pp.sheets.filter(s=>s.positions>0).map(s=>({sheet:s.name,clean_count_col:s.mapped.clean_count}))));}
if(parsed){
 const ccSrc=new Map();
 for(const x of parsed.positions){const k=String(x.clean_count==null?'null':x.clean_count);ccSrc.set(k,(ccSrc.get(k)||0)+1);}
 console.log('  clean_count из парсера:',JSON.stringify([...ccSrc.entries()]));
 console.log('  raw_fields первой позиции:',JSON.stringify(parsed.positions[0].raw_fields).slice(0,400));
}
console.log('=== 4. trip_count / visit_plan в карточке:');
console.log('  calc_plan.trip_count:',(rj.calc_plan||{}).trip_count,'| visit_plan.trip_count:',(rj.visit_plan||{}).trip_count,'| visits:',((rj.visit_plan||{}).visits||[]).length);
console.log('  rj.trip_count:',rj.trip_count,'| rj.visit_mode:',rj.visit_mode);
console.log('=== 5. смета:');
const sm=rj.asgard_smeta||{};const t=sm.totals||{};
console.log('  ',JSON.stringify({work_days:t.work_days,person_shifts:t.person_shifts,fot:t.fot,travel:t.travel,cost:t.cost,price_no_vat:t.price_no_vat,trip_count:sm.params&&sm.params.trip_count}));
await p.end();})().catch(async e=>{console.log('FAIL',e.message,(e.stack||'').split('\n')[1]);try{await p.end()}catch(_){}});
EOS
DB_PASSWORD=123456789 node /tmp/deep.js 2>&1 | head -45
