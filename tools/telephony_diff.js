#!/usr/bin/env node
'use strict';

/**
 * Сравнение TELEPHONY-BASELINE before/after.
 * exit 1 при расхождении в защищённых ветках.
 *
 * Usage:
 *   node tools/telephony_diff.js before.json after.json [--out TELEPHONY-DIFF.md]
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function load(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function rowKey(r) {
  return r.key;
}

function targetsSig(t) {
  return (t || [])
    .map((x) => `${x.userId}:${x.targetType}:${x.targetAddr}`)
    .join('|');
}

function dialSig(r) {
  return [
    r.dialString || '',
    r.ringTimeout,
    r.fallbackDial || '',
    r.cascade2 || '',
    r.cascade3 || '',
    r.cascade4 || '',
    r.cascade5 || '',
  ].join('||');
}

function main() {
  const beforePath = process.argv[2];
  const afterPath = process.argv[3];
  if (!beforePath || !afterPath) {
    console.error('Usage: node tools/telephony_diff.js before.json after.json [--out out.md]');
    process.exit(2);
  }
  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx !== -1 && process.argv[outIdx + 1]
    ? process.argv[outIdx + 1]
    : path.join(ROOT, 'tests/reports/TELEPHONY-DIFF.md');

  const before = load(beforePath);
  const after = load(afterPath);
  const bMap = new Map((before.plan_matrix || []).map((r) => [rowKey(r), r]));
  const aMap = new Map((after.plan_matrix || []).map((r) => [rowKey(r), r]));

  const lines = [];
  lines.push('# TELEPHONY-DIFF');
  lines.push('');
  lines.push(`before: \`${beforePath}\``);
  lines.push(`after: \`${afterPath}\``);
  lines.push(`captured_before: ${before.captured_at || '—'}`);
  lines.push(`captured_after: ${after.captured_at || '—'}`);
  lines.push('');
  lines.push('| key | targets before | targets after | dial change | note |');
  lines.push('|---|---|---|---|---|');

  let protectedFail = 0;
  const keys = new Set([...bMap.keys(), ...aMap.keys()]);
  for (const key of [...keys].sort()) {
    const b = bMap.get(key);
    const a = aMap.get(key);
    if (!b || !a) {
      lines.push(`| ${key} | ${b ? targetsSig(b.targets) : 'MISSING'} | ${a ? targetsSig(a.targets) : 'MISSING'} | — | row missing |`);
      protectedFail++;
      continue;
    }
    const tb = targetsSig(b.targets);
    const ta = targetsSig(a.targets);
    const db = dialSig(b);
    const da = dialSig(a);
    const changed = tb !== ta || db !== da;
    let note = 'same';
    if (changed) {
      // Ожидаемые изменения после правок:
      // mobile|on_line=true|hb=stale → targets появляются (mobile-reach)
      // late_fallback cascade fills when cfg has late_fallback (may be empty in matrix)
      if (key.includes('mobile|on_line=true|hb=stale') && ta && !tb) {
        note = 'EXPECTED mobile-reach';
      } else if (key.includes('both|on_line=true|hb=stale') && ta.includes(':mobile:') && !tb.includes(':mobile:')) {
        note = 'EXPECTED mobile shoulder after stale';
      } else if (key.includes('browser|on_line=true|hb=stale') && !ta && !tb) {
        note = 'same (browser still needs heartbeat)';
      } else if (tb !== ta || db !== da) {
        note = 'CHANGED';
        // Защищённые: browser fresh on_line должен остаться webrtc
        if (key.startsWith('browser|on_line=true|hb=fresh') && !ta.includes('webrtc')) {
          note = 'REGRESS browser webrtc lost';
          protectedFail++;
        }
        if (key.includes('on_line=false') && ta) {
          note = 'REGRESS offline appeared in plan';
          protectedFail++;
        }
      }
    }
    lines.push(`| \`${key}\` | ${tb || '∅'} | ${ta || '∅'} | ${db === da ? 'no' : 'yes'} | ${note} |`);
  }

  lines.push('');
  lines.push(`protected_fail: ${protectedFail}`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');
  console.log(`wrote ${outPath}`);
  console.log(`protected_fail=${protectedFail}`);
  process.exit(protectedFail ? 1 : 0);
}

main();
