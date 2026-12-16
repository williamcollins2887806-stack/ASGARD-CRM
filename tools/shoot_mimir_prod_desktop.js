#!/usr/bin/env node
'use strict';
/**
 * Как схема выглядит в РЕАЛЬНОМ десктопном клиенте Мимира на проде.
 *
 * ── Почему мок, а не живой чат ────────────────────────────────────────────
 * Тестовые аккаунты на проде отключены (`test_admin.is_active = false`), а
 * паролей реальных РП у агента нет. Поэтому берём НАСТОЯЩИЕ файлы с прода
 * (`mimir_chat_app.js`, CSS, `mermaid.min.js`, `mermaid_sanitize.js`) и
 * подменяем только ответы `/api/mimir-chat/*`. Всё остальное — прод-код:
 * те же стили, тот же рендер ленты, тот же бандл схем.
 *
 * Usage: node tools/shoot_mimir_prod_desktop.js
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const BASE = 'https://asgard-crm.ru';
const OUT = path.join(__dirname, '..', 'tests', 'reports', 'shots');

// Схема — как у заказчика: развилки, рёбра с русскими подписями.
const DIAGRAM = `flowchart TD
  A[Нужны деньги на работу] --> B["Запрос: cash_request"]
  B --> C{Согласование}
  C -->|вопрос| D["question: директор спросил"]
  C -->|отказ| E["гребес: числа нет"]
  C -->|согласовано| F["approved: разрешено"]
  F --> G{Канал выдачи}
  G -->|наличные| H[Бухгалтер выдал из сейфа]
  G -->|через СБ| I[Оформлен СБ-перевод]
  H --> J["topup_issued: сейф минус"]
  I --> J
  J --> K{Подтвердил получение}
  K -->|12 часов прошло| L[Отменить уведомление директору]
  K -->|да| M["received: ФИНАЛ заявки"]
  M -->|живые| N[Копейки дополняют баланс]
  N --> O["Списать личное"]
  N --> P[Расход на объект]
  N --> Q["Суточные"]
  N --> R[Вернуть в кассу]`;

const ANSWER = 'Разбор заявки в три шага: согласование, выдача, подтверждение.\n\n'
  + '```mermaid\n' + DIAGRAM + '\n```\n\n'
  + 'После подтверждения остаток либо уходит на новую заявку, либо списывается в счёт компании.';

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 940 },
    locale: 'ru-RU',
    serviceWorkers: 'block'
  });
  const page = await ctx.newPage();
  // Service worker прода перехватывает fetch и обходит page.route —
  // без этого мок API не применяется к /history.
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('response', (r) => {
    const u = r.url();
    if (r.status() >= 400 && /\/assets\/|mermaid/.test(u)) errors.push(`HTTP ${r.status()} ${u}`);
  });

  // ── Подмена только API чата, все ассеты — с прода ────────────────────
  const conversationId = 99001;
  // Проверяем ИМЕННО прод-клиент: подмена локальным файлом отключена,
  // иначе смок доказывает работу локального кода, а не выкаченного.
  if (process.env.MIMIR_USE_LOCAL === '1') {
    await page.route('**/assets/js/mimir_chat_app.js*', (route) => route.fulfill({
      status: 200,
      contentType: 'application/javascript; charset=utf-8',
      body: fs.readFileSync(path.join(__dirname, '..', 'public', 'assets', 'js', 'mimir_chat_app.js'), 'utf8')
    }));
    console.log('NOTE локальный клиент (MIMIR_USE_LOCAL=1)');
  }
  await page.route('**/api/mimir-chat/**', async (route) => {
    const url = route.request().url();
    const json = (body) => route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(body)
    });
    if (/\/chats/.test(url)) {
      return json({
        ok: true, total: 1, on_duty: false,
        items: [{
          conversation_id: conversationId, key: 'tender-2218',
          kind: 'tender', title: 'Тендер 2218', subtitle: 'Схема согласования',
          // `ref` обязателен: шапка читает ref.tender_id, без него openChat падает.
          ref: { tender_id: 2218, pre_tender_id: null },
          has_chat: true, unread: 0, last_message_at: new Date().toISOString()
        }]
      });
    }
    if (/\/history/.test(url)) {
      return json({
        ok: true,
        messages: [
          { role: 'user', content: 'Нарисуй схему согласования заявки на деньги' },
          { role: 'assistant', content: ANSWER }
        ]
      });
    }
    if (/\/context/.test(url)) return json({ ok: true, docs: [], total_chars: 0 });
    if (/\/created-files/.test(url)) return json({ ok: true, files: [] });
    if (/\/confirm-mode/.test(url)) return json({ ok: true, mode: 'ask', description: 'Спросит' });
    if (/\/read/.test(url)) return json({ ok: true });
    return json({ ok: true });
  });

  // Страница-оболочка берётся с прода, чтобы CSS и переменные темы были
  // настоящие; вход не нужен, т.к. API замокан.
  await page.goto(BASE + '/login', { waitUntil: 'commit', timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(2500);

  // Подключаем прод-клиент Мимира и его стили.
  const boot = await page.evaluate(async () => {
    const addCss = (href) => new Promise((res) => {
      const l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = href;
      l.onload = () => res(true);
      l.onerror = () => res(false);
      document.head.appendChild(l);
    });
    const addJs = (src) => new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => res(true);
      s.onerror = () => rej(new Error('нет ' + src));
      document.head.appendChild(s);
    });
    const css = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
      .map((l) => l.getAttribute('href'))
      .filter((h) => h && /app\.css|theme\.css|mimir/i.test(h));
    for (const href of css) await addCss(href);
    await addJs('/assets/js/mermaid_sanitize.js');
    await addJs('/assets/js/mimir_chat_app.js');
    return {
      css: css.length,
      api: !!(window.AsgardMimirChat && window.AsgardMimirChat.open),
      sanitizer: !!window.AsgardMermaidSanitize
    };
  });
  console.log('BOOT', JSON.stringify(boot));

  await page.evaluate(() => window.AsgardMimirChat.open({ tender_id: 2218 }));
  await page.waitForTimeout(2500);

  // Открываем чат из списка: так лента поднимается из истории.
  const clicked = await page.evaluate(() => {
    const item = document.querySelector('[data-mca-chat]');
    if (!item) return false;
    item.click();
    return true;
  });
  console.log('CLICKED_CHAT', clicked);

  // Ждём SVG схемы.
  let svg = 0;
  for (let i = 0; i < 25; i += 1) {
    await page.waitForTimeout(1000);
    svg = await page.evaluate(() => document.querySelectorAll('.mca-mermaid-view svg').length);
    if (svg > 0) break;
  }
  await page.waitForTimeout(1500);

  const settle = await page.evaluate(() => {
    const wrap = document.querySelector('.mca-mermaid-src');
    const svgEl = wrap && wrap.querySelector('svg');
    const bar = wrap && wrap.querySelector('.mca-mermaid-bar');
    return {
      svgs: document.querySelectorAll('.mca-mermaid-view svg').length,
      fallbacksVisible: Array.from(document.querySelectorAll('.mca-mermaid-fallback'))
        .filter((p) => !p.hasAttribute('hidden')).length,
      nodes: svgEl ? svgEl.querySelectorAll('.node').length : 0,
      width: svgEl ? Math.round(svgEl.getBoundingClientRect().width) : 0,
      height: svgEl ? Math.round(svgEl.getBoundingClientRect().height) : 0,
      buttons: bar ? Array.from(bar.querySelectorAll('button')).map((b) => b.textContent.trim()) : [],
      note: (document.querySelector('.mca-mermaid-note') || {}).textContent || ''
    };
  });
  console.log('SETTLE', JSON.stringify(settle));

  const shot = async (name, clip) => {
    const p = path.join(OUT, name + '.png');
    if (clip) await page.screenshot({ path: p, clip });
    else await page.screenshot({ path: p });
    console.log('SHOT', p);
  };

  await shot('mimir-desktop-full');

  const box = await page.evaluate(() => {
    const el = document.querySelector('.mca-mermaid-src');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      x: Math.max(0, Math.round(r.x) - 8),
      y: Math.max(0, Math.round(r.y) - 8),
      width: Math.min(Math.round(r.width) + 16, 1400),
      height: Math.min(Math.round(r.height) + 16, 900)
    };
  });
  if (box && box.width > 40 && box.height > 40) await shot('mimir-desktop-scheme', box);

  // Схема целиком: высокая схема не влезает в кадр, а РП видит её всю
  // (контейнер скроллится). Снимаем сам элемент, не viewport.
  const whole = await page.evaluate(() => {
    const el = document.querySelector('.mca-mermaid-src');
    if (!el) return { ok: false };
    el.scrollIntoView({ block: 'start' });
    return {
      ok: true,
      h: Math.round(el.getBoundingClientRect().height),
      scrollH: el.scrollHeight
    };
  });
  console.log('WHOLE', JSON.stringify(whole));
  try {
    const el = await page.$('.mca-mermaid-src');
    if (el) {
      await page.setViewportSize({ width: 1440, height: Math.min(2600, (whole.h || 900) + 200) });
      await page.waitForTimeout(600);
      const p = path.join(OUT, 'mimir-desktop-scheme-whole.png');
      await el.screenshot({ path: p });
      console.log('SHOT', p);
    }
  } catch (e) { console.log('WHOLE_SHOT_FAIL', e.message); }

  // Проверка кнопки «Скачать PNG» — реальный клик и реальный файл.
  const dl = await page.evaluate(async () => {
    const btn = document.querySelector('.mca-mermaid-src [data-mermaid-png]');
    if (!btn) return { ok: false, why: 'нет кнопки' };
    btn.click();
    await new Promise((r) => setTimeout(r, 2500));
    const note = (document.querySelector('.mca-mermaid-note') || {}).textContent || '';
    return { ok: !/ошибка|не удалось/i.test(note), note };
  });
  console.log('DOWNLOAD_PNG', JSON.stringify(dl));

  console.log('ERRORS', errors.slice(0, 8).join(' | ') || 'нет');
  const ok = settle.svgs > 0 && settle.nodes > 10 && settle.buttons.length >= 2
    && settle.fallbacksVisible === 0;
  console.log(ok ? 'DESKTOP_SCHEME_OK' : 'DESKTOP_SCHEME_FAIL');
  await browser.close();
  process.exit(ok ? 0 : 1);
}

main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
