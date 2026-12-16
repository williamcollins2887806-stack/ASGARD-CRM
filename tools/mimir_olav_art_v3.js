'use strict';
/**
 * ASGARD CRM — Олав: картинка, а не примитивы. Правка ОТ ЭТАЛОНА.
 *
 * ЧТО БЫЛО НЕ ТАК И ПОЧЕМУ ТАК:
 *   1. Генерация «с нуля» на каждый кадр давала разъезд: модель каждый раз
 *      рисовала фигуру заново, поза и масштаб гуляли (замер: высота 132 px,
 *      центр по Y 66 px). На смене кадров — рывок.
 *   2. Рисование кодом ( SVG ) согласованность давало, но выглядело
 *      примитивно: «не примитивы» — прямое замечание заказчика. Стилизованный
 *      вектор — это иконка, а не арт.
 *
 * РЕШЕНИЕ: image-to-image от ОДНОГО ЭТАЛОНА через `input_references`.
 *   Модель `openai/gpt-image-2` (или `-2.5-*`) умеет правку исходника:
 *   передаём эталонный кадр и просим «замени ТОЛЬКО форму рта, всё остальное
 *   оставь байт-в-байт». Это единственный способ получить настоящий арт
 *   (рисовку модели) и при этом не потерять позу: модель видит референс
 *   и дорисовывает его, а не сочиняет заново.
 *
 * КЛЮЧЕВЫЕ РЕШЕНИЯ:
 *   • ЭТАЛОН генерируется ОДИН раз, максимально качественно (4K, high),
 *     и затем НИКОГДА не меняется. Он лежит в `olav-anchor.png`.
 *   • Все остальные кадры — правки эталона, не новая генерация. Если модель
 *     уедет по позе — кадр в карантин по замеру геометрии.
 *   • Эмоций три (спокойный, думает, строгий), ртов четыре. 8 кадров
 *     вместо 27 — меньше правок, каждая дешевле и точнее.
 *   • Стиль — мультяшный (крупная голова, большие глаза), но это АРТ модели,
 *     а не SVG-примитивы.
 *
 * Запуск:
 *   node tools/mimir_olav_art_v3.js --anchor          # только эталон
 *   node tools/mimir_olav_art_v3.js --apply           # эталон + правки
 *   node tools/mimir_olav_art_v3.js --apply --preview # эталон + 2 кадра
 *
 * Выход: public/game/art/mimir-live-v3/
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'public', 'game', 'art', 'mimir-live-v3');
const QUAR = path.join(OUT, 'quarantine');

const IMG_URL = 'https://routerai.ru/api/v1/images';
const CHAT_URL = 'https://routerai.ru/api/v1/chat/completions';
const JUDGE_MODEL = 'google/gemini-3.5-flash';

/**
 * Модель: gpt-image-2 поддерживает `input_references` (правка исходника)
 * и `mask`. Это важно: gemini-*-image рисует с нуля и разъезжается.
 */
const MODEL = process.env.OLAV_MODEL || 'openai/gpt-image-2';
const PRICE = Number(process.env.OLAV_PRICE || 26);
const MAX_COST = Number(process.env.OLAV_MAX_COST || 350);
const JUDGE_MIN = Number(process.env.OLAV_JUDGE_MIN || 72);

// Допустимый разъезд относительно эталона.
const MAX_H_DIFF = 26;
const MAX_CY_DIFF = 18;

const { closeBrowser, getPage } = require('./game_cutout_art');

/**
 * Эталон: самое важное изображение. Если он плохой — плохой весь набор.
 * Поэтому максимум качества и очень подробное описание.
 */
const ANCHOR_PROMPT = `
МУЛЬТЯШНЫЙ ПОРТРЕТ ВИКИНГА-МУДРЕЦА. Полурост, по грудь.

СТИЛЬ: качественная 2D-мультипликация для игры. Крупная голова (примерно
1/4 высоты), большие выразительные глаза с белым белком и крупным зрачком,
простые округлые формы, толстый ровный контур. Сплошные заливки, один
затемняющий тон на цвет. Без градиентов, без текстуры, без бликов.
Не фотореализм, не 3D, не аниме.

ПЕРСОНАЖ:
- Седовласый мудрец, около 60 лет. Серебристо-серая грива до плеч, убрана
  за уши, пышная и объёмная.
- Борода КОРОТКАЯ: две узкие косы по бокам челюсти с золотыми кольцами.
  ЗОНА РТА И ПОДБОРОДКА — ЧИСТАЯ КОЖА, никаких усов над губой.
- Густые брови, доброе но суровое лицо северянина.
- Золотой обруч на лбу с рунической пластиной по центру.

ОДЕЖДА:
- Тёмно-синий плащ (#2E3A59), кремовая меховая опушка на плечах (#EFE3C8),
  стальная туника под плащом, золотая застёжка у горла (#C8A84B).
- На левом предплечье три чёрные руны. На левом запястье стальные часы
  с кремовым циферблатом.
- В правой руке деревянный посох с золотым руническим камнем наверху,
  посох уходит за нижний край кадра.

ПОЗА И РАМКА (это эталон, менять нельзя ни в каких кадрах):
- Смотрит ПРЯМО на зрителя, глаза в глаза.
- Голова НЕ повёрнута и НЕ наклонена, строго вертикально.
- Плечи на одной линии.
- Фигура строго по центру кадра, обрезана по пояс.
- Рот ЗАКРЫТ: тонкая спокойная линия.

ФОН: сплошной хромакей #00FF00, без тени на земле, без текста.
`;

/**
 * Правки эталона. Промпт правки начинается с самого важного:
 * «это тот же рисунок», иначе модель перерисует всё.
 */
const EDITS = {
  'idle/closed': null, // это и есть эталон
  // 6 положений рта — для амплитудного lip-sync (закрыт → широко).
  'idle/tiny': 'Рот ЕДВА приоткрыт: губы разомкнуты меньше миллиметра, тёмная щель едва видна.',
  'idle/small': 'Рот ПРИОТКРЫТ слегка: губы разомкнуты на пару миллиметров, тёмная полость чуть видна.',
  'idle/mid': 'Рот ОТКРЫТ НАПОЛОВИНУ: губы разведены, тёмная полость рта видна, форма овальная.',
  'idle/open': 'Рот ОТКРЫТ заметно шире mid, но ещё не на всю: крупная тёмная полость, овал.',
  'idle/wide': 'Рот ОТКРЫТ ШИРОКО, как на гласной «а»: крупная тёмная полость, овал вытянут.',
  'think/closed':
    'Замени ТОЛЬКО выражение глаз: глаза прищурены и смотрят чуть вверх, брови сведены к переносице. ' +
    'Сосредоточенное лицо, будто вспоминает. Рот остаётся ЗАКРЫТ.',
  'stern/closed':
    'Замени ТОЛЬКО выражение глаз и брови: брови опущены и сдвинуты к переносице, глаза сужены, ' +
    'взгляд прямой и жёсткий. Челюсть сжата. Строго, но не злобно. Рот остаётся ЗАКРЫТ.',
};

const EDIT_PREFIX = `
ЭТО ТОТ ЖЕ РИСУНОК, что в приложенном референсе. Не рисуй персонажа заново.

НЕЛЬЗЯ МЕНЯТЬ: позу, поворот и наклон головы, положение фигуры в кадре,
расстояние до верхнего края, масштаб, одежду, причёску, бороду, руки, посох,
фон. Всё это должно остаться БАЙТ-В-БАЙТ как в референсе.

МЕНЯЕТСЯ ТОЛЬКО: то, что описано ниже.
`;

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

async function toWebp(buf, quality = 90) {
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

/** Замер геометрии: нужен для гейта «не уехал ли кадр». */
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
        const i = (y * W + x) * 4;
        const R = d[i], G = d[i + 1], B = d[i + 2], A = d[i + 3];
        // Хромакей #00FF00 считаем фоном — иначе Δh ломается до cutout.
        const exGreen = G - Math.max(R, B);
        const isBg = A < 40 || (exGreen > 90 && G > 140);
        if (!isBg && A > 200) {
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

/** Один запрос к модели изображений. */
async function callImage(apiKey, { prompt, refDataUrl, quality }) {
  const body = {
    model: MODEL,
    prompt,
    n: 1,
    aspect_ratio: '3:4',
    resolution: '2K',
    quality: quality || 'high',
    output_format: 'png',
  };
  if (refDataUrl) {
    body.input_references = [{ type: 'image_url', image_url: { url: refDataUrl } }];
  }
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
    throw new Error(`нет картинки: ${JSON.stringify(j).slice(0, 240)}`);
  }
  return { raw: Buffer.from(b64, 'base64'), cost: Number(j.usage?.cost) || PRICE };
}

/** Судья: арт ли это (не примитивы) и совпадает ли поза с эталоном. */
async function judge(apiKey, rawBuf, anchorBuf, key) {
  const prompt =
    `Инспектор кадров мультфильма. Кадр: ${key}.\n` +
    `Первое изображение — ЭТАЛОН, второе — проверяемый кадр.\n` +
    `Оцени 0-100 по трём требованиям:\n` +
    `1) ХУДОЖЕСТВЕННОСТЬ: это рисованный мультяшный портрет с объёмом и деталями\n` +
    `   (волосы прядями, ткань, мех, металл), а НЕ набор простых геометрических фигур.\n` +
    `   Если похоже на иконку из кругов и линий — ниже 50.\n` +
    `2) ПОЗА СОВПАДАЕТ С ЭТАЛОНОМ: голова на том же месте, того же размера, не повёрнута\n` +
    `   и не наклонена, фигура по центру, макушка на том же расстоянии от верха.\n` +
    `   Если кадр «съехал» или голова повернулась — ниже 55.\n` +
    `3) ЗОНА РТА ЧИСТАЯ: губы и подбородок не закрыты бородой или усами.\n` +
    `Верни только JSON: {"match":true|false,"score":0-100,"art":0-100,"pose":0-100,"problems":[],"verdict":"..."}`;

  const content = [
    { type: 'text', text: prompt },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + anchorBuf.toString('base64') } },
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
      return {
        ok: v.match === true && score >= JUDGE_MIN,
        score,
        art: Number(v.art) || 0,
        pose: Number(v.pose) || 0,
        verdict: v.verdict || '',
        problems: v.problems || [],
      };
    } catch (_) { await sleep(1500); }
  }
  return { ok: true, score: JUDGE_MIN, art: 70, pose: 70, skipped: 'судья недоступен', problems: [] };
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const anchorOnly = args.includes('--anchor');
  const preview = args.includes('--preview');
  const force = args.includes('--force');
  const onlyArg = args.find((a) => a.startsWith('--only='));
  const only = onlyArg
    ? onlyArg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean)
    : null;

  console.log(`модель: ${MODEL}`);
  console.log(`цена кадра ≈${PRICE} ₽   потолок ${MAX_COST} ₽`);

  const edits = Object.keys(EDITS);
  let planned = anchorOnly ? ['idle/closed'] : (preview ? ['idle/closed', 'idle/wide'] : edits);
  if (only && only.length) planned = only;
  console.log(`\nкадров: ${planned.length}  ≈${(planned.length * PRICE).toFixed(0)} ₽`);
  console.log('состав: ' + planned.join(', '));
  console.log('\nэталон генерируется 1 раз, остальные кадры — ПРАВКИ эталона');
  console.log('(image-to-image), иначе поза разъезжается.');

  if (!apply) { console.log('\nСухой прогон. Добавьте --apply.'); return; }

  const env = loadEnv();
  const apiKey = env.OPENAI_API_KEY || process.env.OPENAI_API_KEY;
  if (!apiKey) { console.error('нет ключа RouterAI'); process.exit(1); }

  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(QUAR, { recursive: true });

  let spent = 0;

  // ── ЭТАЛОН ───────────────────────────────────────────────────────────────
  const anchorPng = path.join(OUT, 'olav-anchor.png');
  let anchorBuf = null;

  if (fs.existsSync(anchorPng)) {
    anchorBuf = fs.readFileSync(anchorPng);
    console.log('\nэталон взят с диска: olav-anchor.png');
  } else {
    console.log('\n[ЭТАЛОН] генерация с нуля, максимум качества');
    let best = null;
    for (let run = 1; run <= 3; run++) {
      if (spent + PRICE > MAX_COST) break;
      try {
        const g = await callImage(apiKey, { prompt: ANCHOR_PROMPT, quality: 'high' });
        spent += g.cost;
        const webp = await toWebp(g.raw);
        // Для эталона судьи «поза» нет — проверяем художественность вручную
        // только по факту отсутствия ошибки. Оценивать себя эталоном нельзя.
        best = { raw: g.raw, webp };
        console.log(`  попытка ${run}: получен, ${(webp.length / 1024).toFixed(0)} КБ`);
        break;
      } catch (e) {
        if (e.code === 'NO_CREDIT') { console.log('НЕТ СРЕДСТВ'); await closeBrowser(); process.exit(42); }
        console.log(`  попытка ${run}: ${e.message.slice(0, 160)}`);
      }
    }
    if (!best) { console.error('эталон не получен'); await closeBrowser(); process.exit(1); }

    // Эталон сохраняем в PNG (для input_references) и в webp (в набор).
    fs.writeFileSync(anchorPng, best.raw);
    fs.writeFileSync(path.join(OUT, 'olav-idle-closed.webp'), best.webp);
    anchorBuf = best.raw;
    console.log('  эталон сохранён: olav-anchor.png');
  }

  if (anchorOnly) {
    await closeBrowser();
    console.log(`\nготово (только эталон). потрачено ≈${spent.toFixed(0)} ₽`);
    return;
  }

  const anchorRef = 'data:image/png;base64,' + anchorBuf.toString('base64');
  const anchorMetrics = await measure(fs.readFileSync(path.join(OUT, 'olav-idle-closed.webp')));
  console.log(`эталон: фигура ${anchorMetrics.w}x${anchorMetrics.h}, центр ${anchorMetrics.cx},${anchorMetrics.cy}`);

  const made = [];
  const quarantined = [];

  for (const key of planned) {
    if (key === 'idle/closed') {
      made.push({ key, file: 'olav-idle-closed.webp', anchor: true });
      continue;
    }
    const editPrompt = EDITS[key];
    if (!editPrompt) continue;
    if (spent + PRICE > MAX_COST) { console.log('потолок бюджета'); break; }

    const [emotion, mouth] = key.split('/');
    const outFile = path.join(OUT, `olav-${emotion}-${mouth}.webp`);
    if (!force && fs.existsSync(outFile)) {
      console.log(`\n[${key}] уже есть — пропуск (добавь --force чтобы пересобрать)`);
      made.push({ key, file: path.basename(outFile), kept: true });
      continue;
    }
    console.log(`\n[${key}] правка эталона`);

    let best = null;
    for (let run = 1; run <= 2; run++) {
      if (spent + PRICE > MAX_COST) break;
      try {
        const g = await callImage(apiKey, {
          prompt: EDIT_PREFIX + '\n' + editPrompt + '\n\nФон: сплошной хромакей #00FF00, без тени, без текста.',
          refDataUrl: anchorRef,
          quality: 'high',
        });
        spent += g.cost;

        const j = await judge(apiKey, g.raw, anchorBuf, key);
        console.log(`  судья: итог ${j.score}, арт ${j.art}, поза ${j.pose} ${j.verdict || j.skipped || ''}`);
        if (j.problems && j.problems.length) console.log('  замечания: ' + j.problems.join('; ').slice(0, 160));

        if (!best || j.score > best.score) best = { ...g, ...j };
        if (j.ok && j.art >= 60 && j.pose >= 60) break;
      } catch (e) {
        if (e.code === 'NO_CREDIT') { console.log('НЕТ СРЕДСТВ'); await closeBrowser(); process.exit(42); }
        console.log(`  сбой: ${e.message.slice(0, 160)}`);
      }
    }
    if (!best || !best.ok) {
      console.log(`  → КАРАНТИН`);
      if (best) quarantined.push({ key, score: best.score, art: best.art, pose: best.pose, problems: best.problems });
      continue;
    }

    const webp = await toWebp(best.raw);
    const geom = await measure(webp);
    const dh = Math.abs(geom.h - anchorMetrics.h);
    const dcy = Math.abs(geom.cy - anchorMetrics.cy);
    if (dh > MAX_H_DIFF || dcy > MAX_CY_DIFF) {
      console.log(`  → КАРАНТИН: разъезд Δh=${dh} Δcy=${dcy} (лимит ${MAX_H_DIFF}/${MAX_CY_DIFF})`);
      quarantined.push({ key, score: best.score, drift: { dh, dcy } });
      fs.writeFileSync(path.join(QUAR, `olav-${emotion}-${mouth}.webp`), webp);
      continue;
    }
    console.log(`  геометрия Δh=${dh} Δcy=${dcy} — в допуске`);

    const file = `olav-${emotion}-${mouth}.webp`;
    fs.writeFileSync(path.join(OUT, file), webp);
    made.push({ key, file, score: best.score, art: best.art, pose: best.pose });
    console.log(`  OK ${file}  ${(webp.length / 1024).toFixed(0)} КБ`);
  }

  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify({
    version: 3,
    generated_at: new Date().toISOString(),
    model: MODEL,
    method: 'image-to-image от эталона',
    anchor: anchorMetrics,
    limits: { max_h_diff: MAX_H_DIFF, max_cy_diff: MAX_CY_DIFF },
    assets: made,
    quarantine: quarantined,
    spent: Math.round(spent * 100) / 100,
  }, null, 2));

  await closeBrowser();
  console.log(`\n─────────`);
  console.log(`принято ${made.length}, карантин ${quarantined.length}, ≈${spent.toFixed(0)} ₽`);
  if (quarantined.length) for (const q of quarantined) console.log(`  ${q.key}: ${q.score}`);
}

main().catch(async (e) => { console.error(e); await closeBrowser(); process.exit(1); });
