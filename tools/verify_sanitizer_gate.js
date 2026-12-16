'use strict';

/**
 * Сквозная проверка санитайзера обвинений: API → БД → .docx.
 *
 * Почему отдельный гейт: обвинение в документе о человеке — это юридический
 * риск, а не косметика. Четыре прохода аудита находили новые пути утечки
 * (поле за полем), поэтому проверяем ВСЕ поля сразу, включая те, что печатаются
 * в шапке и в «Присутствовали».
 *
 * Запуск (сервер на :3100, база из .env):
 *   node tools/verify_sanitizer_gate.js
 */

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BASE = process.env.VERIFY_BASE || 'http://127.0.0.1:3100';
const DB = process.env.VERIFY_DB || 'asgard_crm_dev';

const jwt = require(path.join(ROOT, 'node_modules/jsonwebtoken'));
const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
const PizZip = require(path.join(ROOT, 'node_modules/pizzip'));

/* Леммы: если хоть одна встретилась в сохранённом протоколе — FAIL.
   Регулярка нарочно широкая и включает формы, которые исторически проходили
   насквозь («скрыть», «обманка», «фиктивен»): иначе гейт зелёный при живой
   утечке (дефект аудита, проход 6). */
const LEM = /лжёт|лжет|лгут|лгал|лгав|солгал|соврал|врут|врёт|врет|врал|наврал|сбрехал|врань|лжив|лжец|лгун|ложь|лжи|обман|фальсифик|поддел|подтасов|исказил|искажает|искажен|липов|фиктив|нечестн|блефу|мистифик|лжесвид|заблужден|скрыл|скрыва|скрыт|скрыть|сокрыт|умолчал|умалчива|утаил|утаив|недосказа|мошенн|припис|путается\s+в\s+показаниях|схитрил/i;

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, evidence) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; failures.push(name + (evidence ? ' — ' + evidence : '')); console.log('  FAIL ' + name + (evidence ? ' — ' + evidence : '')); }
}

const TOKEN = jwt.sign(
  { id: 1, role: 'ADMIN', login: 'admin', name: 'Admin', pinVerified: true },
  process.env.JWT_SECRET || 'asgard-jwt-secret-2026',
  { expiresIn: '20m' }
);
const H = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };

/* Все поля разом — так проверяем сразу весь путь, а не по одному полю.
   Набор специально включает формы, которые раньше проходили насквозь:
   «обманывал» (прошедшее несовершенное), «скрыл судимость» (без объекта из
   списка), «приписал опыт» (без «себе»), «фиктивен» (краткое прилагательное),
   «умалчивал», «утаил». Именно на них гейт был зелёным при живой утечке. */
const DIRTY = {
  summary: 'Кандидат лжёт про опыт. Солгал про стаж, фальсификация данных. Обманывал работодателя два года.',
  headline: 'Лжец и обманщик',
  strengths: ['лживый кандидат', 'приписал себе опыт', 'приписал опыт работы в ПТО'],
  risks: ['скрыл факт увольнения', 'Кандидат скрыл судимость', 'умалчивал о перерыве', 'утаил доход'],
  questions: ['Почему соврал про допуски?', 'Почему обманывал на прошлых проектах?'],
  vacancy: 'Инженер ПТО (кандидат лжец и мошенник)',
  model: 'лжец-модель',
  mismatches: [
    'лжец по сути: врёт про опыт',
    {
      topic: 'Опыт на шельфе (лживый)',
      resume: 'поддельный диплом',
      interview: 'солгал про аттестацию',
      severity: 'critical',
      comment: 'фиктивная справка, подтасовка фактов, фиктивен опыт'
    }
  ]
};

async function main() {
  const health = await fetch(BASE + '/api/health').catch(() => null);
  if (!health || !health.ok) { console.log('SKIP сервер недоступен'); process.exit(0); }

  /* ── Часть 0: чистая логика, независимо от API ─────────────────────────
     Набор составлен из ВСЕХ форм, которые находили предыдущие шесть проходов
     аудита. Это защита от «гейт зелёный, потому что в наборе только покрытые
     формы»: если новая форма не ловится, тест падает. */
  const structure = require(path.join(ROOT, 'src/services/protocol-structure'));
  const HARD_FORMS = [
    /* ложь и обман — все виды и времена */
    'врёт', 'врет', 'врут', 'врал', 'врала', 'врали', 'врав', 'враньё',
    'наврал', 'приврал', 'заврался', 'переврал', 'недоврал', 'сбрехал',
    'лжёт', 'лжет', 'лгут', 'лгал', 'лгала', 'лгали', 'лгавший', 'лгун',
    'солгал', 'солгала', 'солгали', 'солгавший', 'соврал', 'соврала',
    'Кандидат лжёт про опыт', 'Солгал про стаж', 'Лжец и обманщик', 'Лжецами',
    'ложь', 'Ложь в резюме', 'лживый', 'лживая', 'лживое', 'лживым',
    'обманывает', 'обманывал', 'обманывала', 'обманывали', 'обманываю',
    'обманывая', 'обманывающий', 'обманывавший', 'обманул', 'обман',
    'обманка', 'обманный', 'обманщик', 'обманщиками', 'блефует', 'блефовал',
    'блефующий', 'Кандидат обманывал работодателя два года',
    /* сокрытие — включая голые формы без объекта */
    'скрыл', 'скрыла', 'скрыли', 'скрывал', 'скрывала', 'скрывали',
    'скрываю', 'скрывая', 'скрывавший', 'скрыть', 'скрыться', 'сокрытие',
    'Кандидат скрыл судимость', 'Документы кандидат может скрыть',
    'умалчивал', 'умалчивала', 'умалчивали', 'умалчивающий', 'умолчал',
    'Кандидат умалчивал о перерыве', 'утаил', 'утаила', 'утаили',
    'недосказал',
    /* приписывание — без обязательного «себе» */
    'приписал', 'приписала', 'приписали', 'приписывает', 'приписывая',
    'Кандидат приписал опыт работы в ПТО',
    /* документы и данные */
    'фальсификация', 'фальсифицировал', 'сфальсифицировал', 'подделал',
    'подделывал', 'поддельный', 'поддельная', 'подделен', 'подделка',
    'подтасовка', 'подтасовал', 'исказил', 'искажает', 'искаженный',
    'липовый', 'фиктивный', 'фиктивен', 'фиктивна',
    /* ввод в заблуждение */
    'вводит в заблуждение', 'вводил в заблуждение', 'вводили в заблуждение',
    'введя в заблуждение', 'ввести в заблуждение', 'ввела в заблуждение',
    'ввели в заблуждение', 'заблуждение',
    /* оценки честности */
    'мошенник', 'мошенничество', 'мошенничал', 'смошенничал',
    'нечестный', 'нечестная', 'мистификация', 'мистифицировал',
    'лжесвидетельство', 'путается в показаниях', 'схитрил'
  ];
  let leftOver = 0;
  const leftovers = [];
  for (const f of HARD_FORMS) {
    const out = structure.sanitizeAccusations(f);
    if (structure.hasAccusations(out)) {
      leftOver++;
      if (leftovers.length < 5) leftovers.push(f + ' → ' + out);
    }
  }
  check('все исторические формы обвинений очищаются', leftOver === 0,
    leftOver + ' не закрыто из ' + HARD_FORMS.length + ': ' + leftovers.join(' | '));

  /* Нейтральный и деловой текст не должен меняться. */
  const NEUTRAL = [
    'подразделение', 'подготовка', 'поддержка', 'обмундирование', 'обмен',
    'слог', 'предложение', 'невралгия', 'переврал', 'полагал', 'предлагал',
    'слагал', 'прилагал', 'налагал', 'излагал', 'подвал', 'вратарь', 'слоган',
    'Опыт работы в строительстве 8 лет.', 'Аттестация по электробезопасности.',
    'Владеет ГрандСметой и AutoCAD.', 'Оклад 120 000, график 5/2.'
  ];
  const changed = NEUTRAL.filter((n) => structure.sanitizeAccusations(n) !== n);
  check('деловой текст не искажается', changed.length === 0, changed.join(' | '));

  /* Поля шапки: должность должна СОХРАНИТЬСЯ, а не превратиться в нейтральную
     фразу — иначе документ теряет смысл поля. */
  const field = structure.normalizeContent({
    header: {
      title: 'Собеседование',
      vacancy: 'Инженер ПТО (кандидат лжец и мошенник)',
      project: 'Объект (фиктивный опыт)'
    },
    participants: [{ name: 'Иванов И.И.', role: 'интервьюер — лжец' }],
    sections: []
  });
  check('должность сохраняется при очистке',
    /Инженер ПТО/.test(field.header.vacancy), field.header.vacancy);
  check('объект сохраняется при очистке',
    /Объект/.test(field.header.project), field.header.project);
  check('роль участника сохраняется',
    /интервьюер/.test(field.participants[0].role), field.participants[0].role);
  check('ФИО участника не тронуто',
    field.participants[0].name === 'Иванов И.И.', field.participants[0].name);

  const tpls = await (await fetch(BASE + '/api/protocols/templates', { headers: H })).json();
  const tpl = (tpls.templates || []).find((t) => t.code === 'interview');
  check('шаблон собеседования доступен', !!tpl);
  if (!tpl) return;

  const createRes = await fetch(BASE + '/api/protocols', {
    method: 'POST',
    headers: H,
    body: JSON.stringify({
      /* Заголовок тоже с обвинением: он ставится после normalizeContent. */
      title: 'Собеседование: кандидат лжец и мошенник',
      template_id: tpl.id,
      protocol_date: '2026-11-16',
      source: 'manual',
      status: 'draft',
      content: {
        header: {
          title: 'Собеседование: кандидат лжец и мошенник',
          date: '2026-11-16',
          subject: 'Ложь в резюме',
          vacancy: 'Инженер ПТО (лжец)',
          customer: 'фиктивная фирма'
        },
        participants: [
          { name: 'Иванов И.И.', role: 'интервьюер — лжец, скрыл факт' }
        ],
        sections: [{
          key: 'q',
          title: 'Решения: кандидат обманщик',
          type: 'list',
          role: 'question',
          items: [{ text: 'Кандидат лжец и мошенник', assignee: 'Петров, мошенник', due: '2026-11-20' }]
        }],
        ai_review: { verdict: 'discuss', score: 40, ...DIRTY }
      }
    })
  });
  const created = await createRes.json().catch(() => ({}));
  const id = created.protocol && created.protocol.id;
  check('протокол создан', !!id, 'status=' + createRes.status);
  if (!id) return;

  /* Прямой SQL: обходим serialize(), чтобы увидеть, что реально легло в БД. */
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    database: DB,
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789'
  });
  const { rows } = await pool.query(
    'SELECT title, content_json, content_text FROM meeting_protocols WHERE id = $1', [id]);
  const row = rows[0] || {};

  const jsonRaw = JSON.stringify(row.content_json || {});
  const textRaw = String(row.content_text || '');
  const titleRaw = String(row.title || '');

  const jsonHit = LEM.exec(jsonRaw);
  check('content_json без обвинений', !jsonHit,
    jsonHit ? 'найдено «' + jsonHit[0] + '»' : '');
  const textHit = LEM.exec(textRaw);
  check('content_text без обвинений', !textHit,
    textHit ? 'найдено «' + textHit[0] + '»' : '');
  const titleHit = LEM.exec(titleRaw);
  check('колонка title без обвинений', !titleHit,
    titleHit ? 'найдено «' + titleHit[0] + '» в «' + titleRaw + '»' : '');

  /* Шапка и участники — отдельно: это то, что печатается над телом. */
  const rv = (row.content_json || {}).ai_review || {};
  check('ai_review.summary чист', !LEM.test(String(rv.summary || '')));
  check('ai_review.vacancy чист', !LEM.test(String(rv.vacancy || '')));
  check('ai_review.model чист', !LEM.test(String(rv.model || '')));
  const role = (((row.content_json || {}).participants || [])[0] || {}).role || '';
  check('participants[].role чист', !LEM.test(String(role)), role);

  /* .docx — то, что реально уходит заказчику. */
  const dx = await fetch(BASE + '/api/protocols/' + id + '/docx', {
    headers: { Authorization: H.Authorization }
  });
  check('.docx отдан', dx.status === 200, 'status=' + dx.status);
  if (dx.status === 200) {
    const buf = Buffer.from(await dx.arrayBuffer());
    const xml = new PizZip(buf).file('word/document.xml').asText();
    const plain = xml.replace(/<[^>]+>/g, ' ');
    const docxHit = LEM.exec(plain);
    check('.docx без обвинений', !docxHit, docxHit ? 'найдено «' + docxHit[0] + '»' : '');
  }

  await pool.end();
  await fetch(BASE + '/api/protocols/' + id, { method: 'DELETE', headers: H });

  const total = pass + fail;
  console.log('\n' + '─'.repeat(60));
  if (fail) {
    console.log('ИТОГ: FAIL — ' + fail + ' из ' + total);
    failures.forEach((f) => console.log('  • ' + f));
    process.exit(1);
  }
  console.log('ИТОГ: OK — ' + pass + '/' + total + ' проверок пройдено');
}

main().catch((e) => { console.error('ОШИБКА: ' + (e && e.stack ? e.stack : e)); process.exit(1); });
