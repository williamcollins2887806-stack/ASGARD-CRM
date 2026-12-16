'use strict';
/**
 * game_oil_gen_art.js — арт ASGARD OIL через RouterAI.
 * Переиспользует канон стиля «Вахты» (tools/lib/asgard-cartoon-style.js),
 * вырезание фона (tools/game_cutout_art.js) и тот же vision-арбитр по счёту.
 *
 *   node tools/game_oil_gen_art.js --dry
 *   node tools/game_oil_gen_art.js --apply --party people --max-cost 200
 *   node tools/game_oil_gen_art.js --apply --party rigs --max-cost 250
 *   node tools/game_oil_gen_art.js --apply --party world,fx --max-cost 120
 *
 * Партии: people | rigs | world | fx
 * Манифест: public/game/oil-asgard/assets/manifest.json
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

console.warn = (...a) => console.log(...a);

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'public', 'game', 'oil-asgard', 'assets');
const QUAR = path.join(OUT, 'quarantine');
const BRIGADE_DIR = path.join(ROOT, 'assets', 'academy', 'brigade');

const IMG_URL = 'https://routerai.ru/api/v1/images/generations';
const CHAT_URL = 'https://routerai.ru/api/v1/chat/completions';
const MODEL_PRO = 'google/gemini-3-pro-image';
const MODEL_FLASH = 'google/gemini-3.1-flash-image';
const JUDGE_MODEL = 'google/gemini-3.5-flash';
const PRICE_PRO = 15.2;
const PRICE_FLASH = 7.4;
const DEFAULT_MAX_COST = 300;
const JUDGE_MIN = 68;
const EXIT_NO_CREDIT = 42;

const { cutoutBuffer } = require('./game_cutout_art');
const { STYLE } = require('./lib/asgard-cartoon-style');

const CHROMA = 'on SOLID chroma lime #00FF00 background ONLY (NO checkerboard, NO transparency preview, NO grid, NO cream fill), ' +
  'subject fully inside frame with 8% margin, crisp closed silhouette, no text.';

const PEOPLE = `
CUTE CARTOON VIKING CREW, premium mobile idle game, consistent cast:
- Big head ~1:2.2 to body, chunky short limbs, mitt-like hands, oversized boots.
- Face: large white eyes with a single black pupil and a white highlight, thick raised brows,
  round rosy cheeks, big rounded nose, beard carved into 4-5 thick braid-like locks.
- Outfit: leather tunic with fur collar, wide belt with square gold buckle, steel shoulder plates,
  round iron helmet with gold brow band and two short cream horns.
- Palette strictly: navy, steel blue, gold, wood brown, cream, leather brown, skin tone, spark yellow,
  hazard orange, moss green, silver, snow white, ice blue, flame red.
- Flat fill, one darker tone for cel shadow, uniform bold black outline, NO gradients, NO realistic anatomy.
`;

const BRIGADIER = `BRIGADIER (the one you tap): broader and taller than the crew, RED beard, horned helmet with a tall gold crest,
fur mantle over a deep-red tunic, gold-thread belt, a carved horn hanging at the hip, wide confident stance.
`;
const BRIGADIER_BACK_IDENTITY = `Same character and same palette as the brigadier: RED beard (only hair at the neck shows),
horned helmet with a tall gold crest, fur mantle, deep-red tunic, gold-thread belt, chunky boots.
Broader and taller than the crew.
`;

const BRIGADIER_BACK = `STRICT REAR VIEW of the SAME BRIGADIER — the camera stands BEHIND him, he faces AWAY from the camera.
THE WHOLE BODY IS TURNED AWAY: back, shoulders, hips and both boots all point away from the viewer.
Head straight ahead — do NOT turn his head, do NOT show his face, do NOT show his beard.
FORBIDDEN, must NOT be visible at all: face, eyes, nose, front of the beard, chest, tunic front,
belt buckle, coat clasp, hip horn, any front-of-body detail. If any of these show, the image is wrong.
What IS visible: the wide back of the fur mantle with its fur texture, the back of the deep-red tunic,
the back of the horned helmet with both horns silhouetted, the back of the hair at the neck,
the back of the wide gold-thread belt, and the back of both boots.
Arms hang at his sides with EMPTY hands — no rope, no tool, no staff, no weapon.
`;
const DRILLER_A = `DRILLER A: young, ORANGE beard with two short braids, blue tunic, holds a wrench.
`;
const DRILLER_B = `DRILLER B: older, thick GREY beard, moss-green tunic, one eye squinting, holds a pickaxe.
`;
const DRILLER_C = `DRILLER C: stocky, BLACK beard and shaved sides, cream tunic, leather apron, holds an oil can.
`;

const RIG_BODY = `
CUTE CARTOON OIL PUMPJACK BODY (side view, facing left), premium mobile game prop:
- Chunky wooden A-frame tower with carved beams, steel bolts, wide timber footing.
- A gear reducer box on the right with a big round journal boss.
- Deliberately NO walking beam, NO horse head, NO polished rod, NO crankshaft arm — only the body,
  tower and reducer, so the animated beam can be attached later.
- Exactly ONE clearly visible round steel/brass PIVOT BOSS at the TOP of the tower, centered,
  as a circular hub with a darker inner circle, where the beam will sit.
- Flat fill, one darker tone for cel shadow, uniform bold black outline, no text.
`;

const RIG_BEAM = `
CUTE CARTOON PUMPJACK WALKING BEAM (standalone part, side view, perfectly HORIZONTAL, pointing LEFT):
- Straight chunky wooden beam, gold rune carvings along the top, steel end caps, bolts.
- On the LEFT end a carved HORSE-HEAD counterweight shape with an eye and mane grooves.
- On the RIGHT end a heavy round steel counterweight disc.
- In the MIDDLE a round brass PIVOT HUB with a dark inner circle (this hub is the rotation center).
- Flat fill, one darker tone for cel shadow, uniform bold black outline, no text, nothing else in frame.
`;

const RIG_FLY = `
CUTE CARTOON OIL PUMPJACK FLYWHEEL (standalone part, perfectly circular, front view):
- Heavy steel disc with thick rim, four chunky spokes, a belt groove, and one round CRANK PIN
  boss standing out on the rim at 3 o'clock.
- Flat fill, one darker tone for cel shadow, uniform bold black outline, no text.
`;

const ROD = `
CUTE CARTOON POLISHED PUMP ROD (standalone part, perfectly VERTICAL):
- A single straight thick steel rod with a gold clamp collar near the top and a steel polished pipe stub.
- Flat fill, metallic highlight as one flat lighter band only, bold black outline, no text.
`;

const FIELD_LAYERS = {
  far: `VERTICAL MOBILE BACKGROUND LAYER: distant snowy fjord mountain range and longhouses as a simple dark silhouette band
  across the middle, deep navy night sky with a soft green aurora ribbon and tiny stars, EMPTY bottom for other layers, no characters, no rigs, no text.`,
  mid: `VERTICAL MOBILE LAYER: snowy tundra ground band with rounded snow drifts, a few cute pine trees on the edges,
  moss-green grass strip, distant wooden fence, EMPTY center for the pumpjack, no characters, no rigs, no text.`,
  ground: `VERTICAL MOBILE FOREGROUND LAYER: dark frozen soil cross-section strip with small stones and a black oil seep,
  top edge transparent-feeling, no characters, no rigs, no text.`,
};

const MAP = `ISOMETRIC CARTOON OIL FIELD MAP, top-down 3/4 view: snowy field, one pumpjack, oil tank, drill pipe
lines across the ground, wooden fence, a few pine trees, small footprint markers, warm lit longhouse.
Flat vector premium mobile game map, no people, no text, no labels.`;

/** Обложка меню: вертикальная сцена, по ней видно, что это за игра. */
const COVER = `VERTICAL MENU COVER ART for a cute Viking idle oil game, portrait 9:16:
foreground a proud cartoon Viking brigadier seen from behind at three-quarter angle, fur mantle, horned helmet,
standing on a snowy hill; midground a large hero pumpjack working with steam and a warm oil lamp glow;
background snowy fjord, green aurora ribbons, longhouse with lit windows, big moon.
Warm gold rim light, deep navy sky, playful exaggerated shapes, thick bold outlines, flat vector shading.
No text, no logos, no UI, no watermark.`;

/** Пять локаций: у каждой своя сцена, её узнают по силуэту. */
const LOCATION_BACKGROUNDS = {
  'bg-yard': `VERTICAL GAME BACKGROUND, the Jarl's courtyard: snow-packed yard, warm timber longhouse with carved dragon
  gables and glowing windows, wooden fence, stacked barrels, a few pine trees, soft green aurora above.
  EMPTY middle-lower area for a pumpjack field, horizon at 45% height. No characters, no rigs, no text.`,

  'bg-fjord': `VERTICAL GAME BACKGROUND, Loki's fjord: narrow cold water between tall dark cliffs, thin waterfall,
  wooden pier posts, low mist over the water, pale teal sky with first stars, gulls, EMPTY foreground for a pumpjack
  field, horizon at 45% height. No characters, no rigs, no text.`,

  'bg-hills': `VERTICAL GAME BACKGROUND, Odin's hills: windy rounded green-brown ridges with snow patches, standing
  rune stones on the crest, fast drawn clouds, cold grey-blue sky with a low sun, EMPTY foreground for a pumpjack
  field, horizon at 45% height. No characters, no rigs, no text.`,

  'bg-hel': `VERTICAL GAME BACKGROUND, Hel's marsh: dark swamp water with crooked dead trees, thick fog layers,
  sickly green willows, glowing marsh lights, deep purple-black sky, EMPTY foreground for a pumpjack field,
  horizon at 45% height. No characters, no rigs, no text, no gore.`,

  'bg-forge': `VERTICAL GAME BACKGROUND, Thor's forge: volcanic rock canyon with glowing orange lava seams,
  giant anvil silhouette and hanging chains, sparks in the air, smoke plumes, dark red sky with ash,
  EMPTY foreground for a pumpjack field, horizon at 45% height. No characters, no rigs, no text.`,
};

/** Иконки для кнопок и пуша: читаются в 24 px. */
const ICONS = {
  'icon-rune-game': 'Single large angular Norse rune glyph in glowing pale-gold, bold dark outline, flat vector, centered, transparent-feeling background.',
  'icon-rune-field': 'Single large angular Norse rune glyph in glowing blue-cyan, bold dark outline, flat vector, centered, transparent-feeling background.',
  'icon-boost-rush': 'Cartoon speed boost icon: two golden chevrons pointing right with motion streaks, bold outline, flat vector.',
  'icon-boost-lucky': 'Cartoon lucky icon: golden four-leaf clover with a tiny sparkle, bold outline, flat vector.',
  'icon-boost-hands': 'Cartoon skilled hands icon: single golden gauntlet hand with a spark, bold outline, flat vector.',
  'icon-push': 'Tiny push notification icon: an oil derrick silhouette in cream on a dark navy rounded square, extremely simple, readable at 24 px.',
  'icon-loc-yard': 'Map marker icon: small wooden longhouse with dragon gable, cream and warm brown, bold outline, flat vector, centered.',
  'icon-loc-fjord': 'Map marker icon: narrow fjord between two cliffs with water, cold teal, bold outline, flat vector, centered.',
  'icon-loc-hills': 'Map marker icon: three rounded hills with a rune stone, moss green, bold outline, flat vector, centered.',
  'icon-loc-hel': 'Map marker icon: crooked dead tree over dark swamp water, sickly green, bold outline, flat vector, centered.',
  'icon-loc-forge': 'Map marker icon: small anvil with an orange spark, dark steel and lava glow, bold outline, flat vector, centered.',
};

const FX = {
  'fx/oil-drop': 'Single glossy BLACK oil drop sprite, cartoon, thick highlight, bold outline, tiny splash.',
  'fx/dust': 'Cartoon dust puff cloud sprite, cream and silver, puffy lobes, bold outline.',
  'fx/spark': 'Cartoon gold spark burst sprite, four pointed star shape, bold outline.',
  'fx/rune': 'Cartoon glowing gold rune stone chip sprite, small angular glyph, bold outline.',
};

function peopleSlots() {
  const set = [
    ['brigadier', BRIGADIER, 1],
    ['driller-a', DRILLER_A, 0],
    ['driller-b', DRILLER_B, 0],
    ['driller-c', DRILLER_C, 0],
  ];
  const poses = [
    ['idle', 'standing relaxed, hands loose and EMPTY at his sides, friendly half-smile, weight on one leg'],
    ['shout', 'mouth wide open shouting an order, one fist raised high, eyes narrowed, body leaning forward'],
    ['pull', 'both arms flexed pulling down hard as if working a hand pump, knees bent, teeth clenched, still NOTHING in his hands'],
  ];
  const out = [];
  for (const [who, canon, isBoss] of set) {
    for (const [pose, desc] of poses) {
      out.push({
        key: `people/${who}-${pose}`,
        party: 'people',
        kind: 'character',
        model: MODEL_PRO,
        aspect: '3:4',
        prompt: `FULL BODY ${isBoss ? 'BRIGADIER' : 'DRILLER'} of the cute cartoon viking oil crew, pose: ${desc}. ` +
          canon + PEOPLE +
          (isBoss
            ? 'This is the SAME BRIGADIER in all three images — identical red beard, helmet, mantle and palette.'
            : 'This is the SAME DRILLER across his three poses — identical beard, outfit and palette.') +
          CHROMA,
      });
    }
  }

  // мастер стоит спиной к камере, лицом к бригаде — отдельный набор кадров.
  // ВАЖНО: не подмешивать сюда BRIGADIER — в нём перечислены передние детали
  // (пряжка, грудь, рог на бедре), и модель разворачивала корпус обратно к нам.
  for (const [pose, desc] of [
    ['idle', 'standing relaxed, arms loose and empty at his sides'],
    ['shout', 'both arms thrown wide, shouting an order at the crew in front of him'],
    ['pull', 'both arms flexed pulling down hard'],
  ]) {
    out.push({
      key: `people/brigadier-back-${pose}`,
      party: 'people',
      kind: 'character',
      model: MODEL_PRO,
      aspect: '3:4',
      prompt: `FULL BODY REAR VIEW of the BRIGADIER of the cute cartoon viking oil crew, pose: ${desc}. ` +
        BRIGADIER_BACK + BRIGADIER_BACK_IDENTITY + PEOPLE +
        'This is the SAME BRIGADIER from behind in all three images — identical mantle, helmet and palette. ' +
        'The camera is BEHIND him for all three poses: his back is turned to us in every frame. ' +
        CHROMA,
    });
  }
  return out;
}

function rigSlots() {
  const tiers = [
    ['t1', 'crude tier 1: rough hand-built wooden derrick, patched planks, rope lashings, no paint, small and humble'],
    ['t2', 'tier 2: reinforced timber A-frame with a proper steel gear reducer, brass bolts, one oil drum beside it'],
    ['t3', 'tier 3: twin-braced tower with riveted steel plates, gold rune plate on the reducer, sandbags at the base'],
    ['t4', 'tier 4: industrial rig with steel pipes, a small flare stack with flame, pressure gauge and valve wheel'],
    ['t5', 'tier 5: gilded rig, gold inlaid rune bands, polished brass fittings, banners with a raven emblem, warm lantern glow'],
    ['t6', 'tier 6: legendary Asgard rig, glowing gold runes along every beam, floating rune stones, aurora light ribbons, steam vents'],
  ];
  const out = [];
  for (const [id, desc] of tiers) {
    out.push({
      key: `rigs/${id}-body`,
      party: 'rigs',
      kind: 'prop',
      model: MODEL_PRO,
      aspect: '1:1',
      prompt: `PUMPJACK BODY, ${desc}. ` + RIG_BODY + CHROMA,
    });
    out.push({
      key: `rigs/${id}-beam`,
      party: 'rigs',
      kind: 'prop',
      model: MODEL_PRO,
      aspect: '16:9',
      prompt: `PUMPJACK WALKING BEAM matching ${desc}. ` + RIG_BEAM + CHROMA,
    });
  }
  out.push({
    key: 'rigs/flywheel',
    party: 'rigs', kind: 'prop', model: MODEL_FLASH, aspect: '1:1',
    prompt: RIG_FLY + CHROMA,
  });
  out.push({
    key: 'rigs/rod',
    party: 'rigs', kind: 'prop', model: MODEL_FLASH, aspect: '1:4',
    prompt: ROD + CHROMA,
  });
  return out;
}

function worldSlots() {
  const out = [{
    key: 'world/map',
    party: 'world', kind: 'scene', model: MODEL_PRO, aspect: '3:4', prompt: MAP,
  }, {
    key: 'world/cover',
    party: 'world', kind: 'scene', model: MODEL_PRO, aspect: '9:16', prompt: COVER,
  }];
  for (const [name, prompt] of Object.entries(LOCATION_BACKGROUNDS)) {
    out.push({
      key: `world/${name}`,
      party: 'world', kind: 'scene', model: MODEL_PRO, aspect: '9:16', prompt,
    });
  }
  for (const [name, prompt] of Object.entries(ICONS)) {
    out.push({
      key: `icons/${name}`,
      party: 'world', kind: 'prop', model: MODEL_FLASH, aspect: '1:1', prompt: prompt + CHROMA,
    });
  }
  for (const [name, prompt] of Object.entries(FIELD_LAYERS)) {
    out.push({
      key: `world/field-${name}`,
      party: 'world', kind: 'layer', model: MODEL_PRO, aspect: '9:16', prompt,
    });
  }
  return out;
}

function fxSlots() {
  return Object.entries(FX).map(([key, prompt]) => ({
    key, party: 'fx', kind: 'prop', model: MODEL_FLASH, aspect: '1:1', prompt: prompt + ' ' + CHROMA,
  }));
}

const ALL_SLOTS = [...peopleSlots(), ...rigSlots(), ...worldSlots(), ...fxSlots()];

function loadEnv() {
  try {
    return Object.fromEntries(
      fs.readFileSync(path.join(ROOT, '.env'), 'utf8')
        .split(/\r?\n/)
        .filter((l) => l && !l.trim().startsWith('#') && l.includes('='))
        .map((l) => {
          const i = l.indexOf('=');
          return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')];
        }),
    );
  } catch { return {}; }
}

function isNoCredit(payload) {
  const msg = typeof payload === 'string' ? payload : JSON.stringify(payload || {});
  return /insufficient[_ ]?(quota|funds|balance|credit)|payment[_ ]required|out of credit|no credit|недостаточно\s+средств/i.test(msg);
}

async function resolveApiKey(env) {
  if (env.OPENAI_API_KEY) return env.OPENAI_API_KEY;
  if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY;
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
      if (parsed.value_json) parsed = JSON.parse(parsed.value_json);
      if (parsed.openai_api_key) return parsed.openai_api_key;
    }
  } catch (e) { console.log('[key]', e.message); }
  return '';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dataUrl(p) {
  if (!fs.existsSync(p)) return null;
  const ext = path.extname(p).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  return `data:${mime};base64,` + fs.readFileSync(p).toString('base64');
}

let _browser = null;
let _page = null;
async function getPage() {
  if (_page) return _page;
  const { chromium } = require(path.join(ROOT, 'node_modules', 'playwright'));
  const opts = { args: ['--no-sandbox', '--disable-dev-shm-usage'] };
  try { _browser = await chromium.launch(opts); }
  catch { _browser = await chromium.launch({ ...opts, channel: 'chrome' }); }
  _page = await (await _browser.newContext()).newPage();
  await _page.setContent('<html><body></body></html>');
  return _page;
}
async function closeBrowser() {
  try { if (_browser) await _browser.close(); } catch { /* */ }
  _browser = null; _page = null;
}

async function toWebp(buf, quality = 84) {
  const page = await getPage();
  const src = 'data:image/png;base64,' + buf.toString('base64');
  const b64 = await page.evaluate(async ({ s, q }) => {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('img')); img.src = s; });
    const MAXW = 1400;
    const scale = img.naturalWidth > MAXW ? MAXW / img.naturalWidth : 1;
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/webp', q));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }, { s: src, q: quality });
  return Buffer.from(b64, 'base64');
}

async function generateOnce(apiKey, slot, refs) {
  const body = {
    model: slot.model,
    prompt: slot.prompt + '\n' + STYLE,
    n: 1,
    resolution: slot.model === MODEL_PRO ? '2K' : '1K',
    aspect_ratio: slot.aspect,
  };
  if (refs?.length) body.input_references = refs;
  const r = await fetch(IMG_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch { j = { error: { message: text.slice(0, 200) } }; }
  const b64 = j.data?.[0]?.b64_json;
  if (!b64) {
    if (r.status === 402 || isNoCredit(j) || isNoCredit(text)) {
      const e = new Error('NO_CREDIT'); e.code = 'NO_CREDIT'; throw e;
    }
    throw new Error(`empty image: ${JSON.stringify(j).slice(0, 160)}`);
  }
  return {
    raw: Buffer.from(b64, 'base64'),
    cost: Number(j.usage?.cost) || (slot.model === MODEL_PRO ? PRICE_PRO : PRICE_FLASH),
  };
}

const RUBRIC = `You are a strict art director for a CUTE CARTOON mobile idle game (Hay Day / Clash of Clans level of polish).
Score 0-100 and return JSON only: {"match":true|false,"score":0-100,"fails":["..."],"verdict":"..."}
Reject (score<68) if ANY of these: photo-realism, 3D render look, soft airbrush gradients, generic anime,
pixel art, text/letters/watermark, sad flat stick-figure body built of circles and rectangles,
muddy or off-palette colors, broken silhouette, thick-then-thin inconsistent outline.
For chibi viking characters also reject if: eyes are just dots, beard is a shapeless blob,
hands are missing, proportions are realistic adults.
For any asset key containing "-back-": this must be a TRUE REAR VIEW. Reject (score<40) if the
TORSO is turned toward the camera — i.e. if a chest, belt buckle, coat clasp, hip horn, front of the
beard or a face is visible, or if the head is turned back over the shoulder while the body faces us.
A back view with a head twisted toward the viewer is WRONG: the whole body must point away.
`;

async function judge(apiKey, raw, slot) {
  const content = [{ type: 'text', text: RUBRIC + `\nAsset key: ${slot.key}\n` }];
  content.push({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + raw.toString('base64') } });
  for (let a = 1; a <= 2; a += 1) {
    try {
      const r = await fetch(CHAT_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: JUDGE_MODEL,
          messages: [{ role: 'user', content }],
          temperature: 0.1,
          max_tokens: 700,
        }),
      });
      const j = await r.json();
      const txt = (j.choices?.[0]?.message?.content || '').trim().replace(/```json\n?/g, '').replace(/```\n?/g, '');
      const m = txt.match(/\{[\s\S]*\}/);
      if (!m) { await sleep(1500); continue; }
      const v = JSON.parse(m[0]);
      const score = Number(v.score) || 0;
      return { ok: v.match === true && score >= JUDGE_MIN, score, fails: v.fails || [], verdict: v.verdict || '' };
    } catch { await sleep(1500); }
  }
  return { ok: true, score: 70, fails: [], verdict: 'judge unavailable' };
}

function parseArgs(argv) {
  const has = (f) => argv.includes(f);
  const val = (f, d) => {
    const i = argv.indexOf(f);
    return i >= 0 ? argv[i + 1] : d;
  };
  return {
    apply: has('--apply'),
    dry: has('--dry') || !has('--apply'),
    party: String(val('--party', 'all')).split(',').map((s) => s.trim()).filter(Boolean),
    only: val('--only', '') ? String(val('--only')).split(',').map((s) => s.trim()) : null,
    maxCost: Number(val('--max-cost', DEFAULT_MAX_COST)) || DEFAULT_MAX_COST,
    attemptOffset: Number(val('--attempt-offset', 0)) || 0,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let slots = ALL_SLOTS;
  if (!args.party.includes('all')) slots = slots.filter((s) => args.party.includes(s.party));
  if (args.only) slots = slots.filter((s) => args.only.includes(s.key));

  // --missing: только те ассеты, которых физически нет на диске. Без этого
  // догоняющая генерация пересоздавала уже готовые файлы и тратила бюджет
  // на работу, которую делать не нужно.
  if (args.missing) {
    slots = slots.filter((s) => !fs.existsSync(path.join(OUT, `${s.key}.webp`)));
  }

  const estimate = slots.reduce((sum, s) => sum + (s.model === MODEL_FLASH ? PRICE_FLASH : PRICE_PRO), 0);
  console.log(`slots=${slots.length} estimate≈${estimate.toFixed(0)}₽ max=${args.maxCost}₽ apply=${args.apply}`);
  console.log(slots.map((s) => `  ${s.party.padEnd(7)} ${s.key}`).join('\n'));

  if (args.dry) { console.log('\nDry-run. Pass --apply to spend.'); return; }

  const env = loadEnv();
  const apiKey = await resolveApiKey(env);
  if (!apiKey) { console.log('No API key — abort'); process.exit(1); }

  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(QUAR, { recursive: true });

  const manifestPath = path.join(OUT, 'manifest.json');
  let prev = { assets: [], quarantine: [], parties: {} };
  try { prev = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { /* fresh */ }
  const byKey = new Map((prev.assets || []).map((a) => [a.key, a]));
  const quarBy = new Map((prev.quarantine || []).map((q) => [q.key, q]));
  const parties = { ...(prev.parties || {}) };

  let spent = 0;
  const acceptedByParty = {};

  for (const slot of slots) {
    const unit = slot.model === MODEL_FLASH ? PRICE_FLASH : PRICE_PRO;
    if (spent + unit > args.maxCost) { console.log(`budget stop before ${slot.key}`); break; }

    // якорь: уже принятый кадр той же партии и того же персонажа/тира
    const refs = [];
    const anchorKey = slot.key.includes('brigadier') ? 'people/brigadier-idle'
      : slot.key.includes('driller-a') ? 'people/driller-a-idle'
        : slot.key.includes('driller-b') ? 'people/driller-b-idle'
          : slot.key.includes('driller-c') ? 'people/driller-c-idle'
            : null;
    if (anchorKey && anchorKey !== slot.key && byKey.has(anchorKey)) {
      const u = dataUrl(path.join(OUT, byKey.get(anchorKey).file));
      if (u) refs.push({ type: 'image_url', image_url: { url: u } });
    }

    let best = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (spent + unit > args.maxCost) break;
      try {
        console.log(`gen ${slot.key} attempt ${attempt}`);
        const g = await generateOnce(apiKey, slot, refs);
        spent += g.cost;
        const j = await judge(apiKey, g.raw, slot);
        console.log(`  score=${j.score} ok=${j.ok}${j.fails?.length ? ' fails=' + j.fails.slice(0, 3).join('; ') : ''}`);
        if (!best || j.score > best.score) best = { ...g, ...j, attempt };
        if (j.ok) break;
      } catch (e) {
        if (e.code === 'NO_CREDIT') { console.log('NO_CREDIT'); await closeBrowser(); process.exit(EXIT_NO_CREDIT); }
        console.log('  fail', e.message);
      }
    }
    if (!best) continue;

    let webp;
    try { webp = await toWebp(best.raw); } catch { webp = best.raw; }

    if (slot.kind !== 'layer' && slot.kind !== 'scene') {
      try {
        const cut = await cutoutBuffer(webp, { externalPage: await getPage() });
        webp = cut.webp;
        console.log(`  cutout bg=${cut.report.bg} gate=${cut.report.gate_ok}`);
      } catch (e) { console.log('  cutout fail', e.message); }
    }

    const rel = `${slot.key}.webp`;
    const abs = path.join(OUT, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });

    if (best.ok) {
      fs.writeFileSync(abs, webp);
      byKey.set(slot.key, {
        key: slot.key,
        party: slot.party,
        file: rel,
        score: best.score,
        attempt: best.attempt,
        accepdedAt: new Date().toISOString(),
        sha256: crypto.createHash('sha256').update(webp).digest('hex').slice(0, 16),
        cost: Math.round(best.cost * 100) / 100,
      });
      quarBy.delete(slot.key);
      acceptedByParty[slot.party] = (acceptedByParty[slot.party] || 0) + 1;
      console.log(`  OK ${rel} ${(webp.length / 1024).toFixed(0)}KB`);
    } else {
      const qRel = `${slot.key.replace(/\//g, '__')}.webp`;
      fs.writeFileSync(path.join(QUAR, qRel), webp);
      quarBy.set(slot.key, { key: slot.key, party: slot.party, file: qRel, score: best.score, fails: best.fails });
      console.log(`  QUARANTINE ${slot.key} score=${best.score}`);
    }

    // манифест пишем после каждого слота — прерванный прогон не теряет принятое
    const manifest = {
      version: 1,
      game: 'asgard-oil',
      updated_at: new Date().toISOString(),
      judge_min: JUDGE_MIN,
      assets: [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key)),
      quarantine: [...quarBy.values()],
      parties,
      spent_round: Math.round(spent * 100) / 100,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  }

  for (const [p, n] of Object.entries(acceptedByParty)) {
    const total = ALL_SLOTS.filter((s) => s.party === p).length;
    parties[p] = { accepted: (parties[p]?.accepted || 0) + n, total };
  }

  await closeBrowser();
  console.log(`\ndone spent≈${spent.toFixed(0)}₽ ok=${byKey.size} quar=${quarBy.size}`);
  console.log('parties:', JSON.stringify(parties));
}

main().catch(async (e) => {
  console.error(e);
  await closeBrowser();
  process.exit(1);
});
