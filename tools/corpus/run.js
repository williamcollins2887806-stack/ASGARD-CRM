'use strict';

/**
 * CLI-оркестратор конвейера.
 *
 *   node tools/corpus/run.js --source=all --models --resume
 *   node tools/corpus/run.js --source=crm --ids=crm_3604,crm_3250 --models
 *   node tools/corpus/run.js --stage=fuse|features|build|verify
 */

const fs = require('fs');
const path = require('path');
const C = require('./config');

function arg(name, def = null) {
  const hits = process.argv.filter((a) => a === '--' + name || a.startsWith('--' + name + '='));
  if (!hits.length) return def;
  const last = hits[hits.length - 1];
  if (last.includes('=')) return last.slice(last.indexOf('=') + 1);
  return true;
}

function loadSources() {
  const file = path.join(C.WORK, 'sources.json');
  if (!fs.existsSync(file)) throw new Error('нет sources.json — сначала inventory.js');
  let list = JSON.parse(fs.readFileSync(file, 'utf8')).filter((s) => !s.error);
  const source = String(arg('source', 'all'));
  if (source !== 'all') list = list.filter((s) => s.source === source);
  const ids = arg('ids');
  if (ids) {
    const want = new Set(String(ids).split(',').map((s) => s.trim()));
    list = list.filter((s) => want.has(s.id));
  }
  const limit = parseInt(arg('limit', '0'), 10);
  if (limit > 0) list = list.slice(0, limit);
  return list;
}

async function runModels() {
  const { transcribeSource } = require('./transcribe-source');
  const sources = loadSources();
  const resume = !!arg('resume', false);
  const keys = ['scribe', 'voxtral', 'gemini'];
  const extra = arg('extra-witness');
  if (extra) keys.push(String(extra));
  const parallel = parseInt(arg('parallel', String(C.PARALLEL)), 10);

  console.log(`[models] sources=${sources.length} keys=${keys.join(',')} parallel=${parallel} resume=${resume}`);
  const errors = [];
  let done = 0;
  let cursor = 0;
  async function worker(wid) {
    while (true) {
      const i = cursor++;
      if (i >= sources.length) return;
      const s = sources[i];
      for (const key of keys) {
        try {
          const t0 = Date.now();
          const res = await transcribeSource(s, key, { force: !resume && !!arg('force', false) });
          done++;
          const words = (res.data.words || []).length;
          console.log(`[${done}/${sources.length * keys.length}] ${s.id} ${key} ${res.cached ? 'cached' : 'new'} words=${words} ${res.data._chunks || 1}ch ${Date.now() - t0}ms`);
        } catch (e) {
          const msg = String(e && e.message || e).slice(0, 250);
          errors.push({ id: s.id, key, error: msg });
          console.log(`[ERR] ${s.id} ${key}: ${msg}`);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, parallel) }, (_, k) => worker(k)));
  fs.writeFileSync(path.join(C.WORK, 'stt_errors.json'), JSON.stringify(errors, null, 1), 'utf8');
  console.log(`[models] done tasks=${done} errors=${errors.length}`);
}

async function main() {
  const stage = String(arg('stage', 'all'));
  const doModels = stage === 'all' || stage === 'models';
  if (doModels) await runModels();
  if (stage === 'all' || stage === 'fuse') {
    const fuse = require('./fuse');
    await fuse.runAll({ sources: loadSources() });
  }
  if (stage === 'all' || stage === 'features') {
    const features = require('./features');
    await features.runAll();
  }
  if (stage === 'all' || stage === 'build') {
    const build = require('./build');
    await build.main();
  }
  if (stage === 'all' || stage === 'verify') {
    const verify = require('./verify');
    await verify.main();
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('FATAL', e); process.exit(1); });
}
module.exports = { loadSources, arg };
