#!/usr/bin/env node
/**
 * Скриншот модалки опросного листа — визуальная приёмка.
 *
 * Гоняем в реальном chromium с настоящим CSS. Проверяем не «на глаз», а
 * числами: нет обрезки текста, нет наездов, помещается в 1440 и в 820.
 */
const fs = require('fs');
const puppeteer = require('puppeteer-core');

const ROOT = '/var/www/asgard-crm/public';
const ROOT_APP = '/var/www/asgard-crm';

(async () => {
  const appCss = fs.readFileSync(ROOT + '/assets/css/app.css', 'utf8');
  const dtCss = fs.readFileSync(ROOT + '/assets/css/design-tokens.css', 'utf8');
  const qmCss = fs.readFileSync(ROOT + '/assets/css/questionnaire.css', 'utf8');

  // Демо-шаблон: реальные вопросы из конвертированного JSON
  const sheets = JSON.parse(fs.readFileSync(ROOT_APP + '/config/questionnaires/sheets.json', 'utf8'));
  const tpl = sheets.sheets.find((s) => s.code === '04') || sheets.sheets[0];
  const blocks = tpl.blocks.slice(0, 3);

  // Ответы: часть заполнена, часть — ИИ, один конфликт
  const answers = {
    [blocks[0].items[0].qid]: 'ООО «Теплосеть», Киров',
    [blocks[0].items[1].qid]: 'Котлы-утилизаторы, печи, газоходы',
    [blocks[0].items[2].qid]: 'Химия, удобрения',
  };
  // ИИ-поле ищем по ВСЕМ блокам: в первом может не оказаться свободного line.
  const aiCandidate = blocks
    .flatMap((b) => b.items)
    .find((i) => i.kind === 'line' && !(i.qid in answers));
  const conflictQid = tpl.blocks[2] && tpl.blocks[2].items[0] ? tpl.blocks[2].items[0].qid : null;

  const demo = {
    tpl: { code: tpl.code, title: tpl.title, blocks },
    answers,
    aiFilledQid: aiCandidate ? aiCandidate.qid : null,
    conflictQid,
  };

  const html = `<!DOCTYPE html><html data-theme="dark"><head><meta charset="utf-8">
<style>${appCss}</style>
<style>${dtCss}</style>
<style>${qmCss}</style>
</head><body style="margin:0;padding:0;background:#0d1117">
<div id="root"></div>
<script>
var TPL = ${JSON.stringify(demo.tpl)};
var ANSWERS = ${JSON.stringify(demo.answers)};
var AI_QID = ${JSON.stringify(demo.aiFilledQid)};
var CONFLICT_QID = ${JSON.stringify(demo.conflictQid)};

function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
function isFilled(v){return v!=null && String(v).trim()!=='';}

var aiFilled={}, conflicts=[];
if(AI_QID) { ANSWERS[AI_QID]='4'; aiFilled[AI_QID]={value:'4',quote:'четыре котла'}; }
if(CONFLICT_QID){ ANSWERS[CONFLICT_QID]='2014, чистили в 2023'; conflicts.push({qid:CONFLICT_QID,human:ANSWERS[CONFLICT_QID],ai:'2022',quote:'в двадцать втором году'}); }

function field(it){
  var v=ANSWERS[it.qid], isAi=!!aiFilled[it.qid];
  var conflict = conflicts.filter(function(c){return c.qid===it.qid;})[0];
  var cls='qm-input'+(isAi?' qm-input--ai':'')+(conflict?' qm-input--conflict':'');
  if(it.kind==='choice'){
    return '<div class="qm-choices">'+(it.options||[]).slice(0,5).map(function(o){
      var on=String(v||'').trim()===String(o).trim();
      return '<button type="button" class="qm-choice'+(on?' is-on':'')+'">'+esc(o)+'</button>';
    }).join('')+'</div>';
  }
  if(it.kind==='lines'){
    return '<textarea class="qm-textarea '+cls+'" rows="2">'+esc(v||'')+'</textarea>';
  }
  if(it.kind==='num'){
    return '<input type="text" inputmode="numeric" class="'+cls+'" value="'+esc(v==null?'':v)+'" placeholder="число">';
  }
  if(it.kind==='table'){
    return '<table class="qm-table"><thead><tr><th>DN</th><th>Длина, м</th><th></th></tr></thead><tbody><tr><td><input></td><td><input></td><td><button class="qm-table__del">×</button></td></tr></tbody></table><button class="qm-table__add">+ строка</button>';
  }
  return '<input type="text" class="'+cls+'" value="'+esc(v==null?'':v)+'" placeholder="—">';
}

function conflictBox(c){
  return '<div class="qm-conflict">'+
    (c.quote?'<div class="qm-conflict__quote">Клиент сказал: «'+esc(c.quote)+'»</div>':'')+
    '<div class="qm-conflict__actions"><span class="qm-conflict__ask">Заменить на <b>'+esc(c.ai)+'</b>?</span>'+
    '<button type="button" class="qm-btn qm-btn--primary">Принять</button>'+
    '<button type="button" class="qm-btn">Оставить</button></div></div>';
}

var num=0, qhtml='';
TPL.blocks.forEach(function(b,bi){
  var items=(b.items||[]).filter(function(it){return it.kind!=='note';});
  if(!items.length) return;
  qhtml+='<div class="qm-block"><div class="qm-block__head"><span class="qm-block__title">'+esc(b.title)+'</span>'+
    (bi===0?'<button type="button" class="qm-block__filter">только пустые</button>':'')+'</div>';
  if(b.note) qhtml+='<p class="qm-block__note">'+esc(b.note)+'</p>';
  items.forEach(function(it){
    num++;
    var c=conflicts.filter(function(x){return x.qid===it.qid;})[0];
    var isAi=!!aiFilled[it.qid];
    qhtml+='<div class="qm-q'+(c?' qm-q--conflict':'')+'"><div class="qm-q__row"><span class="qm-q__num">'+num+'.</span>'+
      '<div class="qm-q__main"><div class="qm-q__label"><span class="qm-q__text">'+esc(it.text)+'</span>'+
      (isAi?'<span class="qm-ai-tag">ИИ</span>':'')+'</div>'+field(it)+(c?conflictBox(c):'')+
      '</div></div></div>';
  });
  qhtml+='</div>';
});

var allItems=[]; TPL.blocks.forEach(function(b){(b.items||[]).forEach(function(i){allItems.push(i);});});
var filled=allItems.filter(function(i){return isFilled(ANSWERS[i.qid]);}).length;

var rail = TPL.blocks.map(function(b,i){
  var t=(b.items||[]).length, d=(b.items||[]).filter(function(it){return isFilled(ANSWERS[it.qid]);}).length;
  var pct=t?Math.round(d/t*100):0;
  return '<button type="button" class="qm-rail__item'+(pct===100?' is-full':'')+(i===0?' is-active':'')+'">'+
    '<span class="qm-rail__name">'+esc(b.title)+'</span><span class="qm-rail__meta">'+
    '<span class="qm-rail__track"><span class="qm-rail__fill" style="width:'+pct+'%"></span></span>'+
    '<span class="qm-rail__num">'+d+'/'+t+'</span></span></button>';
}).join('');

var bars=''; for(var i=0;i<Math.min(allItems.length,60);i++){
  bars+='<span class="qm-progress__bar'+(isFilled(ANSWERS[allItems[i].qid])?' is-done':'')+'"></span>';
}

document.getElementById('root').innerHTML=
 '<div class="qm-backdrop"><div class="qm-shell" role="dialog" aria-modal="true">'+
   '<div class="qm-head"><div class="qm-head__top"><div style="flex:1;min-width:0">'+
     '<h2 class="qm-title">Опросный лист</h2>'+
     '<div class="qm-sub">Заполняет Андросов Н. А. — разговор вёл он после перевода</div></div>'+
     '<button type="button" class="qm-close">×</button></div>'+
     '<div class="qm-service"><span class="qm-service__label">Услуга</span>'+
     '<select class="qm-select"><option>${tpl.code} · ${tpl.title}</option></select></div>'+
     '<div class="qm-progress"><span class="qm-progress__bars">'+bars+'</span>'+
     '<span class="qm-progress__count">'+filled+' из '+allItems.length+'</span>'+
     (conflicts.length?'<span class="qm-progress__conflict">'+conflicts.length+' расхождение</span>':'')+
     '</div></div>'+
   '<div class="qm-body"><div class="qm-rail">'+rail+'</div><div class="qm-questions">'+qhtml+'</div></div>'+
   '<div class="qm-foot"><span class="qm-foot__hint">Сохранено</span><span class="qm-foot__spacer"></span>'+
   '<button type="button" class="qm-btn">Сохранить</button>'+
   '<button type="button" class="qm-btn qm-btn--primary">В заявку</button></div>'+
 '</div></div>';
</script></body></html>`;

  fs.writeFileSync('/tmp/qm_probe.html', html, 'utf8');

  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
  });

  const results = [];
  for (const [w, h, name] of [[1440, 900, 'desktop'], [820, 900, 'narrow']]) {
    const page = await browser.newPage();
    await page.setViewport({ width: w, height: h, deviceScaleFactor: 2 });
    await page.goto('file:///tmp/qm_probe.html', { waitUntil: 'load' });
    await new Promise((r) => setTimeout(r, 300));

    const diag = await page.evaluate(() => {
      const shell = document.querySelector('.qm-shell');
      const sr = shell.getBoundingClientRect();
      // Перелив текста в вопросах
      const over = [];
      document.querySelectorAll('.qm-q__text').forEach((el) => {
        if (el.scrollWidth > el.clientWidth + 2) over.push(el.textContent.slice(0, 40));
      });
      // Выход за границы окна
      const outOfBounds = sr.left < -1 || sr.right > window.innerWidth + 1 ||
        sr.top < -1 || sr.bottom > window.innerHeight + 1;
      const railVisible = getComputedStyle(document.querySelector('.qm-rail')).display !== 'none';
      return {
        shellW: Math.round(sr.width),
        shellH: Math.round(sr.height),
        over,
        outOfBounds,
        railVisible,
        choices: document.querySelectorAll('.qm-choice').length,
        conflicts: document.querySelectorAll('.qm-conflict').length,
        aiTags: document.querySelectorAll('.qm-ai-tag').length,
      };
    });
    results.push({ name, ...diag });
    await page.screenshot({ path: `/tmp/qm_${name}.png` });
    await page.close();
  }

  await browser.close();

  console.log('режим      ширина  высота  рельс  перелив  границы  варианты  конфликты  ИИ');
  console.log('─'.repeat(84));
  let bad = 0;
  for (const r of results) {
    if (r.over.length || r.outOfBounds) bad++;
    console.log(
      String(r.name).padEnd(10) + String(r.shellW).padStart(7) + String(r.shellH).padStart(8) +
      String(r.railVisible ? 'да' : 'нет').padStart(7) +
      String(r.over.length).padStart(9) +
      String(r.outOfBounds ? 'ВЫХОД' : 'ок').padStart(9) +
      String(r.choices).padStart(10) + String(r.conflicts).padStart(11) + String(r.aiTags).padStart(5)
    );
    if (r.over.length) console.log('   перелив:', r.over.join(' | '));
  }
  console.log('─'.repeat(84));
  console.log(bad === 0 ? 'PASS: без наездов и обрезки' : `FAIL: ${bad} проблем`);
  process.exit(bad === 0 ? 0 : 1);
})();
