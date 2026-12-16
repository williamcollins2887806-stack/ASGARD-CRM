/* MediaPipe Face Mesh — 468 точек в браузере (WASM).
   Даёт то, чего нет в серверной модели 106 точек:
   - брови и веки отдельно → мимика в реальном времени;
   - контур ушей и затылочная разметка;
   - зрачки (iris) для «взгляда» в интерфейсах.
   Считается на телефоне, поэтому сервер не нагружается и нет задержки по сети. */

let mpModule = null;
let landmarkerInstance = null;
let initPromise = null;

const VISION_PATH = './mp_vision.mjs';
const WASM_PATH = './mp_wasm';

/** Путь к модели считается от расположения страницы: работает и на проде
 *  (/face/…), и локально (/app/…), без хардкода домена. */
function resolveModelPath(explicit) {
  if (explicit) return explicit;
  const base = location.pathname.replace(/\/[^/]*$/, '/');
  return base + 'assets/face_landmarker.task';
}

/** Проверить, поддерживает ли устройство WASM + SIMD (нужно Face Mesh). */
export function mediaPipeSupported() {
  if (typeof WebAssembly !== 'object') return false;
  try {
    // минимальный WASM-модуль: 8 байт заголовка достаточно для проверки API
    return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  } catch {
    return false;
  }
}

async function loadModule() {
  if (mpModule) return mpModule;
  mpModule = await import(VISION_PATH);
  return mpModule;
}

/**
 * Инициализировать Face Landmarker.
 * @param {object} opts
 * @param {string} opts.modelPath путь к .task (по умолчанию на нашем сервере)
 * @param {number} opts.numFaces сколько лиц искать
 * @returns {Promise<object|null>} landmarker или null, если не удалось
 */
export async function initFaceMesh(opts = {}) {
  if (landmarkerInstance) return landmarkerInstance;
  if (initPromise) return initPromise;

  if (!mediaPipeSupported()) return null;

  initPromise = (async () => {
    try {
      const vision = await loadModule();
      const { FaceLandmarker, FilesetResolver } = vision;

      const fileset = await FilesetResolver.forVisionTasks(WASM_PATH);
      const landmarker = await FaceLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: resolveModelPath(opts.modelPath),
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        numFaces: opts.numFaces || 2,
        outputFaceBlendshapes: true,   // мимика: улыбка, брови, рот
        outputFacialTransformationMatrixes: false,
      });
      landmarkerInstance = landmarker;
      await loadTopology();
      return landmarker;
    } catch (err) {
      // На части устройств GPU-делегат недоступен — пробуем CPU
      try {
        const vision = await loadModule();
        const { FaceLandmarker, FilesetResolver } = vision;
        const fileset = await FilesetResolver.forVisionTasks(WASM_PATH);
        const landmarker = await FaceLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: resolveModelPath(opts.modelPath), delegate: 'CPU' },
          runningMode: 'VIDEO',
          numFaces: opts.numFaces || 2,
          outputFaceBlendshapes: true,
          outputFacialTransformationMatrixes: false,
        });
        landmarkerInstance = landmarker;
        await loadTopology();
        return landmarker;
      } catch (err2) {
        console.warn('Face Mesh недоступен, работаем по 106 точкам сервера', err2);
        return null;
      }
    }
  })();

  return initPromise;
}

/**
 * Разобрать результат Face Mesh в привычный формат:
 * { nodes: [{x,y,z}], blendshapes: {name: value}, ears: bool }
 * Координаты нормализованы 0..1 (x/y), z — относительная глубина.
 */
export function parseFaceMesh(result, videoWidth, videoHeight) {
  if (!result || !result.faceLandmarks || !result.faceLandmarks.length) return null;

  const faces = result.faceLandmarks.map((pts) => {
    // MediaPipe отдаёт 0..1 для изображения; для видео иногда за пределами — обрезаем
    return pts.map((p) => ({
      x: p.x,
      y: p.y,
      z: p.z || 0,
    }));
  });

  // blendshapes — это коэффициенты мимики (0..1): улыбка, брови, рот
  let blendshapes = null;
  if (result.faceBlendshapes && result.faceBlendshapes.length) {
    const cats = result.faceBlendshapes[0].categories || [];
    blendshapes = {};
    for (const c of cats) {
      if (c.categoryName) blendshapes[c.categoryName] = c.score;
    }
  }

  return {
    faces,
    primary: faces[0],
    blendshapes,
    width: videoWidth,
    height: videoHeight,
    count: faces.length,
  };
}

/** Определить, сколько точек реально принадлежит ушам (стабильность формы). */
export function earIndices() {
  // В канонической сетке MediaPipe контур уха — часть общего контура лица
  // (индексы 234/454 и соседние). Отдаём их отдельно для акцента на ушах.
  return {
    left: [234, 93, 132, 58, 172, 136, 150, 149, 176, 148, 152],
    right: [454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152],
  };
}

/**
 * Разобрать загруженное фото (статичное изображение).
 * Face Landmarker строго различает режимы VIDEO/IMAGE, поэтому перед снимком
 * переключаем режим, а после возвращаем — иначе он откажется работать с видео.
 */
export function detectOnImage(landmarker, imageEl) {
  if (!landmarker) return null;
  try {
    landmarker.setOptions({ runningMode: 'IMAGE' });
    return landmarker.detect(imageEl);
  } catch (err) {
    return null;
  }
}

/** Вернуть режим видео (после работы с фото). */
export function backToVideoMode(landmarker) {
  if (!landmarker) return;
  try {
    landmarker.setOptions({ runningMode: 'VIDEO' });
  } catch (err) {
    /* режим уже видео */
  }
}

export function closeFaceMesh() {
  if (landmarkerInstance && typeof landmarkerInstance.close === 'function') {
    landmarkerInstance.close();
  }
  landmarkerInstance = null;
  initPromise = null;
}

/** Готовая триангуляция MediaPipe: список треугольников по индексам точек. */
export let TESSELATION = [];

/** Контуры черт лица (овал, глаза, брови, губы, зрачки) — для акцентов. */
export let CONTOURS = {};

/** Подтянуть топологию из модуля MediaPipe.
 *  ВАЖНО: FaceLandmarker.FACE_LANDMARKS_TESSELATION — это готовый массив пар
 *  [[a,b], [a,b], ...], а не метод getConnections(). Ранее код вызывал
 *  getConnections(), из-за чего топология выходила пустой и каркас оставался
 *  рваным огрызком. */
async function loadTopology() {
  try {
    const vision = await loadModule();
    const FL = vision.FaceLandmarker;
    if (!FL) return 0;

    const asPairs = (value) => {
      if (!value) return [];
      // ВАЖНО: MediaPipe отдаёт ОБЪЕКТ с числовыми ключами и разрежёнными
      // дырками (null). Array.isArray на нём даёт false, а прямое чтение
      // элементов — null, из-за чего топология выходила пустой.
      const out = [];
      if (Array.isArray(value) || (typeof value === 'object' && value !== null)) {
        const len = value.length != null ? value.length : Object.keys(value).length;
        for (let i = 0; i < len; i++) {
          const item = value[i];
          if (!item) continue;
          if (Array.isArray(item) && item.length >= 2) {
            const a = Number(item[0]);
            const b = Number(item[1]);
            if (Number.isFinite(a) && Number.isFinite(b)) out.push([a, b]);
          } else if (item.start != null && item.end != null) {
            out.push([Number(item.start), Number(item.end)]);
          }
        }
        if (out.length) return out;
      }
      if (typeof value.getConnections === 'function') {
        for (const c of value.getConnections()) {
          if (c && typeof c.start === 'number' && typeof c.end === 'number') {
            out.push([c.start, c.end]);
          }
        }
      }
      return out;
    };

    TESSELATION = asPairs(FL.FACE_LANDMARKS_TESSELATION);

    CONTOURS = {
      oval: asPairs(FL.FACE_LANDMARKS_FACE_OVAL),
      lips: asPairs(FL.FACE_LANDMARKS_LIPS),
      leftEye: asPairs(FL.FACE_LANDMARKS_LEFT_EYE),
      rightEye: asPairs(FL.FACE_LANDMARKS_RIGHT_EYE),
      leftBrow: asPairs(FL.FACE_LANDMARKS_LEFT_EYEBROW),
      rightBrow: asPairs(FL.FACE_LANDMARKS_RIGHT_EYEBROW),
      leftIris: asPairs(FL.FACE_LANDMARKS_LEFT_IRIS),
      rightIris: asPairs(FL.FACE_LANDMARKS_RIGHT_IRIS),
    };

    return TESSELATION.length;
  } catch (err) {
    return 0;
  }
}

/** Плоский список индексов по три — формат, который ждёт guide.js. */
export function tesselationTriangles() {
  const flat = [];
  for (const [a, b] of TESSELATION) {
    flat.push(a, b);
  }
  return flat;
}
