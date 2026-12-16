#!/usr/bin/env bash
set -uo pipefail
cd /var/www/asgard-crm
cat > /tmp/inputs.js <<'EOS'
const APP='/var/www/asgard-crm';process.chdir(APP);
const {Pool}=require(APP+'/node_modules/pg');
const XLSX=require(APP+'/node_modules/xlsx');
const fs=require('fs');
const es=require(APP+'/src/services/excel-structure');
const workNorms=require(APP+'/src/services/work-norms');
const p=new Pool({host:'localhost',user:'asgard',password:'123456789',database:'asgard_crm',max:2});
(async()=>{
const r=await p.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=2138 ORDER BY id DESC LIMIT 1');
const rj=r.rows[0].report_json||{};const pos=rj.dv_positions||[];
console.log('=== A. что доехало в DV-позиции (первые 3 tubes.gdo):');
const tubes=pos.filter(x=>x.category_code==='tubes');
console.log('  tubes.gdo всего:',tubes.length);
for(const x of tubes.slice(0,3)){
  console.log('  ',JSON.stringify({name:String(x.name).slice(0,45),vol:x.volume,unit:x.unit,
    conv:x.conversion_params,objects:x.objects&&x.objects[0],mh:x.mh,normErr:x.norm&&x.norm.error}).slice(0,420));
}
console.log('\n=== B. есть ли tubes/length_m хоть у кого:');
console.log('  с conversion_params.tubes:',pos.filter(x=>x.conversion_params&&Number(x.conversion_params.tubes)>0).length);
console.log('  с length_m:',pos.filter(x=>x.conversion_params&&Number(x.conversion_params.length_m)>0).length);
console.log('  с dn_mm:',pos.filter(x=>x.conversion_params&&Number(x.conversion_params.dn_mm)>0).length);
console.log('  с objects[].qty>1:',pos.filter(x=>Array.isArray(x.objects)&&x.objects.some(o=>Number(o.qty)>1)).length);
console.log('\n=== C. что даёт ПАРСЕР для тех же строк:');
const q=await p.query("SELECT id,original_name AS name,COALESCE(file_url,download_url,filename) AS path FROM documents WHERE tender_id=2138 AND original_name ~* '\\.xlsx?$' ORDER BY id LIMIT 2");
let parsed=null;
for(const d of q.rows){const rel=String(d.path||'').replace(/^\/+/,'');let buf=null;
 for(const c of [d.path,APP+'/public/'+rel,APP+'/'+rel]){try{if(c&&fs.existsSync(c)){buf=fs.readFileSync(c);break}}catch(_){}}
 if(!buf)continue;const wb=XLSX.read(buf,{type:'buffer',cellDates:false,cellText:true});
 const pp=es.parseWorkbook(XLSX,wb);
 if(pp&&pp.stats.positions>(parsed?parsed.stats.positions:0))parsed=pp;}
console.log('  позиций:',parsed.positions.length);
console.log('  с tubes:',parsed.positions.filter(x=>Number(x.tubes)>0).length);
console.log('  с length_m:',parsed.positions.filter(x=>Number(x.length_m)>0).length);
console.log('  с dn_mm:',parsed.positions.filter(x=>Number(x.dn_mm)>0).length);
console.log('  с clean_count:',parsed.positions.filter(x=>Number(x.clean_count)>0).length);
console.log('  пример парсера:',JSON.stringify({name:String(parsed.positions[0].name).slice(0,40),
  volume:parsed.positions[0].volume,unit:parsed.positions[0].unit,tubes:parsed.positions[0].tubes,
  length_m:parsed.positions[0].length_m,dn_mm:parsed.positions[0].dn_mm,clean_count:parsed.positions[0].clean_count}));
console.log('\n=== D. avo.outer: почему просит площадь при volume=1000 м2?');
const avo=pos.filter(x=>x.category_code==='avo');
console.log('  avo всего:',avo.length,'| пример:',JSON.stringify({vol:avo[0]&&avo[0].volume,unit:avo[0]&&avo[0].unit,conv:avo[0]&&avo[0].conversion_params}));
try{
  const t=await workNorms.tryNormPreviewForEstimate(p,{work:{work_title:'чистка АВО'},
    norm_inputs:{category_code:'avo',method_code:'outer',inputs:{volume:1000,unit:'м2',surface_m2:1000,area_m2:1000}}});
  console.log('  с surface_m2/area_m2 →',JSON.stringify({ok:t.preview&&t.preview.ok,err:t.preview&&t.preview.error,
    days:t.preview&&t.preview.results&&t.preview.results.work_days}).slice(0,300));
}catch(e){console.log('  FAIL',e.message)}
await p.end();})().catch(async e=>{console.log('FAIL',e.message,(e.stack||'').split('\n')[1]);try{await p.end()}catch(_){}});
EOS
DB_PASSWORD=123456789 node /tmp/inputs.js 2>&1 | head -40
