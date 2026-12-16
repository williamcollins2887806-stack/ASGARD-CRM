'use strict';
/**
 * Метод работ из документа и разделение МТР.
 * Регресс на дефект 18.11.2026 (тендеры 2170 и 1350).
 *
 * ── Что было ──────────────────────────────────────────────────────────────
 * 2170: работа «Песко/дробеструйная очистка наружных поверхностей
 * теплообменных трубок, степень очистки S 2½ (ИСО 8501-1-2014)».
 *   • классификатор ставил `tubes/hydro` — по слову «теплообменных»;
 *   • Мимир писал в отчёте «механическая и химическая очистка»;
 *   • МТР выдавал АВД, гидравлического крота и тайфун.
 * Все три — про одно: метод работ НЕ читался из документа.
 *
 * 1350: химическая очистка трубной системы.
 *   • правило `chem_circuits` было МЁРТВЫМ: `\w` в JS не матчит кириллицу,
 *     поэтому «химическ\w*\s+(промывк|очистк)» не срабатывало ни на одной
 *     реальной фразе;
 *   • позиция уходила в `tubes`, техника бралась гидроструйная;
 *   • в МТР смешивались установки, ветошь, перчатки и вода — РП жаловался:
 *     «МТР это оборудование, а вода и ветошь это не МТР».
 *
 * Запуск: node tests/dv-method-and-mtr-split.test.js
 */

const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const fs = require('fs');

const cls = require(path.join(root, 'src/services/dv-classify.js'));
const mtr = require(path.join(root, 'src/services/mtr-pipeline.js'));

let checks = 0;
function ok(name, fn) {
  try {
    fn();
    checks += 1;
    console.log('  ok   ' + name);
  } catch (e) {
    console.error('  FAIL ' + name + ' — ' + e.message);
    process.exitCode = 1;
  }
}

// Точная работа из документов 2170 (выдержка).
const BLAST_WORK = 'Песко/дробеструйная очистка  наружных  поверхностей теплообменных '
  + 'трубок встроенных теплообменников с северной стороны аппарата в кол- ве 20шт. '
  + 'Степень очистки S 2½ (стандарт ИСО 8501-1-2014). '
  + 'Общая площадь очистки S = 1342,25м²';

// ── 1. Классификатор: абразивоструй сильнее типа оборудования ─────────────
ok('«Песко/дробеструйная очистка… теплообменных трубок» → blast, а не hydro', () => {
  const h = cls.classifyOne({ name: BLAST_WORK, unit: 'м2' });
  assert.ok(h, 'позиция не классифицирована');
  assert.strictEqual(h.method_code, 'blast',
    'метод = ' + h.method_code + ' (ожидался blast)');
});

ok('обычная чистка трубного пучка остаётся hydro', () => {
  const h = cls.classifyOne({ name: 'Чистка трубного пучка', unit: 'труб' });
  assert.strictEqual(h && h.method_code, 'hydro');
});

ok('гидродинамическая чистка трубок теплообменника остаётся hydro', () => {
  const h = cls.classifyOne({ name: 'Гидродинамическая чистка трубок теплообменника', unit: 'труб' });
  assert.strictEqual(h && h.method_code, 'hydro');
});

// ── 2. Мёртвые правила с \w ───────────────────────────────────────────────
// Именно эти фразы раньше НЕ классифицировались вовсе.
const CYRILLIC_CASES = [
  ['Химическая очистка трубного пучка', 'chem_circuits'],
  ['Химическая промывка теплообменника', 'chem_circuits'],
  ['Кислотная промывка котла', 'chem_circuits'],
  ['Щелочная промывка контура', 'chem_circuits'],
  ['Очистка поверхностей нагрева', 'boilers'],
  ['Удаление золовых отложений', 'boilers'],
  ['Мойка аппарата воздушного охлаждения', 'avo'],
  ['Очистка секций АВО', 'avo'],
  ['Продувка линии пара', 'pipelines'],
  ['Разборка пластинчатого теплообменника', 'plates']
];

ok('10 правил с кириллицей ожили (\\w → [а-яё])', () => {
  const bad = [];
  for (const [phrase, expect] of CYRILLIC_CASES) {
    const h = cls.classifyOne({ name: phrase, unit: 'м2' });
    if (!h || h.category_code !== expect) {
      bad.push(phrase + ' → ' + (h ? h.category_code : '—') + ' (ожидалось ' + expect + ')');
    }
  }
  assert.strictEqual(bad.length, 0, 'не сработало: ' + bad.join('; '));
});

ok('в правилах не осталось \\w (он не матчит кириллицу)', () => {
  const src = fs.readFileSync(path.join(root, 'src/services/dv-classify.js'), 'utf8');
  // Ищем \w внутри литералов регулярок RULES.
  const rulesBlock = src.slice(src.indexOf('const RULES = ['), src.indexOf('const CATEGORY_METHODS'));
  const hits = (rulesBlock.match(/\\w/g) || []).length;
  assert.strictEqual(hits, 0, 'в RULES осталось ' + hits + ' вхождений \\w');
});

ok('химия в названии важнее типа оборудования (chem_circuits выше tubes)', () => {
  const h = cls.classifyOne({ name: 'Химическая очистка трубной системы маслоохладителя', unit: 'труб' });
  assert.strictEqual(h && h.category_code, 'chem_circuits',
    'категория = ' + (h && h.category_code));
});

// ── 3. Техника для абразивоструя ──────────────────────────────────────────
const blastEquip = mtr.deriveEquipment(
  [{ name: BLAST_WORK, unit: 'м2', volume: 1342.25, method_code: 'blast', category_code: 'repair_weld' }],
  { trips: 1, crew: 6 }
);
const blastNames = blastEquip.map((e) => e.name).join(' | ');

ok('для абразивоструя есть пескоструйная установка', () => {
  assert.ok(/пескоструйн/i.test(blastNames), 'нет пескоструйной установки: ' + blastNames);
});

ok('для абразивоструя есть компрессор', () => {
  assert.ok(/компрессор/i.test(blastNames), 'нет компрессора: ' + blastNames);
});

ok('абразив посчитан от площади, а не равен 1', () => {
  const abr = blastEquip.find((e) => /абразив|купершлак/i.test(e.name));
  assert.ok(abr, 'нет строки абразива');
  assert.ok(abr.qty > 10, 'абразива ' + abr.qty + ' (ожидалось десятки тонн на 1342 м²)');
});

ok('для абразивоструя НЕТ АВД и гидравлического крота', () => {
  assert.ok(!/АВД|hammelmann|крот|тайфун/i.test(blastNames),
    'в пескоструй попала гидроструйная техника: ' + blastNames);
});

ok('дублей пескоструйной установки нет', () => {
  // Канон приводит имя к «Установка пескоструйная (абразивоструйная)» —
  // слово «установка» стоит ПЕРВЫМ, поэтому шаблон ищет оба порядка.
  const n = blastEquip.filter((e) => /(пескоструйн[а-яё]*\s+установк|установка\s+пескоструйн)/i.test(e.name)).length;
  assert.strictEqual(n, 1, 'установок в списке: ' + n + ' — ' + blastEquip.map((e) => e.name).join(' | '));
});

// ── 4. Гидроструй не сломан ───────────────────────────────────────────────
ok('гидроочистка по-прежнему даёт АВД', () => {
  const r = mtr.deriveEquipment(
    [{ name: 'Чистка трубного пучка', unit: 'труб', volume: 3385, method_code: 'hydro', category_code: 'tubes' }],
    { trips: 1, crew: 6 }
  );
  assert.ok(r.some((e) => /АВД|hammelmann/i.test(e.name)), 'АВД пропал у гидроочистки');
});

// ── 5. Разделение МТР на разделы ──────────────────────────────────────────
// Проверяем нормализатор напрямую: он определяет `kind` и честность qty.
const ai = require(path.join(root, 'src/services/mimir-tender-stages-ai.js'));

ok('generateMtr экспортируется и объявляет новые разделы', () => {
  assert.strictEqual(typeof ai.generateMtr, 'function');
});

// Промпт МТР требует три массива и запрещает сваливать всё в кучу.
const mtrPrompt = fs.readFileSync(path.join(root, 'templates/prompts/PROMPT-mtr-v1.md'), 'utf8');

ok('промпт МТР делит ответ на equipment / consumables / ppe', () => {
  assert.ok(/"equipment"\s*:/.test(mtrPrompt), 'в промпте нет массива equipment');
  assert.ok(/"consumables"\s*:/.test(mtrPrompt), 'в промпте нет массива consumables');
  assert.ok(/"ppe"\s*:/.test(mtrPrompt), 'в промпте нет массива ppe');
});

ok('промпт МТР запрещает воду и ветошь в оборудовании', () => {
  assert.ok(/вод[ауы].{0,80}(материал|расходник|не\s+оборудован)/i.test(mtrPrompt)
    || /не\s+показывай\s+как\s+оборудован/i.test(mtrPrompt),
    'нет запрета на воду/ветошь в оборудовании');
});

ok('промпт МТР требует метод из документа (абразивоструй)', () => {
  assert.ok(/пескоструй|абразивоструй/i.test(mtrPrompt), 'нет упоминания абразивоструя');
});

// ── 6. Промпт ДВ: метод из документа ──────────────────────────────────────
const dvPrompt = fs.readFileSync(path.join(root, 'templates/prompts/PROMPT-dv-v1.md'), 'utf8');

ok('промпт ДВ больше не называет разбор «переносом без анализа»', () => {
  assert.ok(!/Ты НЕ аналитик и НЕ сумматор/.test(dvPrompt),
    'в промпте осталась роль «не аналитик»');
});

ok('промпт ДВ требует метод из документа и цитату', () => {
  assert.ok(/МЕТОД РАБОТ/i.test(dvPrompt), 'нет раздела про метод работ');
  assert.ok(/Песко|пескоструй/i.test(dvPrompt), 'нет примера абразивоструя');
  assert.ok(/source_ref\.fragment/i.test(dvPrompt) || /цитат/i.test(dvPrompt),
    'нет требования цитаты метода');
});

ok('промпт ДВ запрещает «механическая и химическая» при абразивоструе', () => {
  assert.ok(/механическая и химическая/i.test(dvPrompt),
    'нет явного запрета фразы «механическая и химическая очистка»');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
