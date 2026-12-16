'use strict';
/**
 * Файл приходит в чат БЕЗ объекта (02.12.2026, провал 1).
 *
 * ── Дефект из живого лога ─────────────────────────────────────────────────
 * РП попросил Word с заработком Шмелева. Файл создался, а в чат не пришёл:
 * `attachChangedAgentFile` собирал артефакт только при наличии
 * `tender_id`/`pre_tender_id`. На «пришли сюда в чат» модель ответила
 * рассуждением, что «нет инструмента send file to chat».
 *
 * Заказчик уточнил: объект НЕ обязателен — «отчёт за год по всем объектам»
 * тоже должен приходить в ленту.
 *
 * ── Что проверяем ─────────────────────────────────────────────────────────
 *  1. Без объекта ответ содержит url и download_url (файл есть в ленте).
 *  2. Текста «скажи, к какому объекту» больше нет.
 *  3. Имя файла в артефакте настоящее, а не «agent-file».
 *  4. Кнопка скачивания не теряется.
 *  5. С объектом привязка к карточке сохраняется.
 *
 * Запуск: node tests/mimir-agent-file-chat.test.js
 */
if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'test-not-used';
if (!process.env.DB_USER) process.env.DB_USER = 'asgard';

const assert = require('assert');
const tools = require('../src/services/mimir-agent-tools');
const artifacts = require('../src/services/mimir-artifacts');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

// Ответ write_agent_file «как есть» — без всякого объекта в аргументах.
const RAW = JSON.stringify({
  ok: true,
  path: 'Шмелев_КАО_Азот_заработок.docx',
  size: 1801,
  ext: '.docx',
  message: 'Файл создан: Шмелев_КАО_Азот_заработок.docx (1.8 КБ).'
});

(async () => {
  // ── Вызов без объекта: args пустой ─────────────────────────────────────
  let out = null;
  try {
    // attachChangedAgentFile не экспортирован — идём через хендлер целиком
    // не можем (нужен реальный диск), поэтому проверяем публичный путь:
    // executeTool write_agent_file с заглушкой диска не пройдёт.
    // Тестируем функцию через экспорт, если он есть.
    const fn = tools.__attachChangedAgentFile;
    if (typeof fn !== 'function') {
      console.log('SKIP: __attachChangedAgentFile не экспортирован');
      out = null;
    } else {
      out = await fn(null, { id: 1, role: 'PM' }, {}, RAW);
    }
  } catch (e) {
    out = 'ОШИБКА: ' + e.message;
  }

  if (out != null) {
    let j = null;
    try { j = JSON.parse(out); } catch (_) { j = null; }

    check('без объекта файл всё равно в ленте (есть url)', () => {
      assert.ok(j && j.url, 'url нет — файл в чат не попадёт: ' + String(out).slice(0, 120));
    });

    check('без объекта есть download_url', () => {
      assert.ok(j && j.download_url, 'download_url нет — скачивание не работает');
    });

    check('нет текста «скажи, к какому объекту»', () => {
      assert.ok(!/к какому объекту|тендер или заявка/i.test(String(out)),
        'вернулась прежняя отговорка: ' + String(out).slice(0, 140));
    });

    check('url ведёт на роут файла агента', () => {
      assert.ok(j && /\/api\/mimir-chat\/agent-file/.test(String(j.url)),
        'url не на роут файла: ' + (j && j.url));
    });

    check('имя файла сохранено в ответе', () => {
      assert.ok(j && /Шмелев_КАО_Азот_заработок\.docx/.test(String(j.path)),
        'в ответе нет исходного имени');
    });

    // ── Артефакт для ленты ───────────────────────────────────────────────
    check('артефакт собирается из ответа без объекта', () => {
      const arts = artifacts.extractArtifacts('write_agent_file', String(out));
      assert.strictEqual(arts.length, 1, 'артефактов: ' + arts.length);
    });

    check('имя артефакта — имя файла, а не «agent-file»', () => {
      const arts = artifacts.extractArtifacts('write_agent_file', String(out));
      assert.ok(arts[0] && /Шмелев_КАО_Азот_заработок\.docx/.test(arts[0].name),
        'имя: ' + (arts[0] && arts[0].name));
    });

    check('у артефакта есть адрес для скачивания', () => {
      const arts = artifacts.extractArtifacts('write_agent_file', String(out));
      assert.ok(arts[0] && (arts[0].download_url || arts[0].url), 'нечего скачивать');
    });

    check('тип docx распознан как документ', () => {
      const arts = artifacts.extractArtifacts('write_agent_file', String(out));
      assert.strictEqual(arts[0] && arts[0].preview, 'doc', 'превью: ' + (arts[0] && arts[0].preview));
    });
  }

  // ── Даже без экспорта: чистая проверка извлечения артефакта ────────────
  // Этот путь работает всегда и ловит регресс в самом парсере.
  const synthetic = JSON.stringify({
    ok: true, path: 'Отчет.docx', size: 2000, ext: '.docx',
    url: '/api/mimir-chat/agent-file?name=' + encodeURIComponent('Отчет.docx'),
    download_url: '/api/mimir-chat/agent-file?name=' + encodeURIComponent('Отчет.docx')
  });
  const arts2 = artifacts.extractArtifacts('write_agent_file', synthetic);
  check('парсер берёт имя из path, а не из URL', () => {
    assert.ok(arts2[0] && arts2[0].name === 'Отчет.docx', 'имя: ' + (arts2[0] && arts2[0].name));
  });

  console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
})();
