#!/usr/bin/env node
'use strict';
/**
 * Живой smoke прода: рендерится ли схема mermaid из прод-ассетов.
 * Не требует логина — проверяем сам конвейер бандла и санитайзера.
 */
const { chromium } = require('playwright');

const PROD = 'https://asgard-crm.ru';

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('response', (r) => {
    if (r.status() >= 400) errors.push(`HTTP ${r.status()} ${r.url()}`);
  });

  await page.goto(PROD + '/login', { waitUntil: 'commit', timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(3000);

  // Грузим прод-ассеты вручную в чистую страницу того же origin:
  // так проверяются именно файлы, которые отдаёт прод.
  const result = await page.evaluate(async () => {
    const load = (src) => new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => res(true);
      s.onerror = () => rej(new Error('нет файла ' + src));
      document.head.appendChild(s);
    });
    const out = { steps: [] };
    try {
      await load('/assets/vendor/mermaid.min.js?v=smoke');
      out.steps.push('bundle');
      out.hasApi = !!(window.mermaid && typeof window.mermaid.render === 'function');
      await load('/assets/js/mermaid_sanitize.js?v=smoke');
      out.steps.push('sanitizer');
      out.hasSanitizer = !!(window.AsgardMermaidSanitize
        && typeof window.AsgardMermaidSanitize.sanitizeSvg === 'function');

      window.mermaid.initialize({
        startOnLoad: false, securityLevel: 'strict',
        flowchart: { htmlLabels: false, useMaxWidth: true }, theme: 'base'
      });
      const r = await window.mermaid.render('smoke1',
        'flowchart TD\n A[Нужны деньги] --> B{Согласование}\n B -->|да| C[Выдано]');
      const raw = (r && (r.svg || r)) || '';
      out.nodes = (raw.match(/class="node/g) || []).length;
      const cleaned = window.AsgardMermaidSanitize.sanitizeSvg(raw);
      out.cleanLen = cleaned.length;

      const bad = await window.mermaid.render('smoke2',
        'flowchart LR\n A["<img src=x onerror=alert(1)>x"] --> B[ok]');
      const badClean = window.AsgardMermaidSanitize.sanitizeSvg((bad && (bad.svg || bad)) || '');
      const host = document.createElement('div');
      host.innerHTML = badClean;
      out.badImg = host.querySelectorAll('img').length;
      out.badOnerror = /onerror/i.test(host.innerHTML);
      return out;
    } catch (e) {
      out.error = String(e && e.message);
      return out;
    }
  });

  await browser.close();

  console.log(JSON.stringify({ ...result, httpProblems: errors.slice(0, 8) }, null, 2));
  const ok = result.hasApi && result.hasSanitizer && result.nodes > 0
    && result.cleanLen > 100 && result.badImg === 0 && !result.badOnerror;
  console.log(ok ? 'PROD_MERMAID_OK' : 'PROD_MERMAID_FAIL');
  process.exit(ok ? 0 : 1);
})();
