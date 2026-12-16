'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const PACK = path.join(ROOT, 'docs', 'offers-pack-2026');
const CONTENT = path.join(__dirname, 'content');

const AI_PHRASES = [
  'важно отметить', 'следует отметить', 'стоит отметить', 'необходимо отметить',
  'таким образом', 'в заключение', 'в целом', 'вместе с тем', 'тем не менее',
  'подводя итог', 'резюмируя', 'в рамках', 'в целях', 'в части',
  'осуществлять', 'осуществляется', 'вышеуказанный', 'вышеупомянутый',
  'нижеследующий', 'ключевой', 'оптимальный', 'комплексный подход',
  'на сегодняшний день', 'на данный момент', 'в современном мире',
  'позволит', 'обеспечит', 'способствует',
];

const fails = [];
const warns = [];
const passes = [];

function walk(dir, ext) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(p, ext));
    else if (!ext || ent.name.endsWith(ext)) out.push(p);
  }
  return out;
}

{
  const files = walk(CONTENT, '.js');
  let hits = 0;
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    for (const phrase of AI_PHRASES) {
      const esc = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(^|[^А-Яа-яA-Za-z])${esc}([^А-Яа-яA-Za-z]|$)`, 'i');
      if (re.test(text)) {
        hits += 1;
        fails.push(`AI-stamp «${phrase}» in ${path.relative(ROOT, f)}`);
      }
    }
  }
  if (hits === 0) passes.push('AI-stamps in content sources: 0');
}

{
  const files = walk(CONTENT, '.js');
  for (const f of files) {
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!/штраф/i.test(line)) return;
      const ok =
        /не применя/i.test(line) ||
        /запрещ/i.test(line) ||
        /не назнача/i.test(line) ||
        /не взыск/i.test(line) ||
        /без денежных/i.test(line) ||
        /без незаконных/i.test(line) ||
        /не является денежным/i.test(line) ||
        /к Агентству/i.test(line) ||
        /штрафные санкции к Агентству/i.test(line) ||
        /«штраф/i.test(line) ||
        /"штраф/i.test(line) ||
        /юрист/i.test(line);
      if (!ok) fails.push(`штраф без оговорки: ${path.relative(ROOT, f)}:${i + 1}`);
    });
  }
  if (!fails.some((x) => x.startsWith('штраф'))) passes.push('«штраф» только в запретах/оговорках');
}

{
  // Risk language must NOT appear in worker-facing core texts that workers sign
  const core = fs.readFileSync(path.join(CONTENT, 'core.js'), 'utf8');
  if (/переквалифика/i.test(core)) {
    fails.push('В content/core.js есть «переквалифика*» — нельзя в текстах для рабочего');
  } else passes.push('Нет «переквалификации» в core.js (рабочие тексты)');
}

{
  const manifest = JSON.parse(fs.readFileSync(path.join(PACK, 'MANIFEST.json'), 'utf8'));
  if (manifest.model !== 'single_ASG_code_full_text') {
    fails.push('MANIFEST.model must be single_ASG_code_full_text');
  } else passes.push('Model: single ASG code / full text');

  if (manifest.worker_sign_count !== 12) {
    fails.push(`Worker sign docs must be 12, got ${manifest.worker_sign_count}`);
  } else passes.push('Worker sign docs: 12 (full ASG set)');

  // No W-codes in worker folder
  const workerDir = path.join(PACK, '01_RABOCHIJ_podpisyvaet');
  if (!fs.existsSync(workerDir)) fails.push('Missing 01_RABOCHIJ_podpisyvaet');
  else {
    const names = fs.readdirSync(workerDir);
    if (names.some((n) => /ASG-W\d/i.test(n) || /^[0-9]_OFERTA|^[0-9]_SOGLAS/i.test(n))) {
      fails.push('Legacy W-/lean filenames still present in worker folder');
    }
    for (const code of ['ASG-PEP-001', 'ASG-OFR-001', 'ASG-PDN-001', 'ASG-BIO-001', 'ASG-IMG-001', 'ASG-RULE-001', 'ASG-NDA-001']) {
      if (!names.some((n) => n.includes(code))) fails.push(`Worker folder missing ${code}`);
    }
    if (!fails.some((x) => x.includes('Worker folder'))) passes.push('Worker folder has separate PDN/BIO/IMG');
  }

  if (!fs.existsSync(path.join(PACK, '00_KARTA_KTO_CHTO.md'))) fails.push('Missing KARTA');
  if (!fs.existsSync(path.join(PACK, 'INDEX.md'))) fails.push('Missing INDEX.md');
  else passes.push('INDEX.md present');

  for (const dir of [
    '01_RABOCHIJ_podpisyvaet',
    '02_DIREKTOR_utverzhdaet',
    '03_RP_na_obekte',
    '04_AGENTSTVO_dogovor',
    '05_YURISTU_voprosy_i_reglamenty',
  ]) {
    if (!fs.existsSync(path.join(PACK, dir))) fails.push(`Missing folder ${dir}`);
  }

  let missing = 0;
  let small = 0;
  for (const f of manifest.files) {
    const full = path.join(PACK, f.rel);
    if (!fs.existsSync(full)) {
      missing += 1;
      fails.push(`Missing file ${f.rel}`);
    }
    if (f.bytes < 10000) {
      small += 1;
      fails.push(`Suspiciously small ${f.rel}`);
    }
  }
  if (missing === 0 && small === 0) passes.push('All manifest files exist and non-trivial size');

  // No duplicate codes in output
  const codes = manifest.files.map((f) => f.code);
  const dup = codes.filter((c, i) => codes.indexOf(c) !== i);
  if (dup.length) fails.push(`Duplicate codes in pack: ${[...new Set(dup)].join(',')}`);
  else passes.push('No duplicate ASG codes in pack');
}

{
  const kedo = fs.readFileSync(path.join(CONTENT, 'lna.js'), 'utf8');
  const core = fs.readFileSync(path.join(CONTENT, 'core.js'), 'utf8');
  if (!/22\.3/.test(kedo + core)) fails.push('Missing ТК 22.3 reference');
  else passes.push('ТК 22.3 referenced');
  if (!/не подписываются простой электронной подписью|ПЭП запрещена|НЕ подписывается SMS|не подписываются: трудовой/i.test(kedo + core)) {
    fails.push('Missing explicit SMS/PEP ban for TD/matotvetstvennost');
  } else passes.push('Explicit PEP ban for TD/full liability');
  if (!/альтернативн/i.test(core)) fails.push('Missing alternative pass');
  else passes.push('Alternative pass mentioned');
  if (!/сначала выдаёт альтернативн|только после выдачи альтернативы отключает/i.test(core)) {
    fails.push('BIO must issue alternative pass before disabling biometrics');
  } else passes.push('BIO: alternative before disconnect');
  if (!/Один код — один документ — один хеш/i.test(core)) {
    fails.push('PEP must declare one code = one document = one hash');
  } else passes.push('PEP: one code / one document / one hash');
  // Worker-facing texts must NOT contain internal instructions
  const workerBan = [
    /Вопрос юристу/i,
    /не объединять/i,
    /Документ подписывается только после/i,
    /допуска проверить аккредитац/i,
  ];
  for (const re of workerBan) {
    if (re.test(core)) fails.push(`Internal instruction in worker core.js: ${re}`);
  }
  if (!fails.some((x) => x.includes('Internal instruction'))) {
    passes.push('No internal instructions in worker core.js');
  }
  const cover = fs.readFileSync(path.join(CONTENT, 'cover.js'), 'utf8');
  const acts = fs.readFileSync(path.join(CONTENT, 'acts.js'), 'utf8');
  if (!/отдельное SMS и отдельный хеш/i.test(cover + acts)) {
    fails.push('Separate SMS/hash must be in checklist / cover');
  } else passes.push('Separate SMS declared in CHK/cover');
  if (/СУММА_ПО_ПРИКАЗУ|%_СНИЖЕНИЯ_ПРЕМИИ/i.test(acts)) {
    fails.push('Acts must not contain amount/percent placeholders');
  } else passes.push('Acts without amount placeholders');
  if (/ASG-СНК/i.test(cover + acts + core)) {
    fails.push('Typo ASG-СНК found');
  } else passes.push('No ASG-СНК typo');
  {
    const man = JSON.parse(fs.readFileSync(path.join(PACK, 'MANIFEST.json'), 'utf8'));
    if (!man.files.some((f) => f.code === 'ASG-ASK-001')) fails.push('Missing ASG-ASK-001 lawyer questionnaire');
    else passes.push('ASG-ASK-001 present');
    if (!man.files.some((f) => f.code === 'ASG-REG-BIO')) fails.push('Missing ASG-REG-BIO');
    else passes.push('ASG-REG-BIO present');
    if (!man.files.some((f) => f.code === 'ASG-MX-PEP')) fails.push('Missing ASG-MX-PEP');
    else passes.push('ASG-MX-PEP present');
  }
}

{
  let riskMissing = 0;
  for (const rel of [
    '02_DIREKTOR_utverzhdaet/01_risk_memo_nalichnye.docx',
    '02_DIREKTOR_utverzhdaet/02_risk_memo_samozanyatye.docx',
  ]) {
    if (!fs.existsSync(path.join(PACK, rel))) {
      riskMissing += 1;
      fails.push(`Missing ${rel}`);
    }
  }
  if (riskMissing === 0) passes.push('Risk-memos in director folder');
}

{
  // Required new forms
  for (const rel of [
    '03_RP_na_obekte/09_zhurnal_instruktazha.docx',
    '03_RP_na_obekte/10_akt_vydachi_SIZ.docx',
    '03_RP_na_obekte/12_akt_incident_PDN.docx',
    '04_AGENTSTVO_dogovor/04_trebovanie_zamena.docx',
    '04_AGENTSTVO_dogovor/05_poruchenie_PDN.docx',
  ]) {
    if (!fs.existsSync(path.join(PACK, rel))) fails.push(`Missing ${rel}`);
  }
  if (!fails.some((x) => x.startsWith('Missing 03_') || x.startsWith('Missing 04_'))) {
    passes.push('OT / PDN-incident / agency request / PDN order present');
  }
}

const report = {
  status: fails.length ? 'FAIL' : 'REVIEW_READY',
  passes,
  warns,
  fails,
  checked_at: new Date().toISOString(),
};
fs.writeFileSync(path.join(PACK, 'VERIFY-REPORT.json'), JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
process.exit(fails.length ? 1 : 0);
