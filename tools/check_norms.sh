#!/usr/bin/env bash
set -uo pipefail
cd /var/www/asgard-crm
cat > /tmp/normcheck.js <<'EOS'
const APP='/var/www/asgard-crm';process.chdir(APP);
const {Pool}=require(APP+'/node_modules/pg');
const workNorms=require(APP+'/src/services/work-norms');
const p=new Pool({host:'localhost',user:'asgard',password:'123456789',database:'asgard_crm',max:2});
(async()=>{
const cat=await workNorms.loadCatalog(p);
console.log('категорий:',(cat.categories||[]).length,'| норм:',(cat.rates||[]).length);
console.log('\n=== нормы по нашим 4 категориям ===');
for(const code of ['tubes','avo','pipelines','plates']){
  const c=(cat.categories||[]).find(x=>x.code===code);
  console.log('\n--',code,'|',c?c.title:'НЕТ В СПРАВОЧНИКЕ');
  if(c&&Array.isArray(c.methods_json)){
    for(const m of c.methods_json){
      const rs=(cat.rates||[]).filter(r=>r.category_code===code&&r.method_code===m.code);
      console.log('   метод',m.code,'(',m.label||'—',') норм:',rs.length);
      for(const r of rs.slice(0,4)){
        console.log('     ',r.code,'| unit',r.unit,'| kind',r.calc_kind,'| inputs:',JSON.stringify(r.inputs_json||r.inputs||null).slice(0,220));
      }
    }
  }
}
console.log('\n=== что требует tubes.gdo (пробный расчёт без tubes) ===');
for(const [label,inputs] of [
  ['без tubes', {volume:100,unit:'п.м'}],
  ['с tubes', {volume:100,unit:'п.м',tubes:899}],
  ['с tubes+length', {volume:100,unit:'п.м',tubes:899,length_m:6.09}],
]){
  try{
    const r=await workNorms.tryNormPreviewForEstimate(p,{work:{work_title:'чистка'},
      norm_inputs:{category_code:'tubes',method_code:'gdo',inputs}});
    console.log(' ',label,'→',JSON.stringify({ok:r.preview&&r.preview.ok,
      err:r.preview&&r.preview.error,days:r.preview&&r.preview.results&&r.preview.results.work_days,
      mh:r.preview&&r.preview.results&&r.preview.results.man_hours}).slice(0,220));
  }catch(e){console.log(' ',label,'→ FAIL',e.message);}
}
console.log('\n=== avo.outer ===');
try{
  const r=await workNorms.tryNormPreviewForEstimate(p,{work:{work_title:'чистка АВО'},
    norm_inputs:{category_code:'avo',method_code:'outer',inputs:{volume:1000,unit:'м2'}}});
  console.log(' ',JSON.stringify({ok:r.preview&&r.preview.ok,err:r.preview&&r.preview.error,
    days:r.preview&&r.preview.results&&r.preview.results.work_days}).slice(0,260));
}catch(e){console.log('  FAIL',e.message);}
await p.end();})().catch(async e=>{console.log('FAIL',e.message,(e.stack||'').split('\n')[1]);try{await p.end()}catch(_){}});
EOS
DB_PASSWORD=123456789 node /tmp/normcheck.js 2>&1 | head -60
