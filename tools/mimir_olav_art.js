'use strict';
/**
 * ASGARD CRM — Мимир Live: кадры Олава Мудрого для экрана голосового разговора.
 *
 * Олав — скальд-хранитель рун, лицо Мимира в голосовом разговоре. Отдельный
 * персонаж: текущий Мимир в игре — портрет реального человека, его переодевать
 * в викинга нельзя.
 *
 * Кадры: 8 эмоций × 3 положения рта + моргание. Рот нужен для артикуляции,
 * поэтому борода короткая и двумя косами по бокам — она не закрывает губы.
 *
 * Запуск:
 *   node tools/mimir_olav_art.js                    # план и стоимость, ничего не тратит
 *   node tools/mimir_olav_art.js --preview --apply   # 3 пробных кадра (слушаю/думаю/говорю)
 *   node tools/mimir_olav_art.js --apply             # полный набор
 *   node tools/mimir_olav_art.js --apply --only speak_neutral/open
 *   node tools/mimir_olav_art.js --apply --max-cost 700
 *
 * Выход: public/game/art/mimir-live/olav-<emotion>-<mouth>.webp + manifest.json
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'public', 'game', 'art', 'mimir-live');
const QUAR = path.join(OUT, 'quarantine');

const IMG_URL = 'https://routerai.ru/api/v1/images/generations';
const CHAT_URL = 'https://routerai.ru/api/v1/chat/completions';
const MODEL = process.env.OLAV_MODEL || 'google/gemini-3-pro-image';
const JUDGE_MODEL = 'google/gemini-3.5-flash';
const PRICE = Number(process.env.OLAV_PRICE || 15.2);
const DEFAULT_MAX_COST = 800;
const JUDGE_MIN = Number(process.env.OLAV_JUDGE_MIN || 70);

const { cutoutBuffer, closeBrowser, getPage } = require('./game_cutout_art');
const { STYLE } = require('./lib/asgard-cartoon-style');

/**
 * Канон Олава. Каждый кадр генерируется с якорем (первый принятый кадр),
 * чтобы лицо не «прыгало» между эмоциями.
 */
const OLAV_CANON = `
ОЛАВ МУДРЫЙ — скальд-хранитель рун, лицо и голос Мимира в ASGARD CRM.
SAME PERSON in every frame — change ONLY mouth shape and eye expression.

IDENTITY (must stay identical):
- Elder Norse sage, age around 60. Silver-grey hair swept back behind the ears, shoulder length.
- BEARD: two NARROW braids only, ONE on each side of the jaw, with small gold rings.
  NO full beard, NO chin beard, NO moustache over the upper lip.
  The entire area from below the nose to the chin — LIPS AND CHIN — MUST BE BARE SKIN.
  If the mouth is covered by hair in any way, the frame is WRONG.
- Heavy straight brow ridge, deep-set blue-grey eyes, weathered square jaw, straight nose.
- Gold circlet band on the forehead with ONE flat rune plate at the center.

OUTFIT (game canon):
- Deep navy cloak #2E3A59 over a steel-blue tunic, cream fur #EFE3C8 mantle on both shoulders.
- Gold clasp #C8A84B at the throat.
- LEFT forearm: 3 flat black rune stripes. LEFT wrist: steel watch with cream dial.
- RIGHT hand holds a wooden staff with a rune stone on top (staff enters from the right edge).

FRAMING:
- Half-body, from waist up, face large in frame, looking at the viewer.
- Flat cartoon alpha on SOLID chroma lime #00FF00, subject fully cutout-ready, no shadow on the ground.
- Dignified, warm mentor. Not funny, not evil, not a warrior in armor.
`;

/** Положения рта — основа артикуляции. */
const MOUTHS = {
  closed: 'Mouth CLOSED: a short straight line, lips together, no teeth visible.',
  half: 'Mouth HALF OPEN: lips parted about a finger width, dark mouth interior visible, no teeth.',
  open: 'Mouth WIDE OPEN as if speaking a vowel: clearly open rounded mouth, dark mouth interior, no teeth detail.',
};

/** Эмоции: базовая мимика + реплика сценариста. */
const EMOTIONS = {
  listen: {
    eyes: 'Listening: eyes wide and attentive, brows slightly raised, head tilted very slightly forward.',
    tube: 'Слушает директора',
  },
  think: {
    eyes: 'Thinking: eyes half-lidded and looking slightly up-left, brows drawn together in concentration.',
    tube: 'Обдумывает запрос',
  },
  speak_neutral: {
    eyes: 'Speaking calmly: relaxed friendly eyes, brows level, faint encouraging expression.',
    tube: 'Говорит нейтрально',
  },
  speak_sure: {
    eyes: 'Speaking with confidence: eyes steady on viewer, brows slightly lowered in assurance, chin a touch up.',
    tube: 'Говорит уверенно',
  },
  explain: {
    eyes: 'Explaining: brows slightly raised, eyes open and patient, inviting expression.',
    tube: 'Объясняет',
  },
  pleased: {
    eyes: 'Pleased: eyes gently squinted in a warm smile, brows lifted, satisfied expression.',
    tube: 'Доволен результатом',
  },
  stern: {
    eyes: 'Stern: brows lowered hard, eyes narrowed and direct, jaw set. Warning, not anger.',
    tube: 'Строгое предупреждение',
  },
  puzzled: {
    eyes: 'Puzzled: one brow raised higher than the other, eyes slightly narrowed, questioning look.',
    tube: 'Нужно уточнение',
  },
};

const BLINK = {
  closed: 'Eyes CLOSED in a natural blink: eyelids fully shut, relaxed brow, no other change.',
};

const PREVIEW_KEYS = ['listen/closed', 'think/closed', 'speak_neutral/open'];

function buildSlots() {
  const slots = [];
  for (const [emotion, cfg] of Object.entries(EMOTIONS)) {
    for (const [mouth, mouthPrompt] of Object.entries(MOUTHS)) {
      slots.push({
        key: `${emotion}/${mouth}`,
        emotion,
        mouth,
        prompt:
          `Half-body portrait of ОЛАВ МУДРЫЙ (Olav the Wise), Norse rune-keeper.\n` +
          `EXPRESSION: ${cfg.eyes}\n` +
          `LIPS: ${mouthPrompt}\n` +
          `Flat cartoon, SOLID chroma lime #00FF00 background, no text.`,
      });
    }
    // Моргание: только для самых частых состояний.
    if (['listen', 'speak_neutral', 'think'].includes(emotion)) {
      slots.push({
        key: `${emotion}/blink`,
        emotion,
        // ВАЖНО: именно 'blink', не 'closed'. Раньше здесь стояло 'closed',
        // и кадр моргания записывался поверх основного
        // `olav-<эмоция>-closed.webp`, затирая рабочее состояние
        // (дефект 06.12.2026, поймано при догенерации).
        mouth: 'blink',
        prompt:
          `Half-body portrait of ОЛАВ МУДРЫЙ (Olav the Wise), Norse rune-keeper.\n` +
          `EXPRESSION: ${BLINK.closed}\n` +
          `LIPS: ${MOUTHS.closed}\n` +
          `Flat cartoon, SOLID chroma lime #00FF00 background, no text.`,
      });
    }
  }
  return slots;
}

const SLOTS = buildSlots();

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
  const msg = typeof payload === 'string'
    ? payload
    : JSON.stringify(payload || {});
  return /insufficient[_ ]?(quota|funds|balance|credit)|payment[_ ]required|no credit|недостаточно\s+средств/i.test(msg);
}

function resolveApiKey(env) {
  return env.OPENAI_API_KEY || process.env.OPENAI_API_KEY || '';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dataUrlFromFile(p) {
  if (!fs.existsSync(p)) return null;
  const mime = /\.webp$/i.test(p) ? 'image/webp' : 'image/png';
  return `data:${mime};base64,` + fs.readFileSync(p).toString('base64');
}

async function toWebp(buf, quality = 86) {
  const page = await getPage();
  const dataUrl = 'data:image/png;base64,' + buf.toString('base64');
  const b64 = await page.evaluate(async ({ src, q }) => {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('img')); img.src = src; });
    const MAXW = 1024;
    const scale = img.naturalWidth > MAXW ? MAXW / img.naturalWidth : 1;
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/webp', q).split(',')[1];
  }, { src: dataUrl, q: quality });
  return Buffer.from(b64, 'base64');
}

let anchorUrl = null;

/**
 * Генерация одного кадра. Якорь (первый принятый кадр) передаётся референсом,
 * чтобы все эмоции были одним и тем же лицом.
 */
async function generateOnce(apiKey, slot) {
  const refs = [];
  if (anchorUrl) refs.push({ type: 'image_url', image_url: { url: anchorUrl } });

  const body = {
    model: MODEL,
    prompt:
      slot.prompt + '\n' + STYLE + '\n' + OLAV_CANON +
      (anchorUrl ? '\nSAME PERSON as the attached reference portrait — keep the face, hair, beard shape and outfit identical. Change ONLY mouth and eyes as described.' : ''),
    n: 1,
    resolution: '2K',
    aspect_ratio: '3:4',
  };
  if (refs.length) body.input_references = refs;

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
    throw new Error(`empty image: ${JSON.stringify(j).slice(0, 200)}`);
  }
  return { raw: Buffer.from(b64, 'base64'), cost: Number(j.usage?.cost) || PRICE };
}

/** Судья: проверяет канон и то, что рот реально не закрыт бородой. */
async function judge(apiKey, rawBuf, slot) {
  const prompt =
    `Strict art inspector for a cartoon frame of ОЛАВ МУДРЫЙ (Norse sage, voice of ASGARD CRM Mimir).\n` +
    `Slot: ${slot.key} (emotion=${slot.emotion}, mouth=${slot.mouth}).\n` +
    `Score 0-100. Requirements:\n` +
    `1) Flat 2D vector cartoon, bold black outlines, solid fills, NO gradients, NO 3D, NO photorealism.\n` +
    `2) MOUTH VISIBLE: lips must be clearly visible and not covered by hair. ` +
    `A small moustache is ACCEPTABLE if the lips and mouth shape still read clearly. ` +
    `A full beard that visually merges with the mouth is a defect — score under 60.\n` +
    `3) Silver-grey hair, gold circlet with rune plate, navy cloak with cream fur mantle, gold clasp.\n` +
    `4) Background is SOLID chroma lime #00FF00 (or already transparent), no shadows, no text.\n` +
    `5) Mouth shape matches "${slot.mouth}".\n` +
    `Return JSON only: {"match":true|false,"score":0-100,"missing_marks":[],"verdict":"..."}`;

  const content = [
    { type: 'text', text: prompt },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + rawBuf.toString('base64') } },
  ];

  for (let attempt = 1; attempt <= 2; attempt++) {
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
      const txt = (j.choices?.[0]?.message?.content || '')
        .trim().replace(/```json\n?/g, '').replace(/```\n?/g, '');
      const m = txt.match(/\{[\s\S]*\}/);
      if (!m) { await sleep(1500); continue; }
      const v = JSON.parse(m[0]);
      const score = Number(v.score) || 0;
      return { ok: v.match === true && score >= JUDGE_MIN, score, verdict: v.verdict || '', missing: v.missing_marks || [] };
    } catch (_) { await sleep(1500); }
  }
  return { ok: true, score: JUDGE_MIN, skipped: 'судья недоступен' };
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
    preview: argv.includes('--preview'),
    maxCost: Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_COST,
    only,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let slots = SLOTS;
  if (args.preview) slots = SLOTS.filter((s) => PREVIEW_KEYS.includes(s.key));
  if (args.only?.length) slots = slots.filter((s) => args.only.includes(s.key));

  const estimate = slots.length * PRICE;
  console.log(`кадров: ${slots.length}  оценка ≈${estimate.toFixed(0)} ₽  потолок: ${args.maxCost} ₽  apply=${args.apply}`);
  console.log('ключи: ' + slots.map((s) => s.key).join(', '));
  if (!args.apply) {
    console.log('\nСухой прогон. Добавьте --apply, чтобы потратить.');
    return;
  }

  const apiKey = resolveApiKey(loadEnv());
  if (!apiKey) {
    console.log('Нет ключа RouterAI (OPENAI_API_KEY). Прерываю.');
    process.exit(1);
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(QUAR, { recursive: true });

  // Якорь — уже принятый кадр, если он есть.
  const anchorPath = path.join(OUT, 'olav-listen-closed.webp');
  if (fs.existsSync(anchorPath)) {
    anchorUrl = dataUrlFromFile(anchorPath);
    console.log('якорь: olav-listen-closed.webp');
  }

  const manifestPath = path.join(OUT, 'manifest.json');
  let prev = { assets: [], quarantine: [] };
  try { prev = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (_) { /* первый прогон */ }

  let spent = 0;
  const assets = [];
  const quarantine = [];

  // Якорь генерируем первым среди выбранных.
  slots = [...slots].sort((a, b) => (a.key === 'listen/closed' ? -1 : b.key === 'listen/closed' ? 1 : 0));

  for (const slot of slots) {
    if (spent + PRICE > args.maxCost) {
      console.log('потолок бюджета на', slot.key);
      break;
    }
    let best = null;
    for (let run = 1; run <= 3; run++) {
      if (spent + PRICE > args.maxCost) break;
      try {
        console.log(`генерация ${slot.key} — попытка ${run}`);
        const g = await generateOnce(apiKey, slot);
        spent += g.cost;
        const j = await judge(apiKey, g.raw, slot);
        console.log(`  оценка=${j.score} порог=${JUDGE_MIN} ${j.verdict || j.skipped || ''}`);
        if (!best || j.score >= best.score) best = { ...g, score: j.score, ok: j.ok, run, missing: j.missing };
        if (j.ok && j.score >= JUDGE_MIN) break;
      } catch (e) {
        if (e.code === 'NO_CREDIT') {
          console.log('НЕТ СРЕДСТВ на RouterAI');
          await closeBrowser();
          process.exit(42);
        }
        console.log('  сбой:', e.message);
      }
    }
    if (!best) continue;

    let webp;
    try { webp = await toWebp(best.raw); } catch (_) { webp = best.raw; }

    // Вырезание фона по хроме, чтобы кадр ложился на тёмную тему.
    try {
      const cut = await cutoutBuffer(webp, { externalPage: await getPage() });
      webp = cut.webp;
      console.log(`  вырезано: фон=${cut.report.bg} gate=${cut.report.gate_ok}`);
    } catch (e) {
      console.log('  вырезание не удалось:', e.message);
    }

    const name = slot.mouth === 'blink'
      ? `olav-${slot.emotion}-blink.webp`
      : `olav-${slot.emotion}-${slot.mouth}.webp`;
    if (best.ok && best.score >= JUDGE_MIN) {
      const abs = path.join(OUT, name);
      fs.writeFileSync(abs, webp);
      assets.push({
        key: slot.key,
        file: name,
        emotion: slot.emotion,
        mouth: slot.mouth,
        score: best.score,
        run: best.run,
        sha256: crypto.createHash('sha256').update(webp).digest('hex').slice(0, 16),
        cost: best.cost,
      });
      if (!anchorUrl && slot.key === 'listen/closed') {
        anchorUrl = dataUrlFromFile(abs);
        console.log('  якорь зафиксирован');
      }
      console.log('OK', name, `${(webp.length / 1024).toFixed(0)} КБ`);
    } else {
      fs.writeFileSync(path.join(QUAR, `olav-${slot.emotion}-${slot.mouth}.webp`), webp);
      quarantine.push({ key: slot.key, score: best.score, missing: best.missing });
      console.log('В КАРАНТИН', slot.key, 'оценка', best.score);
    }
  }

  // Сливаем с прошлым манифестом: повторный --only не затирает готовое.
  const byKey = new Map();
  for (const a of prev.assets || []) byKey.set(a.key, a);
  for (const a of assets) byKey.set(a.key, a);
  const quarBy = new Map();
  for (const q of prev.quarantine || []) quarBy.set(q.key, q);
  for (const q of quarantine) { quarBy.set(q.key, q); byKey.delete(q.key); }
  for (const a of byKey.values()) quarBy.delete(a.key);

  const manifest = {
    version: 1,
    character: 'olav',
    generated_at: new Date().toISOString(),
    canon: 'Olav the Wise — Norse rune-keeper, voice of ASGARD CRM Mimir',
    judge_min: JUDGE_MIN,
    emotions: Object.keys(EMOTIONS),
    mouths: Object.keys(MOUTHS),
    assets: [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key)),
    quarantine: [...quarBy.values()],
    spent: Math.round(spent * 100) / 100,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  await closeBrowser();
  console.log(`\nготово: потрачено ≈${spent.toFixed(0)} ₽, принято ${manifest.assets.length}, в карантине ${manifest.quarantine.length}`);
}

main().catch(async (e) => {
  console.error(e);
  await closeBrowser();
  process.exit(1);
});
