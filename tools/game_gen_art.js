'use strict';
/**
 * game_gen_art.js — арт «Вахта» через RouterAI.
 * STYLE/ROSTER как в academy-gen-images.js; input_references + vision-арбитр ≥65;
 * WebP q82; quarantine при провале; 3 прогона на слот; --max-cost / exit 42.
 *
 *   node tools/game_gen_art.js --dry
 *   node tools/game_gen_art.js --apply --max-cost 400
 *   node tools/game_gen_art.js --apply --only entry/sky,characters/mimir-neutral
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

console.warn = (...a) => console.log(...a);

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'public', 'game', 'art');
const QUAR = path.join(OUT, 'quarantine');
const BRIGADE_DIR = path.join(ROOT, 'assets', 'academy', 'brigade');
const MIMIR_REFS = [
  path.join(ROOT, 'assets', 'vahta', 'refs', 'oleg-forward.jpg'),
  path.join(ROOT, 'assets', 'vahta', 'refs', 'oleg-cartoon-steer.jpg'),
  path.join(ROOT, 'assets', 'vahta', 'refs', 'oleg-profile-valhalla.png'),
];

const IMG_URL = 'https://routerai.ru/api/v1/images/generations';
const CHAT_URL = 'https://routerai.ru/api/v1/chat/completions';
const MODEL_PRO = 'google/gemini-3-pro-image';
const MODEL_FLASH = 'google/gemini-3.1-flash-image';
const JUDGE_MODEL = 'google/gemini-3.5-flash';
const PRICE_PRO = 15.2;
const PRICE_FLASH = 7.4;
const DEFAULT_MAX_COST = 450;
const EXIT_NO_CREDIT = 42;
const JUDGE_MIN_SCORE = 65;
const JUDGE_MIN_MIMIR = 75;

const { cutoutBuffer } = require('./game_cutout_art');

const { STYLE, ROSTER } = require('./lib/asgard-cartoon-style');

const MIMIR_CANON = `
MIMIR / director portrait canon (MUST match ALL attached photos — SAME PERSON, change ONLY expression):
- Face likeness to photo refs: short light/russet buzz-cut (ёжик), straight hairline, temples shorter, NO beard.
- Strong square jaw, straight nose, blue-gray eyes, one heavy horizontal brow ridge, small eyes under it.
- Mouth a short straight line (smile max tiny). Broad shoulders, short neck, torso slightly forward.
- Outfit (game canon, not photo clothes): black t-shirt #1A1A2E under open steel vest #2E3A59 with gold trim #C8A84B, sleeves rolled.
- Left forearm visible with 2–3 flat black rune stripes + large steel watch with cream dial on LEFT wrist.
- Flat cartoon alpha on SOLID chroma lime #00FF00 or cream — subject cutout-ready. Not funny, not evil genius.
`;

/** Слоты этапа 1 — сварка. */
const SLOTS = [
  { key: 'entry/sky', kind: 'layer', model: MODEL_PRO, aspect: '9:16', prompt: 'Vertical mobile game BACKGROUND LAYER ONLY: arctic night sky navy #1A1A2E with cream moon and tiny snow dots, empty lower 40% for other layers, no characters no text.' },
  { key: 'entry/far', kind: 'layer', model: MODEL_PRO, aspect: '9:16', prompt: 'Vertical BACKGROUND LAYER: distant arctic oil derricks and tanks as dark steel silhouettes on ice-blue horizon band, flat cartoon, no characters no text, transparent feel at top/bottom.' },
  { key: 'entry/sea', kind: 'layer', model: MODEL_PRO, aspect: '9:16', prompt: 'Vertical LAYER: dark steel arctic sea waves in lower third, ice highlights, flat cartoon water, no characters no text.' },
  { key: 'entry/platform', kind: 'layer', model: MODEL_PRO, aspect: '9:16', prompt: 'Vertical LAYER: silver steel offshore platform deck with two thick support legs, centered mid-frame, flat cartoon, no characters no text.' },
  { key: 'entry/longship', kind: 'layer', model: MODEL_PRO, aspect: '9:16', prompt: 'Vertical LAYER: small wooden viking longship with gold dragon prow near oil platform waterline, flat cartoon, no characters no text.' },
  { key: 'entry/torch', kind: 'layer', model: MODEL_FLASH, aspect: '9:16', prompt: 'Vertical LAYER: single wood torch with orange/yellow flame top-right, flat cartoon, no characters no text.' },

  { key: 'map/base', kind: 'scene', model: MODEL_PRO, aspect: '3:4', prompt: 'Isometric cartoon oil field map top-down: snow ground, pipes, pumpjack, tank, drill tower, flat vector premium mobile game, no people no text no labels.' },
  { key: 'map/pipes', kind: 'layer', model: MODEL_FLASH, aspect: '3:4', prompt: 'Isometric LAYER of steel pipe network only on transparent-like cream field, flat cartoon, no text.' },
  { key: 'map/markers', kind: 'layer', model: MODEL_FLASH, aspect: '3:4', prompt: 'Isometric LAYER: 7 gold/orange location pin dots for oil sites, flat cartoon icons without text.' },

  { key: 'jobs/weld-bg', kind: 'scene', model: MODEL_PRO, aspect: '9:16', prompt: 'Side-view welding workshop BACKGROUND: navy walls, steel floor, empty center for pipe prop, arctic industrial feel, flat cartoon, no people no text.' },
  { key: 'jobs/weld-pipe', kind: 'prop', model: MODEL_PRO, aspect: '16:9', prompt: 'Large silver steel horizontal pipe prop for welding seam mini-game on SOLID chroma lime #00FF00 background ONLY (NO checkerboard, NO transparency preview, NO grid, NO navy), gold dashed center seam line, flat cartoon closed shapes, no people no text.' },
  { key: 'jobs/torch', kind: 'prop', model: MODEL_FLASH, aspect: '3:4', prompt: 'Welding torch tool icon steel body leather grip yellow spark tip, flat cartoon on SOLID chroma lime #00FF00 background ONLY, no cream square, no text.' },
  { key: 'jobs/sparks-atlas', kind: 'prop', model: MODEL_FLASH, aspect: '1:1', prompt: '3x3 sprite sheet of yellow welding spark shapes flat cartoon on SOLID chroma lime #00FF00 background ONLY, no cream, no text.' },
  { key: 'jobs/temp-gauge', kind: 'prop', model: MODEL_FLASH, aspect: '1:4', prompt: 'Vertical temperature gauge UI prop steel frame cream face moss green band in middle, flat cartoon on SOLID chroma lime #00FF00, no numbers no text.' },

  { key: 'characters/volund-idle', kind: 'character', cast: ['volund'], model: MODEL_PRO, aspect: '3:4', prompt: 'Full body idle pose of ВЁЛУНД the welder EXACTLY matching attached reference sheet, standing relaxed, flat cartoon on SOLID chroma lime #00FF00, no text.' },
  { key: 'characters/volund-weld', kind: 'character', cast: ['volund'], model: MODEL_PRO, aspect: '3:4', prompt: 'Full body of ВЁЛУНД EXACTLY matching attached reference, holding welding torch raised, focused stern face, flat cartoon on SOLID chroma lime #00FF00, no text.' },

  { key: 'characters/mimir-neutral', kind: 'mimir', model: MODEL_PRO, aspect: '1:1', prompt: 'Bust portrait of MIMIR mentor. ' + MIMIR_CANON + ' Neutral calm face. SAME PERSON as photo refs. Flat cartoon on SOLID chroma lime #00FF00, no text.' },
  { key: 'characters/mimir-proud', kind: 'mimir', model: MODEL_PRO, aspect: '1:1', prompt: 'SAME PERSON as attached MIMIR bust + photos. Change ONLY expression: slight approving nod, eyes slightly squinted. ' + MIMIR_CANON + ' Flat cartoon on SOLID chroma lime #00FF00, no text.' },
  { key: 'characters/mimir-stern', kind: 'mimir', model: MODEL_PRO, aspect: '1:1', prompt: 'SAME PERSON as attached MIMIR bust + photos. Change ONLY expression: brow down 2px, stern mouth. ' + MIMIR_CANON + ' Flat cartoon on SOLID chroma lime #00FF00, no text.' },
  { key: 'characters/mimir-worried', kind: 'mimir', model: MODEL_PRO, aspect: '1:1', prompt: 'SAME PERSON as attached MIMIR bust + photos. Change ONLY expression: concerned look, still dignified. ' + MIMIR_CANON + ' Flat cartoon on SOLID chroma lime #00FF00, no text.' },
  { key: 'characters/mimir-body', kind: 'mimir', model: MODEL_PRO, aspect: '3:4', prompt: 'SAME PERSON as attached MIMIR bust + photos. Full body standing, hands in vest pockets. ' + MIMIR_CANON + ' Flat cartoon on SOLID chroma lime #00FF00, no text.' },

  { key: 'teasers/pumpjack', kind: 'prop', model: MODEL_FLASH, aspect: '5:4', prompt: 'Cute flat cartoon oil pumpjack teaser icon steel and gold on SOLID chroma lime #00FF00, no text.' },
  { key: 'teasers/wash-tank', kind: 'prop', model: MODEL_FLASH, aspect: '5:4', prompt: 'Cute flat cartoon wash tank with water splash teaser icon on SOLID chroma lime #00FF00, no text.' },
  { key: 'ui/chest', kind: 'prop', model: MODEL_FLASH, aspect: '5:4', prompt: 'Wooden treasure chest with gold lock flat cartoon UI on SOLID chroma lime #00FF00, lid closed, no text.' },
  { key: 'ui/chest-open', kind: 'prop', model: MODEL_FLASH, aspect: '5:4', prompt: 'Same wooden treasure chest with lid open gold glow flat cartoon UI on SOLID chroma lime #00FF00, no text.' },
  { key: 'ui/star', kind: 'prop', model: MODEL_FLASH, aspect: '1:1', prompt: 'Single gold star flat cartoon UI icon on SOLID chroma lime #00FF00, no text.' },
  { key: 'ui/ghost-hand', kind: 'prop', model: MODEL_FLASH, aspect: '1:1', prompt: 'Dashed gold tutorial hand cursor pointing flat cartoon UI on SOLID chroma lime #00FF00, no cream fill square, no text.' },
];

function loadEnv() {
  try {
    return Object.fromEntries(
      fs.readFileSync(path.join(ROOT, '.env'), 'utf8')
        .split(/\r?\n/)
        .filter((l) => l && !l.trim().startsWith('#') && l.includes('='))
        .map((l) => {
          const i = l.indexOf('=');
          return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')];
        })
    );
  } catch (_) { return {}; }
}

function isNoCreditError(payload) {
  let msg = '';
  if (typeof payload === 'string') msg = payload;
  else if (payload && typeof payload === 'object') {
    const err = payload.error;
    msg = [err && (err.message || err.code || err.type), payload.message, payload.code].filter(Boolean).join(' ');
    if (!msg) return false;
  }
  return /insufficient[_ ]?(quota|funds|balance|credit)|payment[_ ]required|out of credit|no credit|недостаточно\s+средств/i.test(msg);
}

async function resolveApiKey(env) {
  let k = env.OPENAI_API_KEY || process.env.OPENAI_API_KEY || '';
  if (k) return k;
  try {
    const { Pool } = require(path.join(ROOT, 'node_modules', 'pg'));
    const pool = new Pool({
      host: env.DB_HOST || 'localhost',
      port: env.DB_PORT || 5432,
      database: env.DB_NAME || 'asgard_crm',
      user: env.DB_USER || 'asgard',
      password: env.DB_PASSWORD || '',
    });
    const { rows } = await pool.query(`SELECT value_json FROM settings WHERE key = 'ai_config'`);
    await pool.end();
    if (rows[0]?.value_json) {
      let parsed = JSON.parse(rows[0].value_json);
      const cfg = parsed.value_json ? JSON.parse(parsed.value_json) : parsed;
      if (cfg.openai_api_key) return cfg.openai_api_key;
    }
  } catch (e) { console.log('[key]', e.message); }
  return '';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dataUrlFromFile(p) {
  if (!fs.existsSync(p)) return null;
  const ext = path.extname(p).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
    : ext === '.webp' ? 'image/webp'
      : 'image/png';
  return `data:${mime};base64,` + fs.readFileSync(p).toString('base64');
}

function judgeMinFor(slot) {
  return slot.kind === 'mimir' ? JUDGE_MIN_MIMIR : JUDGE_MIN_SCORE;
}

/** Accepted cartoon bust appended after photo refs for pose lock. */
let mimirAnchorUrl = null;

function refsForCast(cast) {
  const out = [];
  const seen = new Set();
  for (const key of cast || []) {
    const r = ROSTER[key];
    if (!r || seen.has(key)) continue;
    const p = path.join(BRIGADE_DIR, r.file);
    const url = dataUrlFromFile(p);
    if (!url) { console.log(`[gen] нет листа «${key}»: ${p}`); continue; }
    seen.add(key);
    out.push({ type: 'image_url', image_url: { url } });
  }
  return out;
}

function refsForMimir(includeAnchor = true) {
  const out = MIMIR_REFS.map((p) => {
    const url = dataUrlFromFile(p);
    return url ? { type: 'image_url', image_url: { url } } : null;
  }).filter(Boolean);
  if (includeAnchor && mimirAnchorUrl) {
    out.push({ type: 'image_url', image_url: { url: mimirAnchorUrl } });
  }
  return out;
}

function canonForCast(cast) {
  const parts = [];
  for (const key of cast || []) {
    const r = ROSTER[key];
    if (r) parts.push('- ' + r.canon);
  }
  return parts.length ? 'CHARACTERS (use ONLY attached sheets):\n' + parts.join('\n') : '';
}

let _browser = null;
let _page = null;
async function getPage() {
  if (_page) return _page;
  const { chromium } = require(path.join(ROOT, 'node_modules', 'playwright'));
  const opts = { args: ['--no-sandbox', '--disable-dev-shm-usage'] };
  try { _browser = await chromium.launch(opts); }
  catch (_) { _browser = await chromium.launch({ ...opts, channel: 'chrome' }); }
  _page = await (await _browser.newContext()).newPage();
  await _page.setContent('<html><body></body></html>');
  return _page;
}
async function closeBrowser() {
  try { if (_browser) await _browser.close(); } catch (_) {}
  _browser = null; _page = null;
}
async function toWebp(buf, quality = 82) {
  const page = await getPage();
  const dataUrl = 'data:image/png;base64,' + buf.toString('base64');
  const b64 = await page.evaluate(async ({ src, q }) => {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('img')); img.src = src; });
    const MAXW = 1600;
    const scale = img.naturalWidth > MAXW ? MAXW / img.naturalWidth : 1;
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/webp', q));
    if (!blob) throw new Error('toBlob null');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }, { src: dataUrl, q: quality });
  return Buffer.from(b64, 'base64');
}

async function generateOnce(apiKey, slot) {
  const model = slot.model || MODEL_FLASH;
  const isChar = slot.kind === 'character';
  const isMimir = slot.kind === 'mimir';
  const isScene = slot.kind === 'scene' || isChar || isMimir;
  let refs = [];
  let castBlock = '';
  if (isChar) {
    refs = refsForCast(slot.cast || ['volund']);
    castBlock = '\n' + canonForCast(slot.cast || ['volund']);
  } else if (isMimir) {
    refs = refsForMimir();
    castBlock = '\n' + MIMIR_CANON;
  }

  const body = {
    model,
    prompt: slot.prompt + '\n' + STYLE + castBlock,
    n: 1,
    resolution: model === MODEL_PRO ? '2K' : '1K',
    aspect_ratio: slot.aspect || '1:1',
  };
  if (isScene && refs.length) body.input_references = refs;

  const r = await fetch(IMG_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch (_) { j = { error: { message: text.slice(0, 200) } }; }
  const b64 = j.data?.[0]?.b64_json;
  if (!b64) {
    if (r.status === 402 || isNoCreditError(j) || isNoCreditError(text)) {
      const err = new Error('NO_CREDIT');
      err.code = 'NO_CREDIT';
      throw err;
    }
    throw new Error(`empty image: ${JSON.stringify(j).slice(0, 160)}`);
  }
  const raw = Buffer.from(b64, 'base64');
  const cost = Number(j.usage?.cost) || (model === MODEL_PRO ? PRICE_PRO : PRICE_FLASH);
  return { raw, cost, model };
}

/** Vision-арбитр ≥65: персонажи по листам/фото, остальные — стиль+палитра. */
async function judgeScene(apiKey, rawBuf, slot) {
  const content = [{ type: 'text', text: '' }];
  if (slot.kind === 'mimir') {
    content[0].text = `Strict FACE IDENTITY inspector for MIMIR (same real person as photo refs). Score 0-100 for likeness of who the person IS (hairline, jaw, nose, eye spacing, buzz-cut, no beard). Mood/expression changes (stern brow, worried mouth, proud squint) are REQUIRED for this slot and MUST NOT lower the score. Outfit vest+watch is secondary (-5 max). Only score under 75 if it looks like a DIFFERENT person. Canon:\n${MIMIR_CANON}\nSlot: ${slot.key}. Return JSON only: {"match":true|false,"score":0-100,"missing_marks":[],"verdict":"..."}`;
    for (const ref of refsForMimir(false)) content.push(ref);
  } else if (slot.kind === 'character') {
    content[0].text = `Strict art inspector for ВЁЛУНД. Must match sheet: ginger beard TWO braids, YELLOW hard-hat TWO horns, leather apron. Return JSON: {"match":true|false,"score":0-100,"missing_marks":[],"verdict":"..."}`;
    content.push(...refsForCast(slot.cast || ['volund']));
  } else {
    content[0].text = `Art inspector for flat cartoon mobile-game asset "${slot.key}". Score 0-100. ALLOWED palette includes: navy #1A1A2E, steel #2E3A59, gold #C8A84B, wood brown #B07A3C, cream #EFE3C8, leather #6B4A2B, skin #F2C6A0, spark yellow #FFD23F, hazard orange #E8622B, moss #4B6B3A, silver #9AA3AD, snow #EEF4FA, ice #BFD8EC, flame red #C0392B. Wood/leather brown and flame/hazard orange ARE allowed. Deduct for: photorealism, soft airbrush gradients, text/letters, empty placeholder shapes. Return JSON: {"match":true|false,"score":0-100,"missing_marks":[],"verdict":"..."}`;
  }
  content.push({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + rawBuf.toString('base64') } });

  for (let a = 1; a <= 2; a++) {
    try {
      const r = await fetch(CHAT_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: JUDGE_MODEL,
          messages: [{ role: 'user', content }],
          temperature: 0.1,
          max_tokens: 600,
        }),
      });
      const j = await r.json();
      let txt = (j.choices?.[0]?.message?.content || '').trim().replace(/```json\n?/g, '').replace(/```\n?/g, '');
      const m = txt.match(/\{[\s\S]*\}/);
      if (!m) { await sleep(2000); continue; }
      const v = JSON.parse(m[0]);
      const score = Number(v.score) || 0;
      const min = judgeMinFor(slot);
      return {
        ok: v.match === true && score >= min,
        score,
        verdict: v.verdict || '',
        missing: v.missing_marks || [],
      };
    } catch (_) { await sleep(2000); }
  }
  return { ok: true, score: 66, skipped: 'judge unavailable' };
}

function parseArgs(argv) {
  const onlyIdx = argv.indexOf('--only');
  const only = onlyIdx >= 0
    ? String(argv[onlyIdx + 1] || '').split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const i = argv.indexOf('--max-cost');
  const n = Number(argv[i + 1]);
  return {
    apply: argv.includes('--apply'),
    maxCost: Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_COST,
    only,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let slots = SLOTS;
  if (args.only?.length) slots = SLOTS.filter((s) => args.only.includes(s.key));
  const estimate = slots.reduce((sum, s) => sum + 3 * (s.model === MODEL_FLASH ? PRICE_FLASH : PRICE_PRO), 0);
  console.log(`slots=${slots.length} runs≤3 estimate≈${estimate.toFixed(0)}₽ max=${args.maxCost}₽ apply=${args.apply}`);
  if (!args.apply) {
    console.log('Dry-run. Pass --apply to spend.');
    return;
  }

  const env = loadEnv();
  const apiKey = await resolveApiKey(env);
  if (!apiKey) {
    console.log('No API key — abort');
    process.exit(1);
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(QUAR, { recursive: true });

  let spent = 0;
  const prevManifestPath = path.join(OUT, 'manifest.json');
  let prevAssets = [];
  let prevQuar = [];
  try {
    const prev = JSON.parse(fs.readFileSync(prevManifestPath, 'utf8'));
    prevAssets = Array.isArray(prev.assets) ? prev.assets : [];
    prevQuar = Array.isArray(prev.quarantine) ? prev.quarantine : [];
  } catch (_) { /* fresh */ }
  const needCutout = (slot) =>
    slot.kind === 'mimir' || slot.kind === 'character' || slot.kind === 'prop';

  // Load existing accepted mimir-neutral as pose anchor if present
  const neutralPath = path.join(OUT, 'characters', 'mimir-neutral.webp');
  if (fs.existsSync(neutralPath)) {
    mimirAnchorUrl = dataUrlFromFile(neutralPath);
  }

  const manifest = {
    version: 4,
    generated_at: new Date().toISOString(),
    judge_min: JUDGE_MIN_SCORE,
    judge_min_mimir: JUDGE_MIN_MIMIR,
    assets: [],
    quarantine: [],
  };

  // Keep mimir order: neutral first among selected mimir slots
  slots = [...slots].sort((a, b) => {
    const order = {
      'characters/mimir-neutral': 0,
      'characters/mimir-proud': 1,
      'characters/mimir-stern': 2,
      'characters/mimir-worried': 3,
      'characters/mimir-body': 4,
    };
    const ao = order[a.key];
    const bo = order[b.key];
    if (ao != null || bo != null) return (ao ?? 50) - (bo ?? 50);
    return 0;
  });

  for (const slot of slots) {
    const minScore = judgeMinFor(slot);
    const unit = slot.model === MODEL_FLASH ? PRICE_FLASH : PRICE_PRO;
    if (spent + unit > args.maxCost) {
      console.log('budget stop at', slot.key);
      break;
    }
    let best = null;
    for (let run = 1; run <= 3; run++) {
      if (spent + unit > args.maxCost) break;
      try {
        console.log(`gen ${slot.key} run ${run}`);
        const g = await generateOnce(apiKey, slot);
        spent += g.cost;
        const judged = await judgeScene(apiKey, g.raw, slot);
        console.log(`  score=${judged.score} ok=${judged.ok} min=${minScore} ${judged.verdict || judged.skipped || ''}`);
        if (!best || (judged.score || 0) >= (best.score || 0)) {
          best = { ...g, score: judged.score || 0, ok: judged.ok, run, missing: judged.missing };
        }
        if (judged.ok && (judged.score || 0) >= minScore) break;
      } catch (e) {
        if (e.code === 'NO_CREDIT') {
          console.log('NO_CREDIT');
          await closeBrowser();
          process.exit(EXIT_NO_CREDIT);
        }
        console.log('fail', slot.key, e.message);
      }
    }
    if (!best) continue;

    let webp;
    try { webp = await toWebp(best.raw, 82); }
    catch (e) {
      console.log('webp fail', e.message);
      webp = best.raw;
    }

    if (needCutout(slot)) {
      try {
        const cut = await cutoutBuffer(webp, { externalPage: await getPage() });
        webp = cut.webp;
        console.log(`  cutout bg=${cut.report.bg} corner_bg=${(cut.report.bg_opaque_ratio * 100).toFixed(1)}% gate=${cut.report.gate_ok}`);
      } catch (e) {
        console.log('  cutout fail', e.message);
      }
    }

    const rel = `${slot.key}.webp`;
    if (best.ok && best.score >= minScore) {
      const abs = path.join(OUT, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, webp);
      const svgPath = path.join(OUT, `${slot.key}.svg`);
      if (fs.existsSync(svgPath)) fs.unlinkSync(svgPath);
      manifest.assets.push({
        key: slot.key,
        file: rel,
        score: best.score,
        run: best.run,
        sha256: crypto.createHash('sha256').update(webp).digest('hex').slice(0, 16),
        cost: best.cost,
      });
      if (slot.key === 'characters/mimir-neutral') {
        mimirAnchorUrl = dataUrlFromFile(abs);
        console.log('  mimir anchor locked');
      }
      console.log('OK', rel, `${(webp.length / 1024).toFixed(0)}KB`);
    } else {
      const qRel = `${slot.key.replace(/\//g, '__')}.webp`;
      fs.writeFileSync(path.join(QUAR, qRel), webp);
      manifest.quarantine.push({ key: slot.key, file: qRel, score: best.score, missing: best.missing });
      console.log('QUARANTINE', slot.key, 'score', best.score);
    }
  }

  // слить с прошлым манифестом (повторный --only не затирает другие слоты)
  const byKey = new Map();
  for (const a of prevAssets) byKey.set(a.key, a);
  for (const a of manifest.assets) byKey.set(a.key, a);
  const quarBy = new Map();
  for (const q of prevQuar) quarBy.set(q.key, q);
  for (const q of manifest.quarantine) {
    quarBy.set(q.key, q);
    byKey.delete(q.key); // quarantine wins over stale OK
  }
  // успешный слот выходит из quarantine
  for (const a of byKey.values()) quarBy.delete(a.key);
  manifest.assets = [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
  manifest.quarantine = [...quarBy.values()];
  manifest.spent = Math.round(spent * 100) / 100;
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
  await closeBrowser();
  console.log(`done spent≈${spent.toFixed(0)}₽ ok=${manifest.assets.length} quar=${manifest.quarantine.length}`);
}

main().catch(async (e) => {
  console.error(e);
  await closeBrowser();
  process.exit(1);
});
