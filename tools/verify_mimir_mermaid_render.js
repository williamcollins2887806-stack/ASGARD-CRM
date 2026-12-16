#!/usr/bin/env node
'use strict';
/**
 * verify_mimir_mermaid_render.js — реальный рендер схемы mermaid в chromium.
 *
 * Зачем отдельный гейт: статическая проверка кода доказывает только наличие
 * вызовов. Дефект «схема вместо картинки показывает код» виден лишь в браузере:
 * бандл может не отдать глобал, парсер — упасть на русских подписях, а
 * PNG-экспорт — дать пустой canvas (тогда кнопка «Скачать PNG» врёт).
 *
 * Проверки:
 *   M1 бандл отдаёт window.mermaid с методом render;
 *   M2 flowchart из скриншота заказчика (русские подписи, рёбра с текстом)
 *      превращается в <svg> с узлами;
 *   M3 securityLevel strict: HTML в подписи не превращается в DOM-элемент,
 *      при этом кириллица подписи ПОСЛЕ sanitize остаётся (иначе пустые боксы);
 *   M3b обычная схема с русскими подписями: после sanitize foreignObject/текст
 *      на месте (регресс 07.12.2026 — drop foreignObject целиком);
 *   M4 SVG → canvas → PNG даёт непустой blob (кнопка скачивания работает).
 *
 * Usage: node tools/verify_mimir_mermaid_render.js
 * Exit 1 — любой провал.
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const VENDOR = path.join(ROOT, 'public', 'assets', 'vendor', 'mermaid.min.js');

const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;

// Схема, максимально близкая к той, что присылал заказчик: развилки,
// рёбра с русскими подписями, несколько уровней.
const SAMPLE = `flowchart TD
  A[Нужны деньги на работу] --> B[Запрос: cash_request]
  B --> C{Согласование}
  C -->|вопрос| D[question: директор спросил]
  C -->|отказ| E[гребес: числа нет]
  C -->|согласовано| F[approved: разрешено]
  F --> G{Канал выдачи}
  G -->|наличные| H[Бухгалтер выдал из сейфа]
  G -->|через СБ| I[Оформлен СБ-перевод]
  H --> J[topup_issued: сейф минус]
  I --> J
  J --> K{Подтвердил получение}
  K -->|нет| L[Отменить уведомление директору]
  K -->|да| M[received: ФИНАЛ заявки]
  M -->|живые| N[Копейки дополняют баланс]
  N --> O[Списать личное]
  N --> P[Расход на объект]
  N --> Q[Суточные]
  N --> R[Вернуть в кассу]`;

async function main() {
  const results = [];
  let failed = 0;
  const check = (label, ok, note) => {
    results.push({ label, ok, note });
    if (!ok) failed += 1;
    console.log((ok ? green('PASS ') : red('FAIL ')) + label + (note ? ' — ' + note : ''));
  };

  if (!fs.existsSync(VENDOR)) {
    console.log(red('FAIL бандл: нет public/assets/vendor/mermaid.min.js'));
    process.exit(1);
  }
  const SANITIZER = path.join(ROOT, 'public', 'assets', 'js', 'mermaid_sanitize.js');
  if (!fs.existsSync(SANITIZER)) {
    console.log(red('FAIL санитайзер: нет public/assets/js/mermaid_sanitize.js'));
    process.exit(1);
  }

  const browser = await chromium.launch();
  const page = await browser.newPage();
  try {
    await page.setContent('<!doctype html><html><body><div id="host"></div></body></html>');
    await page.addScriptTag({ path: VENDOR });

    // ── M1: глобал и метод рендера ───────────────────────────────────────
    const api = await page.evaluate(() => ({
      has: !!(window.mermaid && typeof window.mermaid.render === 'function'),
      version: String((window.mermaid && window.mermaid.version) || '')
    }));
    check('M1 бандл отдаёт window.mermaid.render', api.has, api.version || 'версия не сообщена');
    if (!api.has) throw new Error('бандл бесполезен: window.mermaid нет');

    // ── M2: реальная схема с русскими подписями ──────────────────────────
    const flow = await page.evaluate(async (code) => {
      window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'base' });
      const out = await window.mermaid.render('g1', code);
      const host = document.getElementById('host');
      host.innerHTML = out.svg;
      const svg = host.querySelector('svg');
      return {
        hasSvg: !!svg,
        nodes: host.querySelectorAll('g.node, .node').length,
        edges: host.querySelectorAll('path.flowchart-link, .edgePath path').length,
        hasText: (host.textContent || '').indexOf('Согласование') >= 0,
        width: svg ? Math.round(svg.getBoundingClientRect().width) : 0
      };
    }, SAMPLE);
    check('M2 flowchart из скриншота рисуется в SVG',
      flow.hasSvg && flow.nodes >= 15 && flow.edges >= 10 && flow.hasText,
      `узлов=${flow.nodes}, рёбер=${flow.edges}, ширина=${flow.width}px`);

    // ── M3: санитайзер вычищает HTML из подписи ──────────────────────────
    // mermaid при securityLevel 'strict' + htmlLabels:false ВСЁ РАВНО отдаёт
    // `<img>` (проверено этим же гейтом до правки) — значит защита обязана
    // быть на нашей стороне, а не на настройке библиотеки.
    await page.addScriptTag({ path: SANITIZER });
    const strict = await page.evaluate(async () => {
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        flowchart: { htmlLabels: false, useMaxWidth: true },
        theme: 'base'
      });
      const out = await window.mermaid.render('g2',
        'flowchart LR\n  A["<img src=x onerror=alert(1)>опасно"] --> B[ok]');
      const raw = (out && (out.svg || out)) || '';
      const cleaned = window.AsgardMermaidSanitize.sanitizeSvg(raw);
      const host = document.getElementById('host');
      host.innerHTML = cleaned;
      return {
        rawHadImg: raw.indexOf('<img') >= 0,
        cleanedHasImg: host.querySelectorAll('img').length,
        cleanedHasScript: host.querySelectorAll('script').length,
        onerrorLeft: /onerror/i.test(String(host.innerHTML || '')),
        stillSvg: !!host.querySelector('svg'),
        textShown: (host.textContent || '').indexOf('опасно') >= 0
      };
    });
    check('M3 санитайзер убирает HTML из подписи схемы',
      strict.cleanedHasImg === 0 && strict.cleanedHasScript === 0
        && !strict.onerrorLeft && strict.stillSvg && strict.textShown,
      `было <img>: ${strict.rawHadImg}, стало img=${strict.cleanedHasImg}, `
        + `script=${strict.cleanedHasScript}, svg цел=${strict.stillSvg}, `
        + `текст «опасно»=${strict.textShown}`);

    // ── M3b: русские подписи НЕ вырезаются вместе с foreignObject ─────────
    // Дефект 07.12: DROP_TAGS включал foreignobject → рамки без текста.
    const keepText = await page.evaluate(async (code) => {
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        flowchart: { htmlLabels: false, useMaxWidth: true },
        theme: 'base'
      });
      const out = await window.mermaid.render('g2b', code);
      const raw = (out && (out.svg || out)) || '';
      const cleaned = window.AsgardMermaidSanitize.sanitizeSvg(raw);
      const host = document.getElementById('host');
      host.innerHTML = cleaned;
      return {
        rawFO: (raw.match(/foreignObject/gi) || []).length,
        cleanedFO: (cleaned.match(/foreignObject/gi) || []).length,
        hasCyr: (host.textContent || '').indexOf('Согласование') >= 0,
        hasImg: host.querySelectorAll('img').length
      };
    }, SAMPLE);
    check('M3b после sanitize кириллица в узлах на месте',
      keepText.hasCyr && keepText.hasImg === 0
        && (keepText.rawFO === 0 || keepText.cleanedFO > 0),
      `rawFO=${keepText.rawFO}, cleanedFO=${keepText.cleanedFO}, `
        + `кириллица=${keepText.hasCyr}`);

    // ── M4: SVG → canvas → PNG (кнопка «Скачать PNG») ────────────────────
    const png = await page.evaluate(async (code) => {
      window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'base' });
      const out = await window.mermaid.render('g3', code);
      const host = document.getElementById('host');
      host.innerHTML = out.svg;
      const svgEl = host.querySelector('svg');
      const box = svgEl.viewBox && svgEl.viewBox.baseVal;
      const w = (box && box.width) || 800;
      const h = (box && box.height) || 600;
      const clone = svgEl.cloneNode(true);
      clone.setAttribute('width', w);
      clone.setAttribute('height', h);
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      const data = new window.XMLSerializer().serializeToString(clone);
      const img = new Image();
      const blob = await new Promise((resolve) => {
        img.onload = () => {
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(w * 2);
          canvas.height = Math.round(h * 2);
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob((b) => resolve(b), 'image/png');
        };
        img.onerror = () => resolve(null);
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data);
      });
      return { size: blob ? blob.size : 0, w: Math.round(w * 2), h: Math.round(h * 2) };
    }, SAMPLE);
    check('M4 SVG → PNG даёт непустой файл', png.size > 5000,
      `${png.size} Б, ${png.w}×${png.h}`);
  } catch (e) {
    console.log(red('FAIL исключение: ') + (e && e.message));
    failed += 1;
  } finally {
    await browser.close();
  }

  console.log('\n=== ИТОГ ===');
  console.log(failed
    ? red(`ПРОВАЛОВ: ${failed} из ${results.length} — схемы в чате не работают`)
    : green(`ВСЁ ЗЕЛЁНОЕ: ${results.length} проверки`));
  process.exit(failed ? 1 : 0);
}

main();
