'use strict';

/**
 * Один комплект кодов ASG-*.
 * 01_RABOCHIJ — полные тексты, которые подписывает рабочий (отдельное SMS на каждый).
 * Остальные папки — директор / РП / агентство / юрист. Дублей подписантских текстов нет.
 */
const fs = require('fs');
const path = require('path');
const { buildDoc } = require('./lib/blank');
const C = require('./lib/company');

const allSources = [
  require('./content/core'),
  require('./content/lna'),
  require('./content/acts'),
  require('./content/outstaff'),
  require('./content/cover'),
];

/** Порядок и состав подписей рабочего (полный текст, один код = один файл) */
const WORKER_SIGN = [
  { code: 'ASG-PEP-001', file: '01_ASG-PEP-001_soglashenie_PEP.docx', when: 'всем при регистрации' },
  { code: 'ASG-OFR-001', file: '02_ASG-OFR-001_oferta_dopuska.docx', when: 'всем при регистрации' },
  { code: 'ASG-PDN-001', file: '03_ASG-PDN-001_soglasie_PDN.docx', when: 'всем при регистрации (отдельное SMS)' },
  { code: 'ASG-BIO-001', file: '04_ASG-BIO-001_soglasie_biometriya.docx', when: 'отдельное SMS; или отказ + альтернативный пропуск' },
  { code: 'ASG-IMG-001', file: '05_ASG-IMG-001_soglasie_izobrazhenie.docx', when: 'всем при регистрации (отдельное SMS)' },
  { code: 'ASG-RULE-001', file: '06_ASG-RULE-001_pravila_obekta.docx', when: 'всем при регистрации' },
  { code: 'ASG-NDA-001', file: '07_ASG-NDA-001_konfidencialnost.docx', when: 'всем при регистрации' },
  { code: 'ASG-EDO-001', file: '08_ASG-EDO-001_soglasie_KEDO_shtat.docx', when: 'только штат (после утверждения КЭДО)' },
  { code: 'ASG-OUT-001', file: '09_ASG-OUT-001_uvedomlenie_agentstvo.docx', when: 'только работник агентства' },
  { code: 'ASG-MEM-GPH', file: '10_ASG-MEM-GPH_otvetstvennost_SZ_GPH.docx', when: 'только СЗ/ГПХ' },
  { code: 'ASG-MEM-STAFF', file: '11_ASG-MEM-STAFF_pamyatka_shtat.docx', when: 'только штат (ознакомление)' },
  { code: 'ASG-OFR-002', file: '12_ASG-OFR-002_list_po_obiektu.docx', when: 'при назначении на объект' },
];

const WORKER_CODES = new Set(WORKER_SIGN.map((x) => x.code));

function ensureDir(fp) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
}
function rmrf(dir) {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
}

function roleDir(code, rel) {
  if (WORKER_CODES.has(code)) return null; // handled separately
  if (
    code.startsWith('ASG-PR-') ||
    code.startsWith('ASG-LNA-') ||
    code === 'ASG-MAT-FULL' ||
    code === 'ASG-RISK-CASH' ||
    code === 'ASG-RISK-SZ' ||
    code === 'ASG-DIR-001'
  ) return '02_DIREKTOR_utverzhdaet';
  if (
    /03_acts\//.test(rel) ||
    code.startsWith('ASG-ACT-') ||
    code.startsWith('ASG-OT-') ||
    code === 'ASG-PDN-INC' ||
    code === 'ASG-OUT-MEMO' ||
    code === 'ASG-CHK-001' ||
    code === 'ASG-REG-001'
  ) return '03_RP_na_obekte';
  if (
    code === 'ASG-OUT-DSA' ||
    code === 'ASG-OUT-CHK' ||
    code === 'ASG-OUT-REQ' ||
    code === 'ASG-PDN-POR'
  ) return '04_AGENTSTVO_dogovor';
  return '05_YURISTU_voprosy_i_reglamenty';
}

async function writeOne(doc, relOut, audience, written) {
  const out = path.join(C.OUT_ROOT, relOut);
  ensureDir(out);
  const buf = await buildDoc({
    code: doc.code,
    title: doc.title,
    numbering: doc.numbering,
    children: doc.children,
  });
  fs.writeFileSync(out, buf);
  written.push({
    rel: relOut.replace(/\\/g, '/'),
    code: doc.code,
    title: doc.title,
    bytes: buf.length,
    audience,
  });
  console.log('OK', relOut);
}

async function main() {
  if (!fs.existsSync(C.LOGO_PATH)) throw new Error(`Logo not found: ${C.LOGO_PATH}`);
  rmrf(C.OUT_ROOT);
  fs.mkdirSync(C.OUT_ROOT, { recursive: true });

  const byCode = new Map();
  for (const src of allSources) {
    for (const doc of src.docs()) {
      if (byCode.has(doc.code)) {
        throw new Error(`Duplicate code ${doc.code}`);
      }
      byCode.set(doc.code, doc);
    }
  }

  const written = [];

  // 1) Worker signing set — full texts only
  for (const item of WORKER_SIGN) {
    const doc = byCode.get(item.code);
    if (!doc) throw new Error(`Missing signing doc ${item.code}`);
    await writeOne(
      doc,
      path.join('01_RABOCHIJ_podpisyvaet', item.file),
      'worker_sign',
      written,
    );
  }

  // 2) Everything else once, by role — skip worker codes (no duplicates)
  for (const [code, doc] of byCode) {
    if (WORKER_CODES.has(code)) continue;
    const dir = roleDir(code, doc.rel);
    await writeOne(doc, path.join(dir, path.basename(doc.rel)), dir, written);
  }

  const byAud = {};
  for (const f of written) byAud[f.audience] = (byAud[f.audience] || 0) + 1;

  const workerTable = WORKER_SIGN.map(
    (x, i) => `| ${i + 1} | ${x.code} | ${x.file} | ${x.when} |`,
  ).join('\n');

  const fileRows = written
    .map((f) => `| ${f.code} | \`${f.rel}\` | ${f.audience} | ${f.title} |`)
    .join('\n');

  const stamp = new Date().toISOString();

  const karta = `# КТО ЧТО ПОДПИСЫВАЕТ — ООО «Асгард-Сервис»

Версия: ${C.VERSION}  
Путь: \`docs/offers-pack-2026/\`  
См. также: \`INDEX.md\` (полное оглавление).

## Главное

- Один код ASG-* = один полный текст. Сокращённых W-дублей нет.
- ПДн / биометрия / фото — три отдельных файла и три отдельных SMS (три хеша).
- В текстах для рабочего нет внутренних инструкций («юристу», «не объединять», «до допуска проверить»).
- Акты фиксируют факт без сумм и процентов; суммы — отдельным решением.
- Risk-memo — только директору, не рабочему.

## 01_RABOCHIJ_podpisyvaet

Базово при регистрации (всем): пункты 1–7. Плюс по статусу 8–11. На объект — 12.

| № | Код | Файл | Когда |
|---|-----|------|-------|
${workerTable}

Итого SMS при типичной регистрации штатного: 7 + EDO + памятка.  
СЗ/ГПХ: 7 + MEM-GPH. Агентство: 7 + OUT-001.  
На объект всегда + OFR-002.

## 02_DIREKTOR_utverzhdaet

ЛНА, приказы, risk-memo наличные/СЗ, памятка директору.

## 03_RP_na_obekte

Акты инцидентов, инструктаж, СИЗ, НС, инцидент ПДн, чеклист допуска, памятка по аутстаффу.

## 04_AGENTSTVO_dogovor

DSA с санкциями, чеклист ЧАЗ, требование замены, поручение на ПДн.

## 05_YURISTU_voprosy_i_reglamenty

Сопроводительная, матрица, вопросник, регламент биометрии/разногласий. Не дублирует подписи рабочего.

## Блокер запуска

1. Утвердить ЛНА + ASG-PR-001/002/003  
2. Ответ юриста (ASG-ASK-001 / ASG-COVER-001)  
3. ASG-RISK-CASH и ASG-RISK-SZ подписаны  
4. CRM: id SMS + версия + хеш на каждый документ  
5. По агентствам — ЧАЗ + DSA + поручение ПДн  
6. ASG-REG-BIO: альтернативный пропуск до отключения биометрии  

Сборка: ${stamp}
`;

  const index = `# INDEX — пакет оферт и ЛНА ООО «Асгард-Сервис»

Версия: ${C.VERSION}  
Карта ролей: \`00_KARTA_KTO_CHTO.md\`  
Вопросник: \`05_YURISTU_voprosy_i_reglamenty/\` → ASG-ASK-001 / ASG-COVER-001

## Матрица статус × документ × подпись

| Статус | Документы | Подпись |
|--------|-----------|---------|
| Всем при регистрации | PEP, OFR-001, PDN, BIO (или отказ+альтернатива), IMG, RULE, NDA | ПЭП: отдельное SMS на каждый |
| Штат + | EDO-001; MEM-STAFF (после Положения о премировании); ТД и MAT-FULL | EDO/MEM — ПЭП/ознакомление; ТД/MAT — УЭП/бумага |
| СЗ/ГПХ + | MEM-GPH; неустойка только в договоре | ПЭП |
| Агентство + | OUT-001; дисциплинарка у агентства | ПЭП |
| На объект | OFR-002 (для СЗ: период услуг / режим доступа) | ПЭП |
| Наличные без договора | оферта не допускает → ACT-007 + RISK-CASH | вне оферты |

## Полный список файлов сборки

| Код | Путь | Аудитория | Название |
|-----|------|-----------|----------|
${fileRows}

Сборка: ${stamp}
`;

  const readme = `# Читать первым

1. \`00_KARTA_KTO_CHTO.md\` — кто что подписывает  
2. \`INDEX.md\` — оглавление и матрица статус × документ × подпись  
3. \`05_YURISTU_...\` → ASG-COVER-001 и ASG-ASK-001  

Версия: ${C.VERSION}  
${karta.split('## Блокер запуска')[1] ? '## Блокер запуска' + karta.split('## Блокер запуска')[1] : ''}
`;

  fs.writeFileSync(path.join(C.OUT_ROOT, '00_KARTA_KTO_CHTO.md'), karta, 'utf8');
  fs.writeFileSync(path.join(C.OUT_ROOT, 'INDEX.md'), index, 'utf8');
  fs.writeFileSync(path.join(C.OUT_ROOT, 'README_CHITAT_PERVYM.md'), readme, 'utf8');

  const notes = {
    '01_RABOCHIJ_podpisyvaet': 'Полные тексты ASG-*. Каждое согласие — отдельное SMS. Не W-сокращения.',
    '02_DIREKTOR_utverzhdaet': 'Утверждает директор после юриста. Risk-memo сюда, не рабочему.',
    '03_RP_na_obekte': 'Бланки РП при инцидентах и допуске.',
    '04_AGENTSTVO_dogovor': 'Юрлица. Санкции к агентству + поручение ПДн.',
    '05_YURISTU_voprosy_i_reglamenty': 'Вопросы юристу и регламенты. Без дублей подписей.',
  };
  for (const [dir, text] of Object.entries(notes)) {
    const pth = path.join(C.OUT_ROOT, dir, '_DLA_CHEGO_ETA_PAPKA.txt');
    ensureDir(pth);
    fs.writeFileSync(pth, `${text}\n`, 'utf8');
  }

  const manifest = {
    version: C.VERSION,
    generated_at: new Date().toISOString(),
    company: C.SHORT_NAME,
    inn: C.INN,
    model: 'single_ASG_code_full_text',
    worker_sign_count: WORKER_SIGN.length,
    worker_codes: WORKER_SIGN.map((x) => x.code),
    by_folder: byAud,
    count: written.length,
    root: C.OUT_ROOT,
    files: written,
  };
  fs.writeFileSync(path.join(C.OUT_ROOT, 'MANIFEST.json'), JSON.stringify(manifest, null, 2), 'utf8');

  const auditSrc = path.join(__dirname, 'AUDIT_ZASHCHITA_ASGARD.md');
  if (fs.existsSync(auditSrc)) {
    fs.copyFileSync(auditSrc, path.join(C.OUT_ROOT, 'AUDIT_ZASHCHITA_ASGARD.md'));
  }
  const auditNote = `# AUDIT snapshot

Версия: ${C.VERSION}  
Сборка: ${stamp}  
Документов: ${written.length} (worker sign: ${WORKER_SIGN.length})  
Полный аудит: \`AUDIT_ZASHCHITA_ASGARD.md\`  
Гейт: \`node tools/offers-pack/verify-pack.js\`
`;
  fs.writeFileSync(path.join(C.OUT_ROOT, 'AUDIT_SNAPSHOT.md'), auditNote, 'utf8');

  console.log('\nBy folder:', byAud);
  console.log('Worker codes:', WORKER_SIGN.length);
  console.log('Total unique docs:', written.length);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
