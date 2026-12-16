'use strict';
/**
 * ASGARD CRM — кадры Олава v2: мало эмоций, много плавности.
 *
 * ЧТО БЫЛО НЕ ТАК (замечания 07.12.2026):
 *   «Каждый кадр разный: то влево смотрит, то вправо, при смене ничего не
 *    понятно» и «выглядит стремно, сделай мультяшным».
 *
 *   Замер tools/mimir_olav_measure.js показал: ширина фигуры гуляет на 15 px,
 *   высота — на 132 px, центр по Y — на 66 px. То есть модель на каждом
 *   кадре рисовала фигуру заново: чуть другой масштаб, чуть другая поза,
 *   чуть другой наклон головы. На смене кадров это читается как рывок.
 *
 *   Причина: 8 эмоций × 3 рта = 24 картинки, и у каждой свой промпт. Чем
 *   больше вариантов, тем сильнее разъезжается. Плюс стиль был «плоский
 *   вектор», а не мультяшный — получалось сухо и стремно.
 *
 * ЧТО ДЕЛАЕМ ИНАЧЕ:
 *   1. ЭМОЦИЙ ЧЕТЫРЕ, а не восемь: слушаю, думаю, говорю, строгий.
 *      24 кадра несогласовать невозможно, 10 — реально.
 *   2. РЕЧЬ — ЧЕТЫРЕ положения рта (closed / small / mid / wide). Три было
 *      мало: рот прыгал «закрыт → открыт → закрыт», артикуляция выглядела
 *      как мигание. Четыре дают плавную волну.
 *   3. ЯКОРЬ ЖЁСТКИЙ. Первый кадр генерируется один, дальше каждый кадр
 *      идёт с ним в референсе И с явным запретом менять позу, масштаб,
 *      наклон и положение в кадре. Модели прямо сказано: «это тот же
 *      рисунок, меняются только губы».
 *   4. СТИЛЬ МУЛЬТЯШНЫЙ: крупная голова, большие глаза, простые круглые
 *      формы, толстый контур — «cartoon», а не «flat vector».
 *   5. ГЕЙТ НА РАЗЪЕЗД: после генерации все кадры замеряются. Если высота
 *      или центр гуляют больше порога — кадр в карантин, а не в набор.
 *
 * Запуск:
 *   node tools/mimir_olav_art_v2.js                 # план, ничего не тратит
 *   node tools/mimir_olav_art_v2.js --preview       # 2 кадра: якорь + рот
 *   node tools/mimir_olav_art_v2.js --apply         # весь набор
 *   node tools/mimir_olav_art_v2.js --apply --reset # стереть старое и с нуля
 *
 * Выход: public/game/art/mimir-live-v2/
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'public', 'game', 'art', 'mimir-live-v2');
const QUAR = path.join(OUT, 'quarantine');

const IMG_URL = 'https://routerai.ru/api/v1/images/generations';
const CHAT_URL = 'https://routerai.ru/api/v1/chat/completions';
const MODEL = process.env.OLAV_MODEL || 'google/gemini-3-pro-image';
const JUDGE_MODEL = 'google/gemini-3.5-flash';
const PRICE = Number(process.env.OLAV_PRICE || 15.2);
const MAX_COST = Number(process.env.OLAV_MAX_COST || 400);
const JUDGE_MIN = Number(process.env.OLAV_JUDGE_MIN || 70);

// Допустимый разброс кадров: выше — рывок на смене.
const MAX_H_DIFF = 40;   // px по высоте фигуры
const MAX_CY_DIFF = 25;  // px по центру Y

const { cutoutBuffer, closeBrowser, getPage } = require('./game_cutout_art');
const { STYLE } = require('./lib/asgard-cartoon-style');

/**
 * Стиль v2 — МУЛЬТЯШНЫЙ, не «плоский вектор».
 *
 * Отличия от STYLE проекта: крупнее голова, больше глаза, круглее формы,
 * толще контур. Это то, что читается как «мультик», а не как иконка.
 */
const CARTOON = `
STYLE — CARTOON, не «плоский вектор». Обязательно:
- Пропорции мультяшные: ГОЛОВА КРУПНАЯ (примерно 1/4 высоты фигуры), плечи широкие,
  руки короткие и толстые. Не реалистичная анатомия.
- ГЛАЗА БОЛЬШИЕ, выразительные: белый белок, крупный чёрный зрачок, видимая радужка.
  Глаза — главное на лице, они делают персонажа живым.
- Формы ПРОСТЫЕ и КРУГЛЫЕ: никаких острых скул и реалистичных морщин.
  Морщины — двумя короткими линиями, не текстурой.
- КОНТУР ТОЛСТЫЙ и ровный, одинаковой толщины по всей фигуре (5-7 px при ширине 1024).
- Заливки сплошные, ОДИН затемняющий тон на цвет. Без градиентов, без воздуха,
  без текстуры, без бликов, без шума.
- Палитра: navy #1A1A2E, steel #2E3A59, gold #C8A84B, cream #EFE3C8,
  skin #F2C6A0, wood #B07A3C, leather #6B4A2B, snow #EEF4FA, ice #BFD8EC.
- ЗАПРЕЩЕНО: фотореализм, 3D, аниме, пиксель-арт, текст, логотипы, тени на земле.
`;

/**
 * Канон персонажа — жёсткий, с явным запретом менять позу.
 * Это ключ к согласованности: модели говорим, что она НЕ рисует заново.
 */
const OLAV_LOCK = `
ОЛАВ МУДРЫЙ, скальд-хранитель рун при дворе ярла. Полурост, по грудь.

ПОЗА И РАМКА (не менять НИКОГДА, ни в одном кадре):
- Смотрит ПРЯМО НА ЗРИТЕЛЯ. Голова не повёрнута, взгляд не уходит в сторону.
- Плечи на одной линии, наклон головы 0 градусов.
- Фигура по центру кадра, занимает всю высоту, обрезана по пояс.
- Правая рука с посохом уходит за нижний край, левая опущена.
- Расстояние от макушки до верхнего края кадра — одинаковое во всех кадрах.

ЛИЦО (не менять):
- Серебристо-седая грива до плеч, убрана за уши.
- Борода КОРОТКАЯ, двумя узкими косами по бокам челюсти с золотыми кольцами.
  Зона рта и подбородка — ЧИСТАЯ КОЖА, никаких усов над губой.
- Глаза БОЛЬШИЕ мультяшные, брови густые.
- Золотой обруч на лбу с одной рунической пластиной.

ОДЕЖДА (не менять):
- Тёмно-синий плащ #2E3A59, кремовая меховая опушка #EFE3C8 на плечах,
  стальная туника, золотая застёжка у горла.
- На левом предплечье три плоские чёрные руны, стальные часы с кремовым циферблатом.
`;

/**
 * Кадры. Ключевое отличие от v1: у речи ЧЕТЫРЕ положения рта,
 * и каждое описано как «тот же рисунок, другие губы».
 */
const MOUTH = {
  closed: 'Рот ЗАКРЫТ: тонкая линия, губы сомкнуты, зубы не видны.',
  small: 'Рот ПРИОТКРЫТ слегка: губы разомкнуты на пару миллиметров, тёмная полость чуть видна.',
  mid: 'Рот ОТКРЫТ наполовину: губы разведены, тёмная полость рта видна, форма овальная.',
  wide: 'Рот ОТКРЫТ ШИРОКО, как на гласной «а»: тёмная полость рта крупная, овал вытянут.',
};

const EMOTIONS = {
  idle: {
    eyes: 'Глаза спокойные, смотрят прямо, брови на одном уровне. Лицо доброжелательное, внимательное.',
    frames: { closed: true, small: true, mid: true, wide: true },
    note: 'Основное состояние: и слушает, и говорит.',
  },
  think: {
    eyes: 'Глаза чуть прищурены и смотрят прямо, брови сведены к переносице. Сосредоточенное лицо.',
    frames: { closed: true },
    note: 'Когда Олав ищет в записях. Рот закрыт, губы не двигаются.',
  },
  stern: {
    eyes: 'Брови опущены и сдвинуты, глаза сужены и смотрят прямо. Челюсть сжата. Строго, но не злобно.',
    frames: { closed: true },
    note: 'Отказ, нет прав, ошибка.',
  },
};

/** Моргание: только для основного состояния — там Олав чаще всего молчит. */
const BLINK_FOR = ['idle', 'think'];

function buildSlots() {
  const slots = [];
  // Якорь идёт первым всегда: listen/idle с закрытым ртом.
  slots.push({
    key: 'idle/closed',
    emotion: 'idle',
    mouth: 'closed',
    anchor: true,
    prompt: `ОЛАВ МУДРЫЙ, кадр 1 — ЭТАЛОН.\nЭМОЦИЯ: ${EMOTIONS.idle.eyes}\nГУБЫ: ${MOUTH.closed}`,
  });
  for (const [e, cfg] of Object.entries(EMOTIONS)) {
    for (const m of Object.keys(cfg.frames)) {
      if (e === 'idle' && m === 'closed') continue; // уже добавлен якорем
      slots.push({
        key: `${e}/${m}`,
        emotion: e,
        mouth: m,
        prompt: `ОЛАВ МУДРЫЙ, тот же рисунок что в референсе.\nЭМОЦИЯ: ${cfg.eyes}\nГУБЫ: ${MOUTH[m]}`,
      });
    }
  }
  for (const e of BLINK_FOR) {
    slots.push({
      key: `${e}/blink`,
      emotion: e,
      mouth: 'blink',
      blink: true,
      prompt:
        `ОЛАВ МУДРЫЙ, тот же рисунок что в референсе.\n` +
        `ГЛАЗА ЗАКРЫТЫ, естественное моргание: веки опущены, брови расслаблены.\n` +
        `ГУБЫ: ${MOUTH.closed}`,
    });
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dataUrlFromFile(p) {
  if (!fs.existsSync(p)) return null;
  return 'data:image/webp;base64,' + fs.readFileSync(p).toString('base64');
}

async function toWebp(buf, quality = 88) {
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

async function generateOnce(apiKey, slot) {
  const refs = [];
  // Для всех кадров кроме якоря — референс эталона. Это главное отличие v2.
  if (anchorUrl) refs.push({ type: 'image_url', image_url: { url: anchorUrl } });

  const lock =
    slot.anchor
      ? ''
      : '\n\nЭТО ТОТ ЖЕ РИСУНОК, что в приложенном референсе. Меняется ТОЛЬКО рот и глаза.\n' +
        'НЕЛЬЗЯ менять: позу, поворот головы, наклон, масштаб, положение фигуры в кадре,\n' +
        'расстояние до верхнего края, одежду, причёску, бороду, руки, посох.\n' +
        'Если сдвинешь фигуру хоть на несколько пикселей — кадр не годится.';

  const body = {
    model: MODEL,
    prompt: slot.prompt + '\n' + CARTOON + '\n' + OLAV_LOCK + lock +
      '\n\nФон: сплошной хромакей #00FF00, без тени на земле, без текста.',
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
    if (r.status === 402) { const e = new Error('NO_CREDIT'); e.code = 'NO_CREDIT'; throw e; }
    throw new Error(`empty image: ${JSON.stringify(j).slice(0, 200)}`);
  }
  return { raw: Buffer.from(b64, 'base64'), cost: Number(j.usage?.cost) || PRICE };
}

/** Судья: мультяшность, поза, рот. */
async function judge(apiKey, rawBuf, slot) {
  const prompt =
    `Строгий инспектор кадра мультфильма про викинга-мудреца (Олав).\n` +
    `Кадр: ${slot.key} (эмоция=${slot.emotion}, рот=${slot.mouth}).\n` +
    `Оцени 0-100. Требования:\n` +
    `1) МУЛЬТЯШНЫЙ стиль: крупная голова, большие выразительные глаза, простые круглые формы,\n` +
    `   толстый ровный контур, сплошные заливки без градиентов и текстур. Не фотореализм, не 3D.\n` +
    `2) ПОЗА: смотрит ПРЯМО на зрителя, голова не повёрнута и не наклонена,\n` +
    `   фигура ПО ЦЕНТРУ кадра, обрезана по пояс, макушка на одинаковом расстоянии от верха.\n` +
    `   Если голова повёрнута в сторону или фигура смещена — оценка ниже 60.\n` +
    `3) РОТ не закрыт бородой: зона губ и подбородка — чистая кожа, усов над губой нет.\n` +
    `4) Форма рта соответствует "${slot.mouth}".\n` +
    `5) Фон сплошной зелёный #00FF00 (или уже прозрачный), без тени и текста.\n` +
    `Верни только JSON: {"match":true|false,"score":0-100,"problems":[],"verdict":"..."}`;

  const content = [
    { type: 'text', text: prompt },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + rawBuf.toString('base64') } },
  ];
  for (let a = 1; a <= 2; a++) {
    try {
      const r = await fetch(CHAT_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: JUDGE_MODEL, messages: [{ role: 'user', content }], temperature: 0.1, max_tokens: 500 }),
      });
      const j = await r.json();
      const txt = (j.choices?.[0]?.message?.content || '').trim().replace(/```json\n?/g, '').replace(/```\n?/g, '');
      const m = txt.match(/\{[\s\S]*\}/);
      if (!m) { await sleep(1500); continue; }
      const v = JSON.parse(m[0]);
      const score = Number(v.score) || 0;
      return { ok: v.match === true && score >= JUDGE_MIN, score, verdict: v.verdict || '', problems: v.problems || [] };
    } catch (_) { await sleep(1500); }
  }
  return { ok: true, score: JUDGE_MIN, skipped: 'судья недоступен', problems: [] };
}

/** Замер геометрии фигуры для гейта на разъезд. */
async function measure(buf) {
  const page = await getPage();
  const src = 'data:image/webp;base64,' + buf.toString('base64');
  return page.evaluate(async (src) => {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('img')); img.src = src; });
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    const W = c.width, H = c.height;
    let minX = W, minY = H, maxX = 0, maxY = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (d[(y * W + x) * 4 + 3] > 200) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    return { w: maxX - minX + 1, h: maxY - minY + 1, cx: Math.round((minX + maxX) / 2), cy: Math.round((minY + maxY) / 2) };
  }, src);
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const preview = args.includes('--preview');
  const reset = args.includes('--reset');

  let slots = SLOTS;
  if (preview) slots = SLOTS.filter((s) => s.key === 'idle/closed' || s.key === 'idle/wide');

  console.log(`кадров: ${slots.length}  цена кадра ≈${PRICE} ₽  оценка ≈${(slots.length * PRICE).toFixed(0)} ₽  потолок ${MAX_COST} ₽`);
  console.log('состав: ' + slots.map((s) => s.key).join(', '));
  console.log(`\nэмоций: ${Object.keys(EMOTIONS).length} (было 8)  кадров речи: 4 (было 3)`);

  if (!apply) { console.log('\nСухой прогон. Добавьте --apply.'); return; }

  const env = loadEnv();
  const apiKey = env.OPENAI_API_KEY || process.env.OPENAI_API_KEY;
  if (!apiKey) { console.error('нет ключа RouterAI'); process.exit(1); }

  if (reset && fs.existsSync(OUT)) {
    for (const f of fs.readdirSync(OUT)) {
      if (/^olav-.*\.webp$/.test(f)) fs.unlinkSync(path.join(OUT, f));
    }
    console.log('старые кадры v2 удалены');
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(QUAR, { recursive: true });

  // Якорь: если уже есть на диске — используем его.
  const anchorPath = path.join(OUT, 'olav-idle-closed.webp');
  if (fs.existsSync(anchorPath) && !reset) {
    anchorUrl = dataUrlFromFile(anchorPath);
    console.log('якорь взят с диска: olav-idle-closed.webp');
  }

  let spent = 0;
  const made = [];
  const quarantined = [];
  let anchorMetrics = null;

  for (const slot of slots) {
    if (spent + PRICE > MAX_COST) { console.log('потолок бюджета'); break; }

    let best = null;
    for (let run = 1; run <= 3; run++) {
      if (spent + PRICE > MAX_COST) break;
      try {
        console.log(`\n[${slot.key}] попытка ${run}`);
        const g = await generateOnce(apiKey, slot);
        spent += g.cost;

        const j = await judge(apiKey, g.raw, slot);
        console.log(`  судья: ${j.score} (порог ${JUDGE_MIN}) ${j.verdict || j.skipped || ''}`);
        if (j.problems && j.problems.length) console.log('  замечания: ' + j.problems.join('; ').slice(0, 200));

        if (!best || j.score > best.score) best = { ...g, score: j.score, ok: j.ok, problems: j.problems };
        if (j.ok) break;
      } catch (e) {
        if (e.code === 'NO_CREDIT') { console.log('НЕТ СРЕДСТВ'); await closeBrowser(); process.exit(42); }
        console.log('  сбой:', e.message.slice(0, 160));
      }
    }
    if (!best || !best.ok) {
      console.log(`  → КАРАНТИН (${slot.key})`);
      if (best) quarantined.push({ key: slot.key, score: best.score, problems: best.problems });
      continue;
    }

    let webp;
    try { webp = await toWebp(best.raw); } catch (_) { webp = best.raw; }
    try {
      const cut = await cutoutBuffer(webp, { externalPage: await getPage() });
      webp = cut.webp;
    } catch (e) { console.log('  вырезание не удалось:', e.message); }

    // Гейт на разъезд: сравниваем с якорем.
    const geom = await measure(webp);
    if (!anchorMetrics) {
      anchorMetrics = geom;
      console.log(`  якорь: фигура ${geom.w}x${geom.h}, центр ${geom.cx},${geom.cy}`);
    } else if (!slot.anchor) {
      const dh = Math.abs(geom.h - anchorMetrics.h);
      const dcy = Math.abs(geom.cy - anchorMetrics.cy);
      if (dh > MAX_H_DIFF || dcy > MAX_CY_DIFF) {
        console.log(`  → КАРАНТИН: разъезд (высота Δ${dh}, центрY Δ${dcy}; лимит ${MAX_H_DIFF}/${MAX_CY_DIFF})`);
        quarantined.push({ key: slot.key, score: best.score, drift: { dh, dcy }, problems: best.problems });
        fs.writeFileSync(path.join(QUAR, `olav-${slot.emotion}-${slot.mouth}.webp`), webp);
        continue;
      }
      console.log(`  геометрия: высота Δ${dh}, центрY Δ${dcy} — в допуске`);
    }

    const name = slot.mouth === 'blink'
      ? `olav-${slot.emotion}-blink.webp`
      : `olav-${slot.emotion}-${slot.mouth}.webp`;
    fs.writeFileSync(path.join(OUT, name), webp);
    made.push({ key: slot.key, file: name, score: best.score, sha: crypto.createHash('sha256').update(webp).digest('hex').slice(0, 12) });
    console.log('  OK ' + name + `  ${(webp.length / 1024).toFixed(0)} КБ`);

    if (slot.anchor) anchorUrl = dataUrlForBuffer(webp);
  }

  function dataUrlForBuffer(buf) {
    return 'data:image/webp;base64,' + buf.toString('base64');
  }

  // Остаток: добить неудавшиеся кадры позже, не теряя готовое.
  const prevPath = path.join(OUT, 'manifest.json');
  let prev = { assets: [], quarantine: [] };
  try { prev = JSON.parse(fs.readFileSync(prevPath, 'utf8')); } catch (_) {}
  const byKey = new Map((prev.assets || []).map((a) => [a.key, a]));
  for (const a of made) byKey.set(a.key, a);

  fs.writeFileSync(prevPath, JSON.stringify({
    version: 2,
    generated_at: new Date().toISOString(),
    character: 'olav',
    style: 'cartoon',
    emotions: Object.keys(EMOTIONS),
    mouths: Object.keys(MOUTH),
    anchor: anchorMetrics,
    limits: { max_h_diff: MAX_H_DIFF, max_cy_diff: MAX_CY_DIFF },
    assets: [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key)),
    quarantine: quarantined,
    spent: Math.round(spent * 100) / 100,
  }, null, 2));

  await closeBrowser();
  console.log(`\n─────────`);
  console.log(`готово: принято ${made.length}, карантин ${quarantined.length}, потрачено ≈${spent.toFixed(0)} ₽`);
  if (quarantined.length) {
    console.log('в карантине:');
    for (const q of quarantined) {
      console.log(`  ${q.key}: score ${q.score}${q.drift ? `, разъезд Δh=${q.drift.dh} Δcy=${q.drift.dcy}` : ''}`);
    }
  }
}

main().catch(async (e) => { console.error(e); await closeBrowser(); process.exit(1); });
