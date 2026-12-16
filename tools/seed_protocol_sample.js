'use strict';

/**
 * Создание протокола на клоне через API и проверка выгрузки .docx по HTTP.
 *
 * Нужен, чтобы гейт бланка не оставался в SKIP: «в БД нет протоколов» — это
 * не доказательство, что выгрузка работает. Заодно проверяется сквозной путь
 * «мастер → ИИ/скелет → БД → .docx с шапкой».
 *
 * Запуск: node tools/seed_protocol_sample.js [--base http://127.0.0.1:3100]
 */

const path = require('path');
const fs = require('fs');
const PizZip = require('pizzip');

const BASE = (() => {
  const i = process.argv.indexOf('--base');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : 'http://127.0.0.1:3100';
})();

const ROOT = path.resolve(__dirname, '..');
const jwt = require(path.join(ROOT, 'node_modules/jsonwebtoken'));

const TOKEN = jwt.sign(
  { id: 1, role: 'ADMIN', name: 'Андросов Никита Андреевич' },
  process.env.JWT_SECRET || 'asgard-jwt-secret-2026',
  { expiresIn: '20m' }
);

const H = {
  Authorization: 'Bearer ' + TOKEN,
  'Content-Type': 'application/json'
};

async function api(url, opts) {
  const r = await fetch(BASE + url, opts || {});
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { body = null; }
  return { status: r.status, body, text };
}

async function main() {
  // 1. Шаблон «совещание по проекту» — ровно сценарий утверждённого бланка.
  const tpls = await api('/api/protocols/templates', { headers: H });
  const tpl = ((tpls.body && tpls.body.templates) || []).find((t) => t.code === 'project');
  if (!tpl) throw new Error('шаблон project не найден');
  console.log('шаблон:', tpl.title, '→', tpl.letterhead.doc_title);

  // 2. Черновик по шаблону (без ИИ: берём скелет, чтобы проверка была дешёвой
  //    и детерминированной — ИИ тут не предмет проверки).
  const skel = await api('/api/protocols', {
    method: 'POST',
    headers: H,
    body: JSON.stringify({
      title: 'Ремонт ОП «А» — подготовка',
      template_id: tpl.id,
      protocol_date: '2026-11-03',
      source: 'manual',
      status: 'ready',
      content: {
        header: {
          title: 'Ремонт ОП «А» — подготовка',
          date: '2026-11-03',
          subject: 'Дополнения к протоколу от 29.10.2026: подготовка к ремонту ОП «А».',
          secretary: 'Данилова Елизавета Олеговна',
          responsible: 'Яковлев Антон Анатольевич',
          chairman: 'Сторожев Андрей Александрович',
          place: 'г. Москва, офис'
        },
        participants: [
          { name: 'Климакин Дмитрий Владимирович', role: 'и.о. Главного инженера' },
          { name: 'Зубань Руслан Владимирович', role: 'Ведущий инженер' }
        ],
        sections: [
          {
            key: 'decisions',
            title: 'Принятые решения',
            type: 'list',
            role: 'question',
            items: [{
              text: 'Сформировать перечень МТР к закупке для ремонта ОП «А».',
              assignee: 'Климакин Д.В. / Зубань Р.В.',
              due: '2026-11-03'
            }]
          },
          {
            key: 'problems',
            title: 'Проблемы и риски',
            type: 'list',
            role: 'plain',
            items: [{ text: 'Сроки поставки ЗИП для вальцовочного оборудования не определены.' }]
          }
        ]
      }
    })
  });

  if (skel.status !== 200 && skel.status !== 201) {
    throw new Error('создание протокола: ' + skel.status + ' ' + skel.text.slice(0, 300));
  }
  const id = (skel.body && skel.body.protocol && skel.body.protocol.id) || null;
  if (!id) throw new Error('в ответе нет id протокола: ' + skel.text.slice(0, 300));
  console.log('протокол создан, id =', id);

  // 3. Проверяем, что шапка сохранилась в content_json (а не потерялась на бэке).
  const one = await api('/api/protocols/' + id, { headers: H });
  const proto = one.body && one.body.protocol;
  const h = (proto && proto.content && proto.content.header) || {};
  console.log('шапка в БД: secret=', JSON.stringify(h.secretary),
    'responsible=', JSON.stringify(h.responsible));
  console.log('бланк в ответе:', one.body && one.body.template && one.body.template.letterhead
    ? one.body.template.letterhead.doc_title : '(нет)');
  console.log('реквизиты в ответе:',
    one.body && one.body.letterhead ? one.body.letterhead.inn : '(нет)');

  // 4. Скачиваем .docx через HTTP и разбираем шапку.
  const r = await fetch(BASE + '/api/protocols/' + id + '/docx', { headers: { Authorization: H.Authorization } });
  console.log('docx status:', r.status);
  if (r.status !== 200) throw new Error('выгрузка .docx: ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  const zip = new PizZip(buf);
  const xml = zip.file('word/document.xml').asText();

  const out = path.join(ROOT, 'tmp', 'protocol-from-api.docx');
  fs.writeFileSync(out, buf);
  console.log('сохранён:', out, buf.length, 'байт');

  const checks = [
    ['шапка: наименование документа', xml.includes('ПРОТОКОЛ СОВЕЩАНИЯ ПО ПРОЕКТУ')],
    ['шапка: тема совещания', xml.includes('Тема совещания')],
    ['шапка: секретарь', xml.includes('Данилова Елизавета Олеговна')],
    ['шапка: ответственный', xml.includes('Яковлев Антон Анатольевич')],
    ['шапка: реквизиты ИНН', xml.includes('ИНН / КПП')],
    ['вопрос и решения', xml.includes('Вопрос 1:') && xml.includes('Решили:')],
    ['логотип встроен', xml.includes('<w:drawing>')]
  ];
  let bad = 0;
  for (const [name, ok] of checks) {
    console.log((ok ? '  PASS ' : '  FAIL ') + name);
    if (!ok) bad++;
  }
  if (bad) process.exit(1);
  console.log('\nИТОГ: OK — протокол собран сквозным путём и напечатан на бланке');
}

main().catch((e) => { console.error('ОШИБКА: ' + (e && e.stack ? e.stack : e)); process.exit(1); });
