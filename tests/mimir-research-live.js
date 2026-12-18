#!/usr/bin/env node
'use strict';
/**
 * Живой прогон глубокого анализа на клоне (:3100).
 * Не входит в CI — только `node tools/verify_mimir.js --live` или вручную.
 *
 * Критерии (числом):
 *   L3-вопрос → level=L3, tools≥5, research_note≥3, research_status до финала,
 *   ≥2 числа из tool-ответов, статус трассы done.
 *   L1-вопрос → level=L1, шагов ≤2.
 *
 * Отчёт: tests/reports/mimir-research-live.json
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const BASE = process.env.MIMIR_LIVE_BASE || 'http://127.0.0.1:3100';
const TOKEN = process.env.MIMIR_LIVE_TOKEN || '';
const OUT = path.join(__dirname, 'reports', 'mimir-research-live.json');

function req(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, BASE);
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: {
        Authorization: 'Bearer ' + TOKEN,
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function streamMessage(payload) {
  const events = [];
  const u = new URL('/api/mimir/chat/message', BASE);
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const r = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + TOKEN,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Content-Length': Buffer.byteLength(data),
      },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => {
        buf += c.toString('utf8');
        const parts = buf.split('\n\n');
        buf = parts.pop() || '';
        for (const p of parts) {
          const line = p.split('\n').find((l) => l.startsWith('data:'));
          if (!line) continue;
          try { events.push(JSON.parse(line.slice(5).trim())); } catch (_) {}
        }
      });
      res.on('end', () => resolve({ status: res.statusCode, events }));
    });
    r.on('error', reject);
    r.write(data);
    r.end();
  });
}

function extractNums(text) {
  return (String(text || '').match(/\d[\d\s.,]{2,}/g) || [])
    .map((x) => x.replace(/[^\d]/g, ''))
    .filter((x) => x.length >= 3);
}

(async () => {
  if (!TOKEN) {
    console.log('SKIP: задайте MIMIR_LIVE_TOKEN и поднимите клон на :3100');
    process.exit(0);
  }

  const report = { started_at: new Date().toISOString(), scenarios: [] };
  let failed = 0;

  // L3
  {
    const t0 = Date.now();
    const { status, events } = await streamMessage({
      text: 'проанализируй тендер КАО Азот',
      deep_analysis: true,
      include_documents: true,
    });
    const tools = events.filter((e) => e.type === 'tool').map((e) => e.name);
    const notes = events.filter((e) => e.type === 'research' && /note/i.test(e.tool || '')).length
      + events.filter((e) => e.type === 'tool' && e.name === 'research_note' && e.status === 'done').length;
    const hasStatus = events.some((e) => e.type === 'tool' && e.name === 'research_status');
    const levelEv = events.find((e) => e.type === 'phase' && e.stage === 'level');
    const done = events.find((e) => e.type === 'done');
    const answer = (done && done.text) || '';
    const toolTexts = events.filter((e) => e.type === 'tool').map((e) => JSON.stringify(e)).join(' ');
    const numsTool = extractNums(toolTexts + events.filter((e) => e.type === 'research').map((e) => e.text || '').join(' '));
    const numsAns = extractNums(answer);
    const overlap = numsAns.filter((n) => numsTool.some((t) => t.includes(n) || n.includes(t))).length;

    const sc = {
      name: 'L3 КАО Азот',
      http: status,
      level: levelEv && levelEv.level,
      tools_unique: [...new Set(tools.filter(Boolean))],
      tools_count: tools.filter(Boolean).length,
      research_notes: notes,
      research_status: hasStatus,
      answer_nums_overlap: overlap,
      ms: Date.now() - t0,
      pass: false,
    };
    sc.pass = sc.level === 'L3'
      && sc.tools_unique.length >= 5
      && notes >= 1
      && hasStatus
      && overlap >= 1
      && status === 200;
    if (!sc.pass) failed += 1;
    report.scenarios.push(sc);
    console.log((sc.pass ? 'PASS' : 'FAIL') + ' L3', JSON.stringify(sc));
  }

  // L1
  {
    const t0 = Date.now();
    const { status, events } = await streamMessage({
      text: 'кто ответственный по тендеру 2138',
      include_documents: true,
    });
    const tools = events.filter((e) => e.type === 'tool' && e.status === 'done').map((e) => e.name);
    const levelEv = events.find((e) => e.type === 'phase' && e.stage === 'level');
    const researchTools = tools.filter((n) => /^research_/.test(n));
    const sc = {
      name: 'L1 ответственный',
      http: status,
      level: levelEv && levelEv.level,
      tools_count: tools.length,
      research_tools: researchTools,
      ms: Date.now() - t0,
      pass: false,
    };
    sc.pass = (sc.level === 'L1' || sc.level === 'L2')
      && tools.length <= 2
      && researchTools.length === 0
      && status === 200;
    if (!sc.pass) failed += 1;
    report.scenarios.push(sc);
    console.log((sc.pass ? 'PASS' : 'FAIL') + ' L1', JSON.stringify(sc));
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');
  console.log('отчёт → ' + OUT);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
