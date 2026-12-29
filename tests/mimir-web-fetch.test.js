'use strict';
/**
 * D-580 (WP10): web_fetch (HTML→text, PDF→text, SSRF-guard, robots, дедуп,
 * кэш, лимиты) + web_search_multi (батч, дедуп, домены).
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
const http = require('http');

let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  PASS  ' + n + (e ? ' — ' + e : '')); } else { fail++; console.log('  FAIL  ' + n + ' — ' + (e || '')); } };

(async () => {
  const wf = require('../src/services/mimir-web-fetch');
  const ws = require('../src/services/mimir-web-search');

  console.log('=== 1. SSRF-guard ===');
  ok('127.0.0.1 приватный', wf.isPrivateIp('127.0.0.1') === true);
  ok('10.0.0.5 приватный', wf.isPrivateIp('10.0.0.5') === true);
  ok('192.168.1.1 приватный', wf.isPrivateIp('192.168.1.1') === true);
  ok('169.254.169.254 (метаданные) приватный', wf.isPrivateIp('169.254.169.254') === true);
  ok('172.16.0.1 приватный', wf.isPrivateIp('172.16.0.1') === true);
  ok('8.8.8.8 публичный', wf.isPrivateIp('8.8.8.8') === false);
  ok('::1 приватный', wf.isPrivateIp('::1') === true);
  ok('::ffff:127.0.0.1 приватный', wf.isPrivateIp('::ffff:127.0.0.1') === true);
  {
    ok('file:// отклонён', (await wf.assertUrlAllowed('file:///etc/passwd')).ok === false);
    ok('localhost отклонён', (await wf.assertUrlAllowed('http://localhost/x')).ok === false);
    ok('приватный IP отклонён', (await wf.assertUrlAllowed('http://127.0.0.1/x', { _skipDns: true })).ok === false);
    ok('URL с логином/паролем отклонён', (await wf.assertUrlAllowed('http://user:pass@example.com', { _skipDns: true })).ok === false);
    ok('https example.com допустим (skip dns)', (await wf.assertUrlAllowed('https://example.com/a', { _skipDns: true })).ok === true);
  }

  console.log('\n=== 2. HTML → текст, таблицы, ссылки ===');
  {
    const html = '<html><head><title>Прайс &amp; цены</title><style>x{}</style></head><body>'
      + '<script>alert(1)</script><h1>Товар</h1><p>Цена 12 500 ₽</p>'
      + '<table><tr><th>Поставщик</th><th>Цена</th></tr><tr><td>ООО Ромашка</td><td>12500</td></tr></table>'
      + '<a href="/contacts">Контакты</a><a href="https://other.ru/p">Другой</a></body></html>';
    const r = wf.htmlToText(html);
    ok('title декодирован', r.title === 'Прайс & цены', r.title);
    ok('script/style вырезаны', !/alert/.test(r.text) && !/x\{\}/.test(r.text));
    ok('текст и цена на месте', /Цена 12 500/.test(r.text) && /ООО Ромашка/.test(r.text));
    const links = wf.extractLinks(html, 'https://shop.ru/page');
    ok('ссылки: относительная → абсолютная', links.some((l) => l.url === 'https://shop.ru/contacts') && links.some((l) => l.url === 'https://other.ru/p'));
    ok('javascript:/mailto: отброшены', wf.extractLinks('<a href="javascript:void(0)">x</a><a href="mailto:a@b.ru">m</a>', 'https://x.ru').length === 0);
  }

  console.log('\n=== 3. robots.txt ===');
  {
    ok('Disallow /private запрещает /private/x', wf.robotsAllows('User-agent: *\nDisallow: /private', '/private/x') === false);
    ok('Disallow /private не мешает /public', wf.robotsAllows('User-agent: *\nDisallow: /private', '/public') === true);
    ok('пустой robots — всё можно', wf.robotsAllows('', '/any') === true);
  }

  console.log('\n=== 4. fetchUrl против локального мок-сервера (test flags) ===');
  {
    const srv = http.createServer((req, res) => {
      if (req.url === '/html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><head><title>Страница</title></head><body><h1>Привет</h1><p>Цена 1000 ₽</p></body></html>');
      } else if (req.url === '/404') { res.writeHead(404); res.end('no'); }
      else if (req.url === '/403') { res.writeHead(403); res.end('no'); }
      else if (req.url === '/redir') { res.writeHead(302, { Location: '/html' }); res.end(); }
      else if (req.url === '/big') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('x'.repeat(4 * 1024 * 1024)); }
      else if (req.url === '/pdf') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); res.end('%PDF-1.4 fake'); }
      else { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('plain text'); }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const base = 'http://127.0.0.1:' + port;
    // _skipDns + _allowPrivateForTest позволяют ходить на loopback только в тесте
    // (в production-режиме флаг игнорируется, DNS-резолв блокирует приватные IP).
    const o = { _skipDns: true, _skipRobots: true, _allowPrivateForTest: true, _noCache: true };
    const r1 = await wf.fetchUrl(base + '/html', o);
    ok('HTML прочитан: title + text', r1.ok && r1.title === 'Страница' && /Привет/.test(r1.text) && /Цена 1000/.test(r1.text), JSON.stringify({ ok: r1.ok, status: r1.status, title: r1.title }));
    ok('hash посчитан', !!r1.hash && r1.hash.length === 32);
    const r404 = await wf.fetchUrl(base + '/404', o);
    ok('404 → status 404, ok:false', r404.ok === false && r404.status === '404');
    const r403 = await wf.fetchUrl(base + '/403', o);
    ok('403 → blocked', r403.ok === false && r403.status === 'blocked');
    const rred = await wf.fetchUrl(base + '/redir', o);
    ok('редирект → читает целевую страницу', rred.ok && rred.finalUrl.endsWith('/html'));
    const rbig = await wf.fetchUrl(base + '/big', o);
    ok('слишком большой ответ → too_large', rbig.ok === false && rbig.status === 'too_large');
    const rpdf = await wf.fetchUrl(base + '/pdf', o);
    ok('PDF распознан (kind=pdf, ok или пустой текст)', rpdf.kind === 'pdf' || rpdf.ok === true, JSON.stringify({ ok: rpdf.ok, kind: rpdf.kind, status: rpdf.status }));
    const rtxt = await wf.fetchUrl(base + '/txt', o);
    ok('text/plain → kind=text', rtxt.ok && rtxt.kind === 'text' && /plain text/.test(rtxt.text));
    srv.close();
  }

  console.log('\n=== 5. Кэш TTL и дедуп по hash ===');
  {
    const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<p>same content</p>'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + srv.address().port;
    wf.__cache.clear();
    const o = { _skipDns: true, _skipRobots: true, _allowPrivateForTest: true };
    const a = await wf.fetchUrl(base + '/x', o);
    const b = await wf.fetchUrl(base + '/x', o);
    ok('повторный запрос из кэша (cached:true)', a.ok && b.ok && b.cached === true);
    ok('hash одинаковый', a.hash === b.hash);
    srv.close();
  }

  console.log('\n=== 6. web_search_multi: батч, дедуп, домены ===');
  {
    const calls = [];
    const searchFn = async (q) => {
      calls.push(q);
      if (/a/.test(q)) return { sources: [
        { title: 'T1', url: 'https://shop1.ru/p1', snippet: 'цена 100' },
        { title: 'T2', url: 'https://shop1.ru/p2', snippet: 'цена 200' },
        { title: 'T3', url: 'https://shop1.ru/p3', snippet: 'цена 300' },
      ] };
      return { sources: [{ title: 'T4', url: 'https://shop2.ru/p', snippet: 'контакты' }] };
    };
    const r = await ws.searchMulti(['запрос a1', 'запрос b2', 'запрос c3'], { searchFn, limit: 10 });
    ok('выполнены все запросы', calls.length === 3);
    ok('дедуп домена: не больше 2 с shop1.ru', r.sources.filter((s) => s.domain === 'shop1.ru').length <= 2, String(r.sources.length));
    ok('domain проставлен', r.sources.every((s) => !!s.domain));
    ok('shop2.ru присутствует', r.sources.some((s) => s.domain === 'shop2.ru'));
    ok('пустые запросы отброшены', (await ws.searchMulti([], { searchFn })).ok === false);
    ok('предупреждение при отсутствии ссылок', /не выдумывай URL/.test((await ws.searchMulti(['поиск'], { searchFn: async () => ({ sources: [] }) })).warning || ''));
  }

  console.log('\n=== 7. Инструменты зарегистрированы ===');
  {
    const tools = require('../src/services/mimir-agent-tools');
    const names = tools.getToolDefinitions().map((d) => d.function.name);
    for (const t of ['web_fetch', 'web_search_multi', 'start_research', 'research_job_status', 'cancel_research']) {
      ok('инструмент ' + t + ' в DEFS', names.includes(t));
      ok(t + ' не WRITE', !tools.WRITE_TOOLS.has(t));
    }
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})();
