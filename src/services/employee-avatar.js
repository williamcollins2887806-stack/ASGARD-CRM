'use strict';

/**
 * ASGARD CRM — портрет сотрудника из скана документа.
 * ═══════════════════════════════════════════════════════════════════════════
 * Задача: из скана/фото паспорта получить нормальный портрет для карточки.
 * Человек загрузил документ — система вырезала лицо, привела к единому
 * размеру, показала превью. Молча подменять фото нельзя: портрет предлагается.
 *
 * ── ОТКУДА БЕРЁМ КООРДИНАТЫ ЛИЦА ────────────────────────────────────────────
 * Не считаем по пикселям сами. face-id (`POST /scan/preview`) уже отдаёт
 * `landmarks.primary.bbox` и готовый овал. Он же даёт качество кадра.
 * Поэтому рамку кропа берём оттуда, а не угадываем.
 *
 * ── ПОЧЕМУ БЕЗ ГЕНЕРАТИВНОГО АПСКЕЙЛА ──────────────────────────────────────
 * Real-ESRGAN и подобные дорисовывают черты лица. На документе сотрудника
 * это недопустимо: портрет должен оставаться фотографией этого человека,
 * иначе он бесполезен и для карточки, и для биометрии (шаблон лица должен
 * соответствовать человеку, а не «улучшенной» картинке).
 * Поэтому апскейл — только Lanczos + осторожный unsharp.
 *
 * ── РАЗДЕЛЕНИЕ «КАРТОЧКА» И «БИОМЕТРИЯ» ───────────────────────────────────
 * Портрет с паспортной фотоврезки годится для показа в карточке, но плохой
 * для распознавания: лицо мелкое и плоское. Поэтому возвращаем
 * `biometricReady` — по нему вызывающий код решает, писать ли портрет в
 * `worker_profiles.photo_url` (источник для биометрии) или только в
 * `employees.photo_url` (витрина).
 */

const { spawn } = require('child_process');
const os = require('os');

// Портрет: пропорция «овала» карточки 5:6.
//
// 1024×1280 вместо 512×640 (01.12.2026): на сетчатке и в печати анкеты
// половинный размер выглядел мыльно — глаза и текстура кожи терялись.
// Модель ИИ всё равно отдаёт кадр крупнее (928×1152 и выше), поэтому
// уменьшать до 512 было потерей деталей без выигрыша: файл весит ~200 КБ
// вместо ~85, для карточки это несущественно.
const TARGET_W = 1024;
const TARGET_H = 1280;

// Ниже этого размера лица в пикселях исходника шаблон для распознавания
// получается ненадёжным (порог face-id ~90 px, но 90 px — это «хоть что-то»).
const BIOMETRIC_MIN_FACE_PX = 200;

// Отступы вокруг лица, в долях размера рамки.
//
// Почему именно столько (проверено на реальном фото 01.12.2026):
// при узких отступах лицо занимало 71% ширины портрета, и SCRFD переставал
// находить лицо вообще («лицо не найдено» при живом лице в кадре). С отступом
// 0.35 по бокам доля падает до 63% — детекция проходит. То есть это не
// косметика кадрирования, а условие работы распознавания.
//
// Сверху больше — захватываем волосы; снизу средне — подбородок и шею.
const PAD = { top: 0.5, bottom: 0.45, sides: 0.35 };

// Максимальная доля ширины портрета, которую может занимать лицо.
// Выше неё детектор теряет лицо — расширяем рамку до этого предела.
const MAX_FACE_SHARE = 0.66;

const CONVERT_BIN = process.env.IMAGEMAGICK_CONVERT
  || (process.platform === 'win32' ? 'magick' : '/usr/bin/convert');
// Pillow — приоритетный путь: он есть и на проде (10.2), и на локальном стенде
// (12.x), а ImageMagick на Windows-машинах разработчиков часто отсутствует.
// Раньше кроп был завязан только на convert, и локально портрет молча не
// получался — тест «зелёный», а фича не работает.
const PYTHON_BIN = process.env.PYTHON3_BIN
  || (process.platform === 'win32' ? 'python' : '/usr/bin/python3');

/**
 * Python для вырезания фона. Нужен OpenCV, которого нет в системном Python,
 * зато он есть в venv face-id (там же теперь и Pillow).
 * Если бинаря нет — портрет вернётся без белого фона, а не сломается.
 */
const BG_PYTHON_BIN = process.env.AVATAR_BG_PYTHON
  || (process.platform === 'win32' ? '' : '/opt/asgard-face/.venv/bin/python');

/**
 * Пороги резкости и сила шарпа.
 *
 * Раньше unsharp был один на всех (80%, радиус 1) — осторожный, чтобы не
 * «пластифицировать» кожу. Но на смазанном телефонном кадре его не хватало:
 * резкость оставалась 34 при пороге 45. Теперь сила зависит от исходника:
 * чем хуже кадр, тем агрессивнее подъём.
 *
 * Слишком агрессивный резкий на хорошем фото вреден: вылезают шумы матрицы
 * и «звенит» контур лица, поэтому для чистых кадров остаётся мягкий режим.
 */
const SHARP_LEVELS = [
  { maxSharp: 45, radius: 1.6, percent: 190, threshold: 2 },  // смазано — сильно
  { maxSharp: 80, radius: 1.2, percent: 130, threshold: 2 },  // посредственно
  { maxSharp: Infinity, radius: 1.0, percent: 80, threshold: 2 }, // чисто — мягко
];

/** Параметры шарпа по резкости исходника. */
function sharpParamsFor(sharpness) {
  const s = Number(sharpness);
  if (!Number.isFinite(s)) return SHARP_LEVELS[SHARP_LEVELS.length - 1];
  return SHARP_LEVELS.find((l) => s < l.maxSharp) || SHARP_LEVELS[SHARP_LEVELS.length - 1];
}

/** Белый фон за портретом — «паспортный» вид, единый для всех карточек. */
const WHITE_BG_ENABLED = process.env.AVATAR_WHITE_BG !== '0';

/**
 * Какую долю ширины портрета занимает лицо.
 *
 * Требование заказчика 01.12.2026: «независимо от размера фото размер лица
 * всегда был одного размера». Раньше рамка строилась как «лицо + проценты
 * отступов», поэтому крупное лицо на большом фото давало крупный портрет,
 * мелкое — мелкий, и в списке сотрудников лица были разного масштаба.
 *
 * Теперь наоборот: задаём целевой масштаб, и рамка считается от него.
 * 0.52 — лицо чуть больше половины ширины: видно черты, но остаётся воздух
 * вокруг головы, а доля ниже порога SCRFD (0.66), при котором лицо теряется.
 */
const TARGET_FACE_SHARE = Number(process.env.AVATAR_FACE_SHARE || '0.52');

/* ─── Геометрия кропа (чистая функция — покрывается тестом) ───────────────── */

/**
 * Рамка кропа по рамке лица.
 *
 * Строится от ЦЕЛЕВОГО размера лица, а не от процентов отступа: так лицо на
 * итоговом портрете всегда одного размера, независимо от того, снято оно
 * вплотную или с трёх метров.
 *
 * @param {{x:number,y:number,w:number,h:number}} bbox — в ДОЛЯХ кадра (как отдаёт face-id)
 * @param {number} imgW ширина исходника в пикселях
 * @param {number} imgH высота исходника в пикселях
 * @param {{top:number,bottom:number,sides:number}} [pad] — запас, если лицо мелкое
 * @param {number} [targetShare] целевая доля ширины портрета под лицо
 * @returns {{x:number,y:number,w:number,h:number,facePx:number,clipped:boolean}}
 *          координаты в пикселях, `facePx` — размер лица (меньшая сторона)
 */
function cropRectFromBbox(bbox, imgW, imgH, pad = PAD, targetShare = TARGET_FACE_SHARE) {
  const W = Math.max(1, Math.round(imgW));
  const H = Math.max(1, Math.round(imgH));

  // bbox может прийти и в пикселях, и в долях — нормализуем к пикселям.
  const looksNormalized = bbox.w <= 1.001 && bbox.h <= 1.001 && bbox.x <= 1.001 && bbox.y <= 1.001;
  const bx = looksNormalized ? bbox.x * W : bbox.x;
  const by = looksNormalized ? bbox.y * H : bbox.y;
  const bw = looksNormalized ? bbox.w * W : bbox.w;
  const bh = looksNormalized ? bbox.h * H : bbox.h;

  const facePx = Math.round(Math.min(bw, bh));

  // ── Целевая рамка: лицо должно занимать targetShare ширины портрета ─────
  // Ширина рамки выводится из ширины лица, высота — из пропорции 5:6.
  const targetRatio = TARGET_W / TARGET_H;
  const share = Math.min(Math.max(targetShare, 0.3), MAX_FACE_SHARE);
  let cw = bw / share;
  let ch = cw / targetRatio;

  // Запас сверху (волосы) и снизу (подбородок, шея) — в долях высоты ЛИЦА,
  // чтобы кадр читался одинаково при любом масштабе.
  let left = bx + bw / 2 - cw / 2;
  let top = by + bh / 2 - ch * 0.45;

  // Если лицо совсем мелкое, «воздуха» получается слишком много: рамка
  // выходит за кадр и после обрезки лицо выходит по центру с пустотой.
  // Тогда ограничиваем рамку разумным максимумом относительно лица.
  const maxW = bw * (1 + (pad.sides * 2));
  const maxH = bh * (1 + pad.top + pad.bottom);
  if (cw > maxW) { cw = maxW; ch = cw / targetRatio; left = bx + bw / 2 - cw / 2; top = by + bh / 2 - ch * 0.45; }
  if (ch > maxH) { ch = maxH; cw = ch * targetRatio; left = bx + bw / 2 - cw / 2; top = by + bh / 2 - ch * 0.45; }

  let right = left + cw;
  let bottom = top + ch;

  // Страховка от «слишком крупного лица»: детектор (SCRFD) перестаёт находить
  // лицо, когда оно занимает почти весь кадр (проверено: 71% → «лицо не
  // найдено», 63% → найдено). Расширяем рамку, сохраняя пропорцию 5:6.
  if (bw / cw > MAX_FACE_SHARE) {
    cw = bw / MAX_FACE_SHARE;
    ch = cw / targetRatio;
    const cx = bx + bw / 2;
    const cy = by + bh / 2;
    left = cx - cw / 2;
    top = cy - ch * 0.45;
    right = left + cw;
    bottom = top + ch;
  }

  // Если рамка больше кадра, расширять некуда: вписываем её МАСШТАБОМ,
  // сохраняя пропорцию (иначе портрет выйдет растянутым, а лицо обрезанным).
  if (cw > W || ch > H) {
    const k = Math.min(W / cw, H / ch);
    const cx = (left + right) / 2;
    const cy = (top + bottom) / 2;
    cw *= k;
    ch *= k;
    left = cx - cw / 2;
    top = cy - ch / 2;
    right = left + cw;
    bottom = top + ch;
  }

  // Держим внутри кадра: сдвигаем рамку, сохраняя размер, чтобы лицо
  // не обрезалось у края (частое на сканах «голова у верхней кромки»).
  let sx = left;
  let sy = top;
  if (sx < 0) sx = 0;
  if (sx + cw > W) sx = Math.max(0, W - cw);
  if (sy < 0) sy = 0;
  if (sy + ch > H) sy = Math.max(0, H - ch);

  const clipped = (left < -0.5 || top < -0.5 || right > W + 0.5 || bottom > H + 0.5);

  return {
    x: Math.max(0, Math.round(sx)),
    y: Math.max(0, Math.round(sy)),
    w: Math.max(1, Math.round(cw)),
    h: Math.max(1, Math.round(ch)),
    facePx,
    clipped,
  };
}

/**
 * Нужен ли апскейл: лицо на исходнике слишком мелкое для итогового размера.
 * @param {number} facePx размер лица в пикселях исходника
 * @param {number} targetW ширина итогового портрета
 */
/**
 * Нужен ли апскейл: лицо на исходнике мелкое в АБСОЛЮТНЫХ пикселях.
 *
 * Привязка к ширине портрета (targetW * 0.33) была ошибкой: при переходе
 * с 512 на 1024 порог удвоился, и апскейл включался даже для нормального
 * лица 210 px — картинка зря раздувалась вдвое.
 *
 * Смысл апскейла: у мелкого лица на исходнике просто нет пикселей, и после
 * ресайла оно мыльное. 300 px — разумная граница: выше этого резкость
 * сохраняется и без увеличения.
 *
 * @param {number} facePx размер лица в пикселях исходника
 */
function needsUpscale(facePx) {
  return facePx > 0 && facePx < 300;
}

/* ─── ImageMagick ────────────────────────────────────────────────────────── */

function exec(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    // D-589: не зависим от cwd сервиса (корень проекта может содержать
    // файлы-артефакты вида `-quality`, которые ImageMagick принимает за опции).
    const proc = spawn(cmd, args, { cwd: opts.cwd || os.tmpdir(), ...opts });
    let stdout = '';
    let stderr = '';
    proc.stdout?.on('data', (d) => { stdout += d; });
    proc.stderr?.on('data', (d) => { stderr += d; });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} exit ${code}: ${stderr || stdout}`));
    });
  });
}

/**
 * Вырезать и нормализовать портрет.
 *
 * Порядок:
 *   1) кроп по лицу (рамка посчитана в cropRectFromBbox);
 *   2) УМЕНЬШЕНИЕ не нужно — работаем в исходном разрешении кропа;
 *   3) белый фон: GrabCut + чистка островков (паспортный вид, единый у всех);
 *   4) 512×640, нормализация уровней и насыщенности;
 *   5) unsharp по силе, зависящей от резкости исходника (см. SHARP_LEVELS);
 *   6) JPEG 92.
 *
 * Фон вырезается только если доступен OpenCV (в venv face-id). Если нет —
 * портрет выходит на исходном фоне: лучше фото без белого фона, чем никакого.
 *
 * @param {string} srcPath путь к исходному изображению
 * @param {{x:number,y:number,w:number,h:number}} rect рамка в пикселях
 * @param {string} outPath путь результата (JPEG)
 * @param {{upscale?:boolean, faceRect?:object, sharpness?:number, whiteBg?:boolean}} [opts]
 * @returns {Promise<{whiteBg:boolean, sharp:object}>} чем закончилась обработка
 */
async function renderPortrait(srcPath, rect, outPath, opts = {}) {
  const sharp = sharpParamsFor(opts.sharpness);
  const wantWhiteBg = opts.whiteBg !== false && WHITE_BG_ENABLED && !!BG_PYTHON_BIN;

  // Рамка лица внутри кропа (для затравки GrabCut): переводим абсолютные
  // координаты лица в координаты вырезанного прямоугольника.
  const fr = opts.faceRect || { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  const faceInCrop = {
    x: Math.max(0, fr.x - rect.x),
    y: Math.max(0, fr.y - rect.y),
    w: Math.max(1, fr.w),
    h: Math.max(1, fr.h),
  };

  // ── Белый фон: OpenCV GrabCut ────────────────────────────────────────────
  if (wantWhiteBg) {
    const bgScript = [
      'import sys, json',
      'import numpy as np',
      'import cv2',
      'from PIL import Image, ImageOps, ImageEnhance, ImageFilter',
      'src, out = sys.argv[1], sys.argv[2]',
      'x, y, w, h = [int(v) for v in sys.argv[3:7]]',
      'fx, fy, fw, fh = [float(v) for v in sys.argv[7:11]]',
      'tw, th = int(sys.argv[11]), int(sys.argv[12])',
      'up = sys.argv[13] == "1"',
      'sr, sp, st = float(sys.argv[14]), float(sys.argv[15]), float(sys.argv[16])',
      'Image.MAX_IMAGE_PIXELS = None',
      'im = ImageOps.exif_transpose(Image.open(src)).convert("RGB")',
      'crop = im.crop((x, y, x + w, y + h))',
      'arr = cv2.cvtColor(np.array(crop), cv2.COLOR_RGB2BGR)',
      'mh, mw = arr.shape[:2]',
      '# GrabCut дорогой: считаем маску на уменьшенной копии, потом растягиваем',
      'sc = min(1.0, 700 / max(mh, mw))',
      'small = cv2.resize(arr, (int(mw * sc), int(mh * sc)), interpolation=cv2.INTER_AREA)',
      '# Затравка: ядро лица — точно человек; волосы и плечи — вероятно;',
      '# края кадра — вероятно фон. Без затравки GrabCut цепляет стул.',
      'mask = np.full(small.shape[:2], cv2.GC_PR_BGD, np.uint8)',
      'lx, ly = int(fx * sc), int(fy * sc)',
      'rw, rh = int(fw * sc), int(fh * sc)',
      'ht = max(0, int(ly - rh * 0.45))',
      'mask[ht:min(mask.shape[0], ly + rh), max(0, lx):min(mask.shape[1], lx + rw)] = cv2.GC_PR_FGD',
      'cy0, cy1 = ly + int(rh * 0.15), ly + int(rh * 0.85)',
      'cx0, cx1 = lx + int(rw * 0.2), lx + int(rw * 0.8)',
      'mask[max(0, cy0):min(mask.shape[0], cy1), max(0, cx0):min(mask.shape[1], cx1)] = cv2.GC_FGD',
      '# Плечи под лицом — человек по грудь',
      'sy0 = ly + rh; sy1 = min(mask.shape[0], int(sy0 + rh * 0.85))',
      'mask[sy0:sy1, max(0, int(lx - rw * 0.15)):min(mask.shape[1], int(lx + rw * 1.15))] = cv2.GC_PR_FGD',
      'bgd, fgd = np.zeros((1, 65), np.float64), np.zeros((1, 65), np.float64)',
      '# Защита: GrabCut падает с пустой затравкой, если координаты лица вышли',
      '# за рамку (лицо у края кадра). Тогда добавляем ядро в центр.',
      'if not (mask == cv2.GC_FGD).any():',
      '    ch_, cw_ = mask.shape[0], mask.shape[1]',
      '    mask[int(ch_*0.2):int(ch_*0.8), int(cw_*0.25):int(cw_*0.75)] = cv2.GC_FGD',
      'if not (mask == cv2.GC_PR_BGD).any():',
      '    mask[0:max(1,int(mask.shape[0]*0.03)), :] = cv2.GC_PR_BGD',
      '    mask[:, 0:max(1,int(mask.shape[1]*0.03))] = cv2.GC_PR_BGD',
      'cv2.grabCut(small, mask, None, bgd, fgd, 7, cv2.GC_INIT_WITH_MASK)',
      'fg = np.where((mask == cv2.GC_FGD) | (mask == cv2.GC_PR_FGD), 255, 0).astype(np.uint8)',
      '# Чистка: крупнейший компонент — человек, мелкие куски фона вон.',
      '# Без этого в кадре остаются спинка стула и провода.',
      'n, labels, stats, _ = cv2.connectedComponentsWithStats(fg, 8)',
      'if n > 1:',
      '    areas = stats[1:, cv2.CC_STAT_AREA]',
      '    thresh = max(areas) * 0.18',
      '    keep = np.zeros_like(fg)',
      '    for i in range(1, n):',
      '        if stats[i, cv2.CC_STAT_AREA] >= thresh:',
      '            keep[labels == i] = 255',
      '    fg = keep',
      '# Закрываем дыры внутри человека и убираем шум',
      'k5 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))',
      'fg = cv2.morphologyEx(fg, cv2.MORPH_CLOSE, k5, iterations=3)',
      'fg = cv2.morphologyEx(fg, cv2.MORPH_OPEN, k5, iterations=1)',
      '# Мягкий край: резкая граница выглядит как наклейка',
      'fg = cv2.GaussianBlur(fg, (9, 9), 0)',
      'alpha = cv2.resize(fg, (mw, mh), interpolation=cv2.INTER_LINEAR)',
      'rgb = cv2.cvtColor(arr, cv2.COLOR_BGR2RGB)',
      'white = np.full_like(rgb, 255)',
      'a = (alpha.astype(np.float32) / 255.0)[..., None]',
      'out_arr = (rgb.astype(np.float32) * a + white.astype(np.float32) * (1 - a)).astype(np.uint8)',
      'pim = Image.fromarray(out_arr)',
      'if up:',
      '    pim = pim.resize((pim.width * 2, pim.height * 2), Image.LANCZOS)',
      'pim = pim.resize((tw, th), Image.LANCZOS)',
      'pim = ImageOps.autocontrast(pim, cutoff=0.5)',
      'pim = ImageEnhance.Color(pim).enhance(1.03)',
      'pim = pim.filter(ImageFilter.UnsharpMask(radius=sr, percent=int(sp), threshold=int(st)))',
      'pim.save(out, "JPEG", quality=92, optimize=True)',
      'print(json.dumps({"ok": True, "fg": round(float((alpha > 127).mean()), 3)}))',
    ].join('\n');

    try {
      await exec(BG_PYTHON_BIN, [
        '-c', bgScript,
        srcPath, outPath,
        String(rect.x), String(rect.y), String(rect.w), String(rect.h),
        String(faceInCrop.x), String(faceInCrop.y), String(faceInCrop.w), String(faceInCrop.h),
        String(TARGET_W), String(TARGET_H), opts.upscale ? '1' : '0',
        String(sharp.radius), String(sharp.percent), String(sharp.threshold),
      ]);
      return { whiteBg: true, sharp };
    } catch (e) {
      // Нет OpenCV/Pillow в этом окружении — отдаём портрет на исходном фоне.
      // Это не ошибка пользователя: фон — украшение, лицо — суть.
      // D-587: EACCES — сервис (ubuntu) не имеет прав на /opt/asgard-face/.venv
      // из-за режима 0750 www-data. Это не повод ронять портрет целиком:
      // уходим на системный Pillow (фон без белого), а не отдаём avatar_failed.
      if (!/ENOENT|not recognized|No module named|ImportError|EACCES/i.test(String(e.message || ''))) {
        throw e;
      }
    }
  }

  // ── Без белого фона: Pillow, потом ImageMagick ───────────────────────────
  const pyScript = [
    'import sys',
    'from PIL import Image, ImageOps, ImageEnhance, ImageFilter',
    'src, out, x, y, w, h, tw, th, up, sr, sp, st = sys.argv[1:14]',
    'x, y, w, h, tw, th = int(x), int(y), int(w), int(h), int(tw), int(th)',
    'up = up == "1"',
    'sr, sp, st = float(sr), float(sp), float(st)',
    'Image.MAX_IMAGE_PIXELS = None',
    'im = Image.open(src)',
    'im = ImageOps.exif_transpose(im)   # учитываем поворот камеры из EXIF',
    'im = im.convert("RGB")',
    'im = im.crop((x, y, x + w, y + h))',
    'if up:',
    '    im = im.resize((im.width * 2, im.height * 2), Image.LANCZOS)',
    'target_ratio = tw / th',
    'img_ratio = im.width / im.height',
    'if img_ratio > target_ratio:',
    '    new_w = int(im.height * target_ratio)',
    '    left = (im.width - new_w) // 2',
    '    im = im.crop((left, 0, left + new_w, im.height))',
    'else:',
    '    new_h = int(im.width / target_ratio)',
    '    top = max(0, (im.height - new_h) // 2)',
    '    im = im.crop((0, top, im.width, top + new_h))',
    'im = im.resize((tw, th), Image.LANCZOS)',
    'im = ImageOps.autocontrast(im, cutoff=0.5)',
    'im = ImageEnhance.Color(im).enhance(1.02)',
    'im = im.filter(ImageFilter.UnsharpMask(radius=sr, percent=int(sp), threshold=int(st)))',
    'im.save(out, "JPEG", quality=92, optimize=True)',
  ].join('\n');

  try {
    await exec(PYTHON_BIN, [
      '-c', pyScript,
      srcPath, outPath,
      String(rect.x), String(rect.y), String(rect.w), String(rect.h),
      String(TARGET_W), String(TARGET_H), opts.upscale ? '1' : '0',
      String(sharp.radius), String(sharp.percent), String(sharp.threshold),
    ]);
    return { whiteBg: false, sharp };
  } catch (e) {
    // Pillow нет или сломан — идём в ImageMagick. Не считаем это провалом:
    // на проде есть оба, на части машин — только Pillow.
    if (!/ENOENT|not recognized|No module named|EACCES/i.test(String(e.message || ''))) {
      throw e;
    }
  }

  // ── 2. ImageMagick ───────────────────────────────────────────────────────
  const crop = `${rect.w}x${rect.h}+${rect.x}+${rect.y}`;
  const args = [
    `${srcPath}[0]`,
    '-auto-orient',
    '-crop', crop,
    '+repage',
  ];
  if (opts.upscale) args.push('-resize', '200%', '-filter', 'Lanczos');
  args.push(
    '-resize', `${TARGET_W}x${TARGET_H}^`,
    '-gravity', 'center',
    '-extent', `${TARGET_W}x${TARGET_H}`,
    '-colorspace', 'sRGB',
    '-normalize',
    '-modulate', '100,102,100',
    '-unsharp', '0x1+0.8+0.02',
    '-strip',
    '-quality', '92',
    outPath,
  );
  await exec(CONVERT_BIN, args);
}

/* ─── Основная функция ───────────────────────────────────────────────────── */

/**
 * Получить портрет сотрудника из изображения документа.
 *
 * @param {Buffer} imageBuffer исходное изображение (скан/фото паспорта)
 * @param {{targetW?:number,targetH?:number,tmpDir?:string}} [opts]
 * @returns {Promise<{
 *   ok: boolean, reason?: string, hint?: string,
 *   portraitBuffer?: Buffer, width?: number, height?: number,
 *   facePx?: number, singleFace?: boolean, biometricReady?: boolean,
 *   needsUpscale?: boolean, quality?: object
 * }>}
 */
async function extractFaceAvatar(imageBuffer, opts = {}) {
  const targetW = opts.targetW || TARGET_W;
  const targetH = opts.targetH || TARGET_H;

  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length < 64) {
    return { ok: false, reason: 'empty_image', hint: 'Файл пустой или повреждён' };
  }

  // face-id — единственный источник координат лица. Через core-обёртку, чтобы
  // базовый URL и токен читались из одного места.
  const { faceRequest } = require('./attendance/core');

  let preview;
  try {
    const form = new FormData();
    form.append('photo', new Blob([imageBuffer]), 'document.jpg');
    preview = await faceRequest('/scan/preview', { body: form, timeoutMs: 12000 });
  } catch (e) {
    // Сервис недоступен — это не ошибка пользователя. Отдаём причину,
    // чтобы UI попросил загрузить фото вручную, а не показывал «сбой».
    return {
      ok: false,
      reason: e.code === 'FACE_NOT_CONFIGURED' ? 'face_not_configured' : 'face_unavailable',
      hint: 'Сервис распознавания лиц недоступен. Загрузите фото анфас вручную.',
      detail: (e && e.message) || null,
    };
  }

  if (!preview || preview.detected !== true || !preview.landmarks || !preview.landmarks.primary) {
    return {
      ok: false,
      reason: 'no_face',
      hint: 'На документе не найдено лицо. Загрузите фото анфас вручную.',
    };
  }

  const primary = preview.landmarks.primary;
  const bbox = primary.bbox;
  const size = preview.landmarks.size || {};
  const imgW = Number(size.w) || 0;
  const imgH = Number(size.h) || 0;
  if (!bbox || !imgW || !imgH) {
    return {
      ok: false,
      reason: 'bad_landmarks',
      hint: 'Не удалось определить границы лица. Загрузите фото анфас вручную.',
    };
  }

  // Сколько лиц в кадре: на паспорте иногда две фотоврезки, и тогда
  // портрет для биометрии брать нельзя — неизвестно, кто из них сотрудник.
  const facesCount = Number(preview.faces_count) || (1 + ((preview.landmarks.others || []).length));
  const singleFace = facesCount === 1;

  const rect = cropRectFromBbox(bbox, imgW, imgH);
  const upscale = needsUpscale(rect.facePx, targetW);
  // Качество ИСХОДНИКА — только для диагностики: смазанный телефонный кадр
  // часто вытягивается обработкой. Решение о пригодности принимается по
  // готовому портрету (ниже), а не по входу.
  const sourceQualityOk = !!(preview.quality && preview.quality.ok);

  // Временные файлы: исходник и результат. Каталог задаётся снаружи
  // (тесты), иначе системный temp.
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tmpDir = opts.tmpDir || fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-'));
  const ownTmp = !opts.tmpDir;
  const srcPath = path.join(tmpDir, `src-${Date.now()}.jpg`);
  const outPath = path.join(tmpDir, `out-${Date.now()}.jpg`);
  // Отдельный файл для «биометрического» кропа: исходные пиксели без
  // перерисовки. Путь тот же, что у ИИ-портрета, но дальше они расходятся.
  const bioPath = path.join(tmpDir, `bio-${Date.now()}.jpg`);

  try {
    fs.writeFileSync(srcPath, imageBuffer);

    // ── Сначала локальный кроп ─────────────────────────────────────────────
    //
    // Он нужен в любом случае:
    //   • как резерв, если ИИ недоступен;
    //   • как источник для БИОМЕТРИИ — там нужны исходные пиксели лица.
    //
    // Почему для биометрии нельзя ИИ-портрет: модель перерисовывает лицо
    // (сглаживает кожу, «поправляет» черты). Для документа это нормально,
    // но шаблон распознавания, снятый с перерисованного лица, перестаёт
    // совпадать с живым человеком на планшете. Поэтому в анкету идёт кроп
    // без перерисовки, а ИИ-портрет — только в карточку.
    let localBuffer = null;
    try {
      await renderPortrait(srcPath, rect, bioPath, { upscale });
      localBuffer = fs.readFileSync(bioPath);
    } catch (_) {
      localBuffer = null;
    }

    // ── Путь 1: облачный ИИ (для карточки) ─────────────────────────────────
    //
    // Основной путь для витрины. Модель перерисовывает кадр: убирает фон на
    // белый и поднимает качество лица. Локальные попытки (GrabCut, rembg,
    // фильтры) оставляли в кадре стул и щит со стены, а лицо оставалось мутным.
    let portraitBuffer = null;
    let aiMeta = null;

    if (opts.useAi !== false) {
      try {
        const { editPortrait } = require('./ai-image-edit');
        const edited = await editPortrait(imageBuffer, { timeoutMs: opts.aiTimeoutMs });
        if (edited.ok && edited.buffer) {
          // ИИ отдаёт кадр произвольного размера — приводим к нашей сетке
          // 512×640, чтобы все карточки выглядели одинаково.
          fs.writeFileSync(outPath, edited.buffer);
          await normalizeToTarget(outPath, outPath);
          portraitBuffer = fs.readFileSync(outPath);
          aiMeta = { model: edited.model, ms: edited.ms };
        }
      } catch (e) {
        // ИИ недоступен — не роняем загрузку, идём локальным путём.
        // Фон хуже, но фото человек получит.
        aiMeta = { error: (e && e.message) || 'ai_failed' };
      }
    }

    // ── Путь 2: локальный резерв ───────────────────────────────────────────
    if (!portraitBuffer && localBuffer) {
      portraitBuffer = localBuffer;
    }
    if (!portraitBuffer) {
      await renderPortrait(srcPath, rect, outPath, { upscale });
      portraitBuffer = fs.readFileSync(outPath);
      localBuffer = localBuffer || portraitBuffer;
    }

    if (!portraitBuffer || portraitBuffer.length < 1024) {
      return {
        ok: false,
        reason: 'render_failed',
        hint: 'Не удалось вырезать портрет. Загрузите фото анфас вручную.',
      };
    }

    // Пригодность для биометрии считаем по ГОТОВОМУ портрету, а не по
    // исходнику.
    //
    // Почему это важно (случай 01.12.2026): телефонный кадр дал резкость 34.2
    // при пороге 45 — «смазано». После кропа и unsharp портрет имел уже 69.1.
    // Прежняя проверка смотрела на вход и выставляла biometricReady=false,
    // хотя результат обработки порог проходил. Ради этой обработки всё и
    // делалось — значит и проверять надо её результат.
    const portraitQuality = await evaluatePortrait(portraitBuffer, tmpDir);
    const qualityOk = portraitQuality.ok;

    // Пригодность: одно лицо в кадре, лицо достаточно крупное на исходнике
    // и готовый портрет прошёл контроль качества.
    const biometricReady = singleFace && rect.facePx >= BIOMETRIC_MIN_FACE_PX && qualityOk;

    // Кроп из ИСХОДНЫХ пикселей — для биометрии.
    //
    // Здесь не ИИ-портрет, а локальный кроп: лицо то же, что на входе, без
    // перерисовки. Шаблон распознавания, снятый с него, совпадёт с живым
    // человеком на планшете. ИИ-портрет идёт только в карточку (витрину).
    // Если локальный кроп не получился, отдаём тот же буфер — лучше шаблон
    // с перерисованного лица, чем никакого.
    const biometricBuffer = (biometricReady && localBuffer) ? localBuffer : null;

    return {
      ok: true,
      portraitBuffer,
      // Для анкеты (источник биометрии). null — брать portraitBuffer.
      biometricBuffer,
      width: targetW,
      height: targetH,
      facePx: rect.facePx,
      singleFace,
      facesCount,
      biometricReady,
      needsUpscale: upscale,
      // Диагностика: что было на входе и что стало после обработки.
      quality: preview.quality || null,
      portrait_quality: portraitQuality,
      quality_improved: sourceQualityOk === false && qualityOk === true,
      // Чем сделан портрет: облачный ИИ (ai) или локальный резерв (local).
      // Важно для разбора: если пошёл резерв, значит ИИ недоступен.
      produced_by: aiMeta && aiMeta.model ? 'ai' : 'local',
      ai: aiMeta,
      ai_enabled: opts.useAi !== false,
      // Портрет и биометрический кроп — разные изображения, когда работает ИИ.
      biometric_source: biometricBuffer ? 'local_crop' : 'ai_portrait',
      reason: biometricReady ? null : 'low_quality_for_biometrics',
      hint: biometricReady
        ? null
        : 'Портрет подходит для карточки, но для распознавания нужно фото анфас крупнее.',
    };
  } finally {
    try { fs.unlinkSync(srcPath); } catch (_) { /* уже удалён */ }
    try { fs.unlinkSync(outPath); } catch (_) { /* уже удалён */ }
    if (ownTmp) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* нет прав */ } }
  }
}

/**
 * Привести готовое изображение к сетке 512×640 БЕЗ обрезки содержимого.
 *
 * Важно (случай 01.12.2026): сначала я обрезал кадр ИИ по центру под 5:6.
 * Плечи отрезались, лицо укрупнялось, и человек справедливо сказал «это не
 * то фото, что делал Gemini». Модель уже отдала правильную композицию —
 * наша задача вписать её, а не кадрировать заново.
 *
 * Поэтому: масштабируем так, чтобы кадр влез ПОЛНОСТЬЮ, и добиваем поля
 * белым (модель всё равно делает белый фон, шва не видно).
 *
 * @param {string} inPath
 * @param {string} outPath
 */
async function normalizeToTarget(inPath, outPath) {
  const pyScript = [
    'import sys',
    'from PIL import Image, ImageOps, ImageFilter',
    'src, out, tw, th = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])',
    'Image.MAX_IMAGE_PIXELS = None',
    'im = ImageOps.exif_transpose(Image.open(src)).convert("RGB")',
    '# Вписываем ЦЕЛИКОМ: масштаб по меньшей стороне, поля — белые.',
    'k = min(tw / im.width, th / im.height)',
    'nw, nh = max(1, int(im.width * k)), max(1, int(im.height * k))',
    'im = im.resize((nw, nh), Image.LANCZOS)',
    'canvas = Image.new("RGB", (tw, th), (255, 255, 255))',
    'canvas.paste(im, ((tw - nw) // 2, (th - nh) // 2))',
    '# ИИ рисует мягко — после ресайза добавляем чуть резкости. Осторожно:',
    '# перебор даёт «звенящий» контур вокруг волос.',
    'canvas = canvas.filter(ImageFilter.UnsharpMask(radius=1.0, percent=60, threshold=3))',
    'canvas.save(out, "JPEG", quality=94, optimize=True)',
  ].join('\n');

  try {
    await exec(PYTHON_BIN, ['-c', pyScript, inPath, outPath,
      String(TARGET_W), String(TARGET_H)]);
  } catch (e) {
    // Pillow нет — оставляем как есть: размер не критичен, важнее сам портрет.
    if (!/ENOENT|not recognized|No module named|EACCES/i.test(String(e.message || ''))) throw e;
  }
}

/* ─── Перепроверка готового портрета ─────────────────────────────────────── */

/**
 * Оценить качество ГОТОВОГО портрета тем же детектором face-id.
 *
 * Зачем отдельно от исходника: обработка (кроп + unsharp + нормализация)
 * меняет резкость и яркость. Смазанный телефонный кадр после неё вполне
 * может пройти порог — и именно это делает фичу осмысленной.
 *
 * Если сервис недоступен, не считаем портрет плохим по умолчанию: иначе
 * одна сетевая ошибка отключит биометрию у всех. Возвращаем ok=null —
 * «не смогли проверить», и вызывающий решает по прочим признакам.
 *
 * @param {Buffer} portraitBuffer готовый JPEG
 * @param {string} [tmpDir] куда положить временный файл
 */
async function evaluatePortrait(portraitBuffer, tmpDir) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  const dir = tmpDir || fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-q-'));
  const own = !tmpDir;
  const p = path.join(dir, `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`);

  try {
    fs.writeFileSync(p, portraitBuffer);
    const { faceRequest } = require('./attendance/core');
    const form = new FormData();
    form.append('photo', new Blob([portraitBuffer]), 'portrait.jpg');
    const res = await faceRequest('/scan/preview', { body: form, timeoutMs: 12000 });

    const q = (res && res.quality) || null;
    const m = (q && q.metrics) || {};
    const detected = !!(res && res.detected);
    return {
      ok: detected && !!(q && q.ok),
      detected,
      metrics: {
        sharpness: m.sharpness != null ? Number(Number(m.sharpness).toFixed(1)) : null,
        brightness: m.brightness != null ? Number(Number(m.brightness).toFixed(1)) : null,
        det_score: m.det_score != null ? Number(m.det_score) : null,
        face_px: m.face_px != null ? Number(m.face_px) : null,
      },
      reasons: (q && q.reasons) || [],
    };
  } catch (e) {
    // Недоступность сервиса — «не проверили», а не «плохо».
    return { ok: null, detected: null, metrics: {}, reasons: ['service_unavailable'], detail: e.message };
  } finally {
    try { fs.unlinkSync(p); } catch (_) { /* уже удалён */ }
    if (own) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* нет прав */ } }
  }
}

module.exports = {
  extractFaceAvatar,
  cropRectFromBbox,
  needsUpscale,
  renderPortrait,
  evaluatePortrait,
  TARGET_W,
  TARGET_H,
  BIOMETRIC_MIN_FACE_PX,
  PAD,
  MAX_FACE_SHARE,
  CONVERT_BIN,
  PYTHON_BIN,
};
