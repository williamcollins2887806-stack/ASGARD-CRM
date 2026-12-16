/* ASGARD Face — тестовая оболочка стенда биометрии.
   Без сборки: ES-модули, событийная делегация, камера через camera.js. */

import { api, API_BASE } from './api.js';
import { Camera, fileToShot, localSharpness } from './camera.js';
import { FaceGuide, drawLandmarksOnCanvas, buildMesh, buildMesh468 } from './guide.js';import { initFaceMesh, parseFaceMesh, mediaPipeSupported, detectOnImage, backToVideoMode, tesselationTriangles } from './facemesh.js';

/** Размеры видеокадра — чтобы гид учитывал object-fit: cover, а не рисовал «в контейнер». */
function videoNaturalSize() {
  const v = document.querySelector('#cam');
  if (!v || !v.videoWidth) return null;
  return { w: v.videoWidth, h: v.videoHeight };
}

// ── иконки ────────────────────────────────────────────────────────────────────
const ICONS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V21h13V9.5"/>',
  userPlus: '<circle cx="9" cy="8" r="3.6"/><path d="M2.5 20c0-3.5 2.9-5.6 6.5-5.6s6.5 2.1 6.5 5.6"/><path d="M18.5 8v6M15.5 11h6"/>',
  scan: '<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8"/><path d="M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8"/><path d="M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16"/><path d="M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16"/><path d="M4 12h16"/>',
  check: '<path d="m4 12.5 5 5L20 6.5"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12"/><circle cx="4" cy="6" r="1.4"/><circle cx="4" cy="12" r="1.4"/><circle cx="4" cy="18" r="1.4"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>',
  sun: '<circle cx="12" cy="12" r="4.2"/><path d="M12 2v2.4M12 19.6V22M2 12h2.4M19.6 12H22M5 5l1.7 1.7M17.3 17.3 19 19M19 5l-1.7 1.7M6.7 17.3 5 19"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  camera: '<path d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z"/><circle cx="12" cy="13" r="3.4"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4.5h6V7"/><path d="M6.5 7l1 13h9l1-13"/>',
  download: '<path d="M12 4v11"/><path d="m7.5 11 4.5 4.5L16.5 11"/><path d="M4 19h16"/>',
  lab: '<path d="M9 3h6"/><path d="M10 3v5.2L5.2 17A2.6 2.6 0 0 0 7.4 21h9.2a2.6 2.6 0 0 0 2.2-4L14 8.2V3"/><path d="M7.6 14h8.8"/>',
  upload: '<path d="M12 20V9"/><path d="m7.5 13 4.5-4.5L16.5 13"/><path d="M4 5h16"/>',
  alert: '<path d="M12 4 2.8 20h18.4L12 4Z"/><path d="M12 10v4.5M12 17.4v.2"/>',
};

function icon(name, cls = '') {
  const body = ICONS[name] || '';
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

// ── утилиты ──────────────────────────────────────────────────────────────────
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtMs = (ms) => (ms == null ? '—' : ms < 1000 ? `${Math.round(ms)} мс` : `${(ms / 1000).toFixed(2)} с`);
const fmtKb = (bytes) => (bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} КБ` : `${(bytes / 1048576).toFixed(1)} МБ`);
const fmtTime = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
};
const pct = (v) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);

function toast(msg, kind = '') {
  const host = $('#toastHost');
  const el = document.createElement('div');
  el.className = `toast ${kind ? 'is-' + kind : ''}`;
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity 220ms ease, transform 220ms ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    setTimeout(() => el.remove(), 240);
  }, 3600);
}

const STATUS_META = {
  VERIFIED: { cls: 'chip--ok', label: 'подтверждено' },
  LOCAL_MATCHED: { cls: 'chip--info', label: 'локально, ждёт сервер' },
  PENDING_VERIFICATION: { cls: 'chip--warn', label: 'проверка отложена' },
  MISMATCH: { cls: 'chip--danger', label: 'не совпало' },
  MANUAL_OVERRIDE: { cls: 'chip--gold', label: 'ручное подтверждение' },
  SYNC_ERROR: { cls: 'chip--danger', label: 'ошибка' },
  NO_FACE: { cls: 'chip--warn', label: 'лицо не найдено' },
  AMBIGUOUS: { cls: 'chip--warn', label: 'похожи двое' },
};

const DECISION_META = {
  MATCH: { cls: 'verdict--ok', chip: 'chip--ok', label: 'Это он' },
  AMBIGUOUS: { cls: 'verdict--warn', chip: 'chip--warn', label: 'Похожи двое' },
  NO_MATCH: { cls: 'verdict--bad', chip: 'chip--danger', label: 'Не распознан' },
  NO_FACE: { cls: 'verdict--bad', chip: 'chip--danger', label: 'Лицо не найдено' },
  ERROR: { cls: 'verdict--bad', chip: 'chip--danger', label: 'Ошибка' },
};

// ── состояние ────────────────────────────────────────────────────────────────
const S = {
  tab: 'home',
  health: null,
  employees: [],
  events: [],
  thresholds: null,
  calibration: null,
  shots: [],          // кадры для enroll: {blob, dataUrl, bytes, quality}
  lastIdentify: null,
  lastVerify: null,
  busy: false,
  camReady: false,
  camRequested: false,
  camError: '',
  verifyEmployeeId: '',
  enroll: { full_name: '', position: '', department: '', tab_number: '', consent: false },
  stats: null,
  lab: {
    samples: [],
    counts: { total: 0, genuine: 0, impostor: 0 },
    report: null,
    employeeId: '',
    busy: false,
    lastAdded: null,
  },
  guide: null,
  guideBusy: false,
  poseTarget: 'front',
  lastScan: null,
};

let camera = null;
let camLoop = null;
let faceGuide = null;
let guideTimer = null;
let lastGuideAt = 0;
// Face Mesh считает на телефоне: мимика и поворот видны сразу, без сети.
let meshLandmarker = null;
let meshBusy = false;
let lastMeshAt = 0;
// сервер остаётся корректором качества (~1.1 с), точки — локально
const GUIDE_INTERVAL_MS = 1100;

// ── загрузка данных ──────────────────────────────────────────────────────────
async function loadHealth() {
  const pill = $('#healthPill');
  try {
    S.health = await api.health();
    if (!pill) return;   // экран мог быть перерисован — не роняем приложение
    pill.className = 'pill is-ok';
    pill.innerHTML = `<i class="dot"></i><span>${S.health.ok ? 'движок готов' : 'движок не загружен'}</span>`;
  } catch (err) {
    S.health = null;
    if (!pill) return;
    pill.className = 'pill is-bad';
    pill.innerHTML = `<i class="dot"></i><span>сервер недоступен</span>`;
  }
}

async function loadEmployees() {
  try {
    const data = await api.employees();
    S.employees = data.employees || [];
  } catch {
    S.employees = [];
  }
}

async function loadEvents() {
  try {
    const data = await api.events(40);
    S.events = data.events || [];
  } catch {
    S.events = [];
  }
}

async function loadSettings() {
  try {
    S.thresholds = await api.thresholds();
    S.calibration = await api.calibration();
    S.stats = await api.stats();
  } catch {
    /* стенд может быть недоступен — UI это покажет */
  }
}

async function loadLab(withReport = false) {
  try {
    const data = await api.labSamples(80);
    S.lab.samples = data.samples || [];
    S.lab.counts = data.counts || { total: 0, genuine: 0, impostor: 0 };
    if (withReport || !S.lab.report) {
      S.lab.report = await api.labReport();
    }
  } catch (err) {
    S.lab.samples = [];
    S.lab.report = null;
  }
}

/**
 * Разобрать загруженное фото: найти лицо, построить каркас, показать маску.
 * Сначала локально (Face Mesh 468), если не вышло — через сервер (106 точек).
 */
async function scanPhoto(shot) {
  S.lastScan = null;
  render();
  const t0 = performance.now();

  let faces = 0;
  let source = 'none';
  let meshResult = null;

  // 1) локальный Face Mesh по изображению
  if (mediaPipeSupported()) {
    try {
      const lm = meshLandmarker || (await initFaceMesh({ numFaces: 4 }));
      meshLandmarker = lm;
      if (lm) {
        const img = await loadImageEl(shot.dataUrl);
        const res = detectOnImage(lm, img);
        const parsed = parseFaceMesh(res, img.naturalWidth, img.naturalHeight);
        if (parsed) {
          faces = parsed.count;
          source = 'facemesh';
          meshResult = parsed;
        }
        backToVideoMode(lm);
      }
    } catch (err) {
      // остаёмся на серверном пути
    }
  }

  // 2) сервер: он же нужен для проверки качества и как запасной вариант
  let serverRes = null;
  try {
    const fd = new FormData();
    fd.append('photo', shot.blob, 'scan.jpg');
    serverRes = await api.preview(fd);
    if (!faces && serverRes && serverRes.detected) {
      faces = serverRes.faces_count || 1;
      source = 'server106';
    }
  } catch (err) {
    if (!faces) {
      toast('Не удалось проверить фото на сервере', 'bad');
      return;
    }
  }

  S.lastScan = {
    dataUrl: shot.dataUrl,
    blob: shot.blob,
    faces,
    source,
    ms: performance.now() - t0,
    mesh: meshResult,
    serverLandmarks: serverRes ? serverRes.landmarks : null,
  };
  render();
  drawScanOverlay();
}

function loadImageEl(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = dataUrl;
  });
}

/** Нарисовать каркас найденного лица поверх загруженного фото. */
function drawScanOverlay() {
  const scan = S.lastScan;
  const canvas = $('#scanCanvas');
  if (!scan || !canvas) return;

  const img = canvas.parentElement.querySelector('img');
  if (!img) return;
  const rect = img.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));

  const guide = new FaceGuide(document.createElement('div'));
  // используем единый рендер: подсовываем меш и рисуем на нашем canvas
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  let mesh;
  if (scan.mesh && scan.mesh.primary) {
    mesh = buildMesh468(scan.mesh.primary, scan.mesh.blendshapes);
  } else if (scan.serverLandmarks) {
    mesh = buildMesh(scan.serverLandmarks);
  }
  if (!mesh || !mesh.nodes.length) return;

  const w = canvas.width;
  const h = canvas.height;
  const rgb = [64, 196, 255];

  ctx.save();
  ctx.strokeStyle = `rgba(${rgb.join(',')},0.55)`;
  ctx.lineWidth = Math.max(1, w / 700);
  ctx.beginPath();
  for (const [a, b] of mesh.edges) {
    const na = mesh.nodes[a];
    const nb = mesh.nodes[b];
    if (!na || !nb) continue;
    ctx.moveTo(na.x * w, na.y * h);
    ctx.lineTo(nb.x * w, nb.y * h);
  }
  ctx.stroke();
  ctx.restore();

  for (const node of mesh.nodes) {
    ctx.fillStyle = node.k === 3 ? 'rgba(235,250,255,0.95)' : `rgba(${rgb.join(',')},0.75)`;
    ctx.beginPath();
    ctx.arc(node.x * w, node.y * h, node.k === 3 ? 1.6 : 1.1, 0, Math.PI * 2);
    ctx.fill();
  }
}

function buildMesh468ForPreview(primary) {
  return buildMesh468Local(primary);
}

function buildServerMesh(landmarks) {
  return buildMesh(landmarks);
}

/** Построить 3D-маску для загруженного фото (только здесь она и нужна). */
async function buildPhotoMesh(dataUrl) {
  if (!mediaPipeSupported()) return null;
  try {
    const lm = meshLandmarker || (await initFaceMesh({ numFaces: 1 }));
    meshLandmarker = lm;
    if (!lm) return null;
    const image = await loadImageEl(dataUrl);
    const res = detectOnImage(lm, image);
    const parsed = parseFaceMesh(res, image.naturalWidth, image.naturalHeight);
    backToVideoMode(lm);
    if (!parsed || !parsed.primary) return null;
    return buildMesh468(parsed.primary, parsed.blendshapes, tesselationTriangles());
  } catch (err) {
    return null;
  }
}

async function addLabSamples(shots) {  if (!shots.length || S.lab.busy) return;
  S.lab.busy = true;
  render();
  try {
    const fd = new FormData();
    if (S.lab.employeeId) fd.append('employee_id', S.lab.employeeId);
    fd.append('source', 'lab');
    shots.forEach((s, i) => fd.append('photos', s.blob, `lab-${i}.jpg`));
    const res = await api.labAddSamples(fd);
    S.lab.lastAdded = {
      added: res.added,
      rejected: (res.rejected || []).length,
      note: res.added ? 'образец принят' : ((res.rejected || [{}])[0].reasons || []).join(' '),
    };
    if (res.added) toast(`Образцов добавлено: ${res.added}`, 'ok');
    else toast(S.lab.lastAdded.note || 'Кадр не принят', 'warn');
    await Promise.all([loadLab(true), loadHealth()]);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    S.lab.busy = false;
    render();
  }
}

// ── камера ───────────────────────────────────────────────────────────────────
async function ensureCamera(videoEl) {
  if (!videoEl) return false;
  if (!camera) camera = new Camera(videoEl);

  if (camera.live) {
    await camera.bind(videoEl);
    S.camReady = true;
    return true;
  }
  if (!S.camRequested) {
    S.camError = '';
    S.camReady = false;
    return false;
  }  try {
    await camera.start('user');
    await camera.bind(videoEl);
    S.camReady = true;
    S.camError = '';
    return true;
  } catch (err) {
    S.camReady = false;
    S.camError = err.message || 'Камера недоступна';
    S.camRequested = false;
    return false;
  }
}

async function stopCamera({ forget = false } = {}) {
  if (camera) await camera.stop();
  S.camReady = false;
  if (forget) S.camRequested = false;
}

// ── вьюхи ────────────────────────────────────────────────────────────────────
function viewHome() {
  const h = S.health;
  const st = S.stats;
  const byStatus = (st && st.by_status) || {};
  const pending = (byStatus.PENDING_VERIFICATION || 0) + (byStatus.LOCAL_MATCHED || 0);
  const mismatch = byStatus.MISMATCH || 0;

  const readiness = [
    { ok: !!h, text: h ? 'Сервер отвечает' : 'Сервер недоступен' },
    { ok: !!h && h.employees > 0, text: `Эталонов в базе: ${h ? h.employees : 0}` },
    { ok: !!(S.thresholds), text: S.thresholds ? `Порог ${S.thresholds.threshold}, отрыв ${S.thresholds.margin}` : 'Пороги не загружены' },
  ];

  return `
    <section class="card card--hero">
      <div class="row row--between" style="align-items:flex-start">
        <div class="grow">
          <div class="t-cap">Тестовый контур · 2–5 человек</div>
          <h1 class="t-title" style="margin:4px 0 6px">Биометрия на проверку</h1>
          <div class="t-cap">Запишите себя, затем включите распознавание.</div>
        </div>
        <img src="logo.png" alt="" style="width:52px;height:52px;object-fit:contain;opacity:.9" />
      </div>

      <div class="metrics" style="margin-top:16px">
        <div class="metric">
          <div class="metric__val">${h ? h.employees : '—'}</div>
          <div class="metric__cap">сотрудники</div>
        </div>
        <div class="metric">
          <div class="metric__val">${h ? h.embeddings : '—'}</div>
          <div class="metric__cap">эталоны</div>
        </div>
        <div class="metric">
          <div class="metric__val">${h ? h.events : '—'}</div>
          <div class="metric__cap">события</div>
        </div>
      </div>

      <div class="stack" style="margin-top:14px">
        ${readiness.map((r) => `
          <div class="row" style="gap:8px;font-size:12.5px">
            <span class="chip ${r.ok ? 'chip--ok' : 'chip--warn'}">${r.ok ? 'ок' : '!'}</span>
            <span class="muted">${esc(r.text)}</span>
          </div>`).join('')}
      </div>

      <div class="grid-2" style="margin-top:16px">
        <button class="btn btn--primary btn--xl" data-go="enroll">${icon('userPlus')} Записать себя</button>
        <button class="btn btn--ghost btn--xl" data-go="identify">${icon('scan')} Распознать</button>
      </div>
    </section>

    ${pending || mismatch ? `
    <section class="card">
      <div class="section-title"><h2>Требует внимания</h2></div>
      <div class="stack">
        ${pending ? `<div class="row row--between"><span class="chip chip--warn">отложено</span><strong>${pending}</strong></div>` : ''}
        ${mismatch ? `<div class="row row--between"><span class="chip chip--danger">не совпало</span><strong>${mismatch}</strong></div>` : ''}
      </div>
      <button class="btn btn--ghost btn--sm" style="margin-top:10px" data-go="events">Открыть журнал</button>
    </section>` : ''}

    <section class="card">
      <div class="section-title">
        <h2>Движок</h2>
        <span class="t-cap">${h ? 'v' + h.version : '—'}</span>
      </div>
      ${h ? `
        <div class="kv"><span>Модель</span><span>${esc(h.model_id)}</span></div>
        <div class="kv"><span>Размерность</span><span>${h.dim}</span></div>
        <div class="kv"><span>Потоки ONNX</span><span>${h.ort_threads}</span></div>
        <div class="kv"><span>Макс. сторона входа</span><span>${h.max_side} px</span></div>
        <div class="kv"><span>TTL фото</span><span>${h.photo_ttl_days} дн.</span></div>
        <div class="kv"><span>Модели в базе</span><span>${esc((h.models_available || []).join(', ') || '—')}</span></div>
      ` : `<div class="t-cap">Сервер не отвечает. Проверьте, что стенд запущен.</div>`}
    </section>

    <section class="card">
      <div class="section-title"><h2>Как проверять</h2></div>
      <ol class="t-body" style="margin:0;padding-left:18px;font-size:13px;line-height:1.7;color:var(--ink-2)">
        <li>«Записать» — 1–3 кадра при хорошем свете, прямо в камеру.</li>
        <li>«Узнать» — снимок без выбора сотрудника, система ищет сама (1:N).</li>
        <li>«1:1» — выберите сотрудника и снимите: проверяем соответствие.</li>
        <li>«Журнал» — score, отрыв, статус и тайминги по каждому событию.</li>
      </ol>
    </section>
  `;
}

function viewEnroll() {
  const shots = S.shots;
  const canSubmit = S.enroll.full_name.trim().length >= 2 && S.enroll.consent && shots.length > 0 && !S.busy;

  // Ракурс определяет САМА система по повороту головы — никаких кнопок «влево/вправо».
  // Человек просто поворачивается, а приложение видит угол и засчитывает кадр.
  const have = {
    front: shots.filter((s) => Math.abs(s.yaw || 0) < 20).length > 0,
    left: shots.filter((s) => (s.yaw || 0) < -25).length > 0,
    right: shots.filter((s) => (s.yaw || 0) > 25).length > 0,
  };
  const yawNow = S.liveYaw || 0;
  const detected = Math.abs(yawNow) < 20 ? 'front' : (yawNow < 0 ? 'left' : 'right');
  const poseNames = { front: 'прямо', left: 'влево', right: 'вправо' };
  const nextPose = !have.front ? 'front' : (!have.left ? 'left' : (!have.right ? 'right' : null));

  return `
    <section class="card">
      <div class="section-title">
        <h2>Записать сотрудника</h2>
        <span class="chip">${shots.length}/5 кадров</span>
      </div>

      ${(S.camReady || S.camRequested) ? `
        <div class="cam">
          <video id="cam" playsinline muted autoplay></video>
          <div class="cam__badge"><i></i> камера</div>
          <div class="cam__guide" id="camGuide"></div>
          <div class="cam__flash" id="camFlash"></div>
          <div class="cam__hint" id="camHint">Смотрите в камеру, лицо внутри овала</div>
        </div>
      ` : `
        <div class="upload-card">
          <div class="upload-card__ico">${icon('upload')}</div>
          <div class="t-head">Загрузить фото сотрудника</div>
          <div class="t-cap" style="margin:4px 0 12px">
            Самый быстрый путь: выберите готовые снимки из галереи.
            Нужно до трёх: прямо, влево 45°, вправо 45°.
          </div>
          <label class="btn btn--primary btn--xl" style="position:relative;overflow:hidden">
            ${icon('upload')} Выбрать фото
            <input type="file" accept="image/*" multiple data-act="enroll-file"
              style="position:absolute;inset:0;opacity:0;cursor:pointer" />
          </label>
          <button class="btn btn--ghost btn--xl" style="margin-top:8px" data-act="cam-start">
            ${icon('camera')} Или снять камерой
          </button>
        </div>
      `}

      ${(S.camReady || S.camRequested) ? `
        <div class="pose-auto">
          <div class="pose-auto__row" id="poseChips">
            ${['front', 'left', 'right'].map((k) => `
              <div class="pose-chip ${have[k] ? 'is-done' : ''} ${detected === k ? 'is-now' : ''}"
                data-pose-chip="${k}">
                <span class="pose-chip__dot"></span>
                <span>${poseNames[k]}</span>
                ${have[k] ? '<span class="pose-chip__ok">✓</span>' : ''}
              </div>`).join('')}
          </div>
          <div class="pose-auto__hint" id="poseHint">
            ${nextPose
              ? `${have.front ? (nextPose === 'left' ? 'Поверните голову влево' : 'Теперь вправо') : 'Посмотрите прямо'} — ракурс определится сам`
              : 'Все три ракурса есть. Можно сохранять.'}
          </div>
        </div>
        <div class="grid-2" style="margin-top:10px">
          <button class="btn btn--primary" data-act="shot">
            ${icon('camera')} Снять кадр
          </button>
          <button class="btn btn--ghost" data-act="cam-flip">${icon('refresh')} Сменить камеру</button>
        </div>
        <label class="btn btn--ghost btn--xl" style="margin-top:8px;position:relative;overflow:hidden">
          ${icon('upload')} Загрузить фото
          <input type="file" accept="image/*" multiple data-act="enroll-file"
            style="position:absolute;inset:0;opacity:0;cursor:pointer" />
        </label>
      ` : ''}

      ${shots.length ? `
        <div class="shots" style="margin-top:12px">
          ${shots.map((s, i) => `
            <div class="shot">
              <img src="${s.dataUrl}" alt="кадр ${i + 1}" />
              <button class="shot__x" data-act="shot-del" data-idx="${i}" aria-label="Удалить">×</button>
              <span class="shot__q ${s.quality && s.quality.ok ? '' : 'is-bad'}">
                ${s.quality && s.quality.ok ? (s.poseLabel || 'ок') : 'проверить'}
              </span>
            </div>`).join('')}
        </div>
        <div class="t-cap" style="margin-top:6px">
          ${shots.length} ${shots.length === 1 ? 'кадр' : 'из 3 ракурсов'} · ${fmtKb(shots.reduce((a, s) => a + s.bytes, 0))}
          ${shots.some((s) => s.fromFile) ? ' · загружено с фото' : ''}
        </div>
      ` : ''}

      <div class="stack" style="margin-top:16px">
        <div class="field">
          <label for="fio">ФИО</label>
          <input class="input" id="fio" data-field="full_name" value="${esc(S.enroll.full_name)}"
            placeholder="Иванов Иван Иванович" autocomplete="name" />
        </div>
        <div class="grid-2">
          <div class="field">
            <label for="pos">Должность</label>
            <input class="input" id="pos" data-field="position" value="${esc(S.enroll.position)}" placeholder="монтажник" />
          </div>
          <div class="field">
            <label for="dep">Подразделение</label>
            <input class="input" id="dep" data-field="department" value="${esc(S.enroll.department)}" placeholder="участок 2" />
          </div>
        </div>
        <div class="field">
          <label for="tab">Табельный номер</label>
          <input class="input" id="tab" data-field="tab_number" value="${esc(S.enroll.tab_number)}" placeholder="необязательно" inputmode="numeric" />
        </div>

        <label class="check">
          <input type="checkbox" data-field="consent" ${S.enroll.consent ? 'checked' : ''} />
          <span>Согласие на обработку биометрических данных получено. Фото хранится в зашифрованном виде до разбора.</span>
        </label>

        <button class="btn btn--primary btn--xl" data-act="enroll-submit" ${canSubmit ? '' : 'disabled'}>
          ${S.busy ? '<span class="spinner"></span> Записываем…' : `${icon('check')} Сохранить эталон`}
        </button>
        <div class="t-cap" id="enrollHint" style="text-align:center">
          ${canSubmit ? '' : (shots.length === 0 ? 'Снимите хотя бы один кадр' : (S.enroll.full_name.trim().length < 2 ? 'Укажите ФИО' : (!S.enroll.consent ? 'Отметьте согласие на обработку данных' : '')))}
        </div>
      </div>
    </section>

    ${S.employees.length ? `
    <section class="card">
      <div class="section-title"><h2>В базе</h2><span class="chip">${S.employees.length}</span></div>
      <div class="stack">
        ${S.employees.map((e) => `
          <div class="row row--between" style="padding:8px 0;border-bottom:1px dashed var(--line)">
            <div class="grow">
              <div style="font-size:13.5px;font-weight:650">${esc(e.full_name)}</div>
              <div class="t-cap">${esc([e.position, e.department].filter(Boolean).join(' · ') || 'без должности')} · эталонов: ${e.embeddings}</div>
            </div>
            <button class="btn btn--icon btn--ghost" data-act="emp-del" data-id="${esc(e.id)}" aria-label="Удалить">
              ${icon('trash')}
            </button>
          </div>`).join('')}
      </div>
    </section>` : ''}
  `;
}

function verdictBlock(result, employees) {
  const meta = DECISION_META[result.decision] || DECISION_META.ERROR;
  const name = result.employee_name
    || (result.candidates && result.candidates[0] && result.candidates[0].name)
    || (employees.find((e) => e.id === (result.employee_id || (result.candidates && result.candidates[0] && result.candidates[0].employee_id))) || {}).full_name
    || '—';
  const score = result.score != null ? result.score : result.top1;

  return `
    <div class="verdict ${meta.cls}">
      <div class="verdict__score">${score == null ? '—' : score.toFixed(3)}</div>
      <div class="grow">
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <span class="chip ${meta.chip}">${meta.label}</span>
          ${result.margin != null ? `<span class="chip">отрыв ${result.margin.toFixed(3)}</span>` : ''}
        </div>
        <div style="font-size:14px;font-weight:650;margin-top:6px">${esc(name)}</div>
        <div class="t-cap">${esc(result.reason || '')}</div>
      </div>
    </div>`;
}

function candidatesBlock(result) {
  const cands = result.candidates || [];
  if (!cands.length) return '';
  return `
    <div class="cands">
      ${cands.map((c, i) => `
        <div class="cand">
          <span class="cand__rank">${i + 1}</span>
          <div class="grow">
            <div style="font-size:13px;font-weight:600">${esc(c.name || c.employee_id.slice(0, 8))}</div>
            <div class="cand__bar"><i style="width:${Math.max(2, Math.round((c.score || 0) * 100))}%"></i></div>
          </div>
          <span class="cand__score">${(c.score || 0).toFixed(3)}</span>
        </div>`).join('')}
    </div>`;
}

function qualityBlock(quality) {
  if (!quality) return '';
  const labels = {
    face_found: 'лицо найдено',
    single_face: 'одно лицо в кадре',
    det_score: 'уверенность детектора',
    face_size: 'размер лица',
    sharpness: 'резкость',
    brightness: 'освещение',
    yaw: 'поворот головы',
    roll: 'наклон головы',
  };
  const entries = Object.entries(quality.checks || {});
  if (!entries.length) return '';
  return `
    <div class="quality-list">
      ${entries.map(([k, ok]) => `
        <div class="qcheck ${ok ? 'is-ok' : 'is-bad'}">
          <i>${ok ? '✓' : '✕'}</i><span>${labels[k] || k}</span>
        </div>`).join('')}
    </div>
    ${(quality.reasons || []).map((r) => `
      <div class="row" style="gap:8px;margin-top:8px;font-size:12.5px;color:var(--danger)">
        ${icon('alert')}<span>${esc(r)}</span>
      </div>`).join('')}`;
}

function timingsBlock(result) {
  const t = result.timings || {};
  if (!Object.keys(t).length) return '';
  return `
    <div style="margin-top:10px">
      ${Object.entries(t).map(([k, v]) => `
        <div class="kv"><span>${esc(k.replace('_ms', ''))}</span><span>${fmtMs(v)}</span></div>`).join('')}
    </div>`;
}

function camFallback(act) {
  return `
    <div class="cam-empty">
      <div class="cam-empty__guide">
        <svg viewBox="0 0 200 240" width="140" height="168" aria-hidden="true">
          <ellipse cx="100" cy="112" rx="58" ry="76" fill="none"
            stroke="var(--line-2)" stroke-width="2" stroke-dasharray="7 7"/>
          <line x1="72" y1="92" x2="128" y2="92" stroke="var(--line-2)" stroke-width="1.5" stroke-dasharray="4 4"/>
          <circle cx="72" cy="92" r="4" fill="var(--ink-4)"/>
          <circle cx="128" cy="92" r="4" fill="var(--ink-4)"/>
          <circle cx="100" cy="120" r="3" fill="var(--ink-4)"/>
          <circle cx="86" cy="150" r="3" fill="var(--ink-4)"/>
          <circle cx="114" cy="150" r="3" fill="var(--ink-4)"/>
          <circle cx="42" cy="120" r="3" fill="var(--ink-4)"/>
          <circle cx="158" cy="120" r="3" fill="var(--ink-4)"/>
        </svg>
      </div>
      <div class="cam-empty__txt">
        ${S.camError ? `<div style="margin-bottom:8px">${esc(S.camError)}</div>` : ''}
        <div class="t-cap">Глаза — на линии, нос — в центре, рот и уши — внутри овала</div>
      </div>
      <div class="stack" style="margin-top:12px;width:100%">
        <button class="btn btn--primary" data-act="cam-start">${icon('camera')} Включить камеру</button>
        <label class="btn btn--ghost" style="position:relative;overflow:hidden">
          ${icon('camera')} Снять фото
          <input type="file" accept="image/*" capture="user" data-act="${act}"
            style="position:absolute;inset:0;opacity:0;cursor:pointer" />
        </label>
      </div>
    </div>`;
}

function viewIdentify() {
  const r = S.lastIdentify;
  const scan = S.lastScan;   // результат поиска лица на загруженном фото
  return `
    <section class="card">
      <div class="section-title">
        <h2>Кто это?</h2>
        <span class="chip chip--info">1:N</span>
      </div>
      <div class="t-cap" style="margin-bottom:10px">
        Загрузите готовое фото — маска найдёт лицо и построит каркас, или снимите камерой.
      </div>

      <div class="grid-2">
        <label class="btn btn--primary" style="position:relative;overflow:hidden">
          ${icon('upload')} Загрузить фото
          <input type="file" accept="image/*" data-act="scan-file"
            style="position:absolute;inset:0;opacity:0;cursor:pointer" />
        </label>
        <button class="btn btn--ghost" data-act="cam-start">
          ${icon('camera')} ${(S.camReady || S.camRequested) ? 'Камера' : 'Включить камеру'}
        </button>
      </div>

      ${scan ? `
        <div class="scan-result" style="margin-top:12px">
          <div class="scan-stage">
            <img src="${scan.dataUrl}" alt="загруженное фото" />
            <canvas id="scanCanvas"></canvas>
          </div>
          <div class="row row--between" style="margin-top:8px">
            <span class="chip ${scan.faces > 0 ? 'chip--ok' : 'chip--danger'}">
              ${scan.faces > 0 ? `лиц найдено: ${scan.faces}` : 'лицо не найдено'}
            </span>
            <span class="t-cap">${esc(scan.source === 'facemesh' ? 'Face Mesh 468' : 'сервер 106')} · ${fmtMs(scan.ms)}</span>
          </div>
          ${scan.faces > 0 ? `
            <button class="btn btn--primary btn--xl" style="margin-top:10px" data-act="scan-identify"
              ${S.busy ? 'disabled' : ''}>
              ${S.busy ? '<span class="spinner"></span> Ищем в базе…' : `${icon('scan')} Найти в базе`}
            </button>` : `
            <div class="t-cap" style="margin-top:8px">На этом фото лицо не распознано. Попробуйте кадр, где лицо видно крупнее.</div>`}
        </div>
      ` : ''}

      ${(S.camReady || S.camRequested) ? `
        <div class="cam" style="margin-top:12px">
          <video id="cam" playsinline muted autoplay></video>
          <div class="cam__badge"><i></i> камера</div>
          <div class="cam__guide" id="camGuide"></div>
          <div class="cam__flash" id="camFlash"></div>
          <div class="cam__hint" id="camHint">Смотрите прямо</div>
        </div>
        <button class="btn btn--primary btn--xl" style="margin-top:12px" data-act="identify-shot"
          ${(!(S.camReady || S.camRequested) || S.busy) ? 'disabled' : ''}>
          ${S.busy ? '<span class="spinner"></span> Ищем…' : `${icon('scan')} Распознать`}
        </button>
      ` : `
        <div class="t-cap" style="margin-top:12px">
          Камера выключена. Загрузите фото — этого достаточно.
        </div>
      `}
    </section>

    ${r ? `
    <section class="card">
      <div class="section-title">
        <h2>Результат</h2>
        <span class="chip">${esc(r.model_id || '')}</span>
      </div>
      ${verdictBlock(r, S.employees)}
      ${candidatesBlock(r)}
      ${qualityBlock(r.quality)}
      ${timingsBlock(r)}
    </section>` : ''}
  `;
}

function viewVerify() {
  const r = S.lastVerify;
  const options = S.employees.map((e) =>
    `<option value="${esc(e.id)}" ${e.id === S.verifyEmployeeId ? 'selected' : ''}>${esc(e.full_name)}</option>`).join('');

  return `
    <section class="card">
      <div class="section-title">
        <h2>Это он?</h2>
        <span class="chip chip--gold">1:1</span>
      </div>
      <div class="t-cap" style="margin-bottom:10px">
        Выберите сотрудника вручную, затем снимите его. Проверяем соответствие, а не поиск.
      </div>

      <div class="field">
        <label for="empSel">Сотрудник</label>
        <select class="input" id="empSel" data-act="verify-select">
          <option value="">— выберите —</option>
          ${options}
        </select>
      </div>

      ${S.employees.length === 0 ? `
        <div class="t-cap" style="margin-top:8px">Сначала запишите хотя бы одного сотрудника.</div>` : ''}

      ${(S.camReady || S.camRequested) ? `
        <div class="cam" style="margin-top:12px">
          <video id="cam" playsinline muted autoplay></video>
          <div class="cam__badge"><i></i> камера</div>
          <div class="cam__guide" id="camGuide"></div>
          <div class="cam__flash" id="camFlash"></div>
          <div class="cam__hint" id="camHint">Смотрите прямо</div>
        </div>
      ` : `
        ${camFallback('verify-file')}
      `}

      <button class="btn btn--primary btn--xl" style="margin-top:12px" data-act="verify-shot"
        ${(!(S.camReady || S.camRequested) || S.busy || !S.verifyEmployeeId) ? 'disabled' : ''}>
        ${S.busy ? '<span class="spinner"></span> Проверяем…' : `${icon('check')} Проверить`}
      </button>
    </section>

    ${r ? `
    <section class="card">
      <div class="section-title"><h2>Результат 1:1</h2></div>
      ${verdictBlock(r, S.employees)}
      ${qualityBlock(r.quality)}
      ${timingsBlock(r)}
    </section>` : ''}
  `;
}

function viewLab() {
  const lab = S.lab;
  const rep = lab.report;
  const counts = lab.counts || { total: 0, genuine: 0, impostor: 0 };
  const canShoot = S.camReady && !lab.busy;
  const curve = rep && rep.sweep && rep.sweep.length ? sweepChart(rep) : '';

  return `
    <section class="card">
      <div class="section-title">
        <h2>Обучение</h2>
        <span class="chip chip--gold">${counts.total} образцов</span>
      </div>
      <div class="t-cap" style="margin-bottom:10px">
        Снимайте образцы: «свой» — с привязкой к сотруднику, «чужой» — без привязки.
        По ним система считает, где ошибается, и предлагает порог.
      </div>

      <div class="metrics">
        <div class="metric"><div class="metric__val">${counts.genuine}</div><div class="metric__cap">свои</div></div>
        <div class="metric"><div class="metric__val">${counts.impostor}</div><div class="metric__cap">чужие</div></div>
        <div class="metric"><div class="metric__val">${S.employees.length}</div><div class="metric__cap">в базе</div></div>
      </div>

      <div class="field" style="margin-top:14px">
        <label for="labEmp">Чей это кадр</label>
        <select class="input" id="labEmp" data-act="lab-employee">
          <option value="">— чужой (нет в базе) —</option>
          ${S.employees.map((e) => `<option value="${esc(e.id)}" ${e.id === lab.employeeId ? 'selected' : ''}>${esc(e.full_name)}</option>`).join('')}
        </select>
      </div>

      ${S.camReady ? `
        <div class="cam" style="margin-top:12px">
          <video id="cam" playsinline muted autoplay></video>
          <div class="cam__badge"><i></i> камера</div>
          <div class="cam__guide" id="camGuide"></div>
          <div class="cam__flash" id="camFlash"></div>
          <div class="cam__hint" id="camHint">Смотрите прямо</div>
        </div>
      ` : `
        ${camFallback('lab-file')}
      `}

      <div class="grid-2" style="margin-top:12px">
        <button class="btn btn--primary" data-act="lab-capture" ${canShoot ? '' : 'disabled'}>
          ${lab.busy ? '<span class="spinner"></span> Обработка…' : `${icon('camera')} Снять образец`}
        </button>
        <label class="btn btn--ghost" style="position:relative;overflow:hidden">
          ${icon('upload')} Загрузить
          <input type="file" accept="image/*" multiple data-act="lab-file"
            style="position:absolute;inset:0;opacity:0;cursor:pointer" />
        </label>
      </div>

      ${lab.lastAdded ? `
        <div class="row" style="gap:8px;margin-top:10px;font-size:12.5px">
          <span class="chip ${lab.lastAdded.rejected ? 'chip--warn' : 'chip--ok'}">
            +${lab.lastAdded.added}${lab.lastAdded.rejected ? ` / отказ ${lab.lastAdded.rejected}` : ''}
          </span>
          <span class="muted">${esc(lab.lastAdded.note || '')}</span>
        </div>` : ''}
    </section>

    <section class="card">
      <div class="section-title">
        <h2>Оценка качества</h2>
        <button class="btn btn--icon btn--ghost" data-act="lab-report" aria-label="Пересчитать">${icon('refresh')}</button>
      </div>

      ${!rep ? '<div class="t-cap">Нажмите «Пересчитать», чтобы построить отчёт по образцам.</div>' : `
        <div class="metrics">
          <div class="metric"><div class="metric__val">${rep.eer != null ? rep.eer.toFixed(3) : '—'}</div><div class="metric__cap">EER</div></div>
          <div class="metric"><div class="metric__val">${rep.current && rep.current.far != null ? pct(rep.current.far) : '—'}</div><div class="metric__cap">FAR</div></div>
          <div class="metric"><div class="metric__val">${rep.current && rep.current.frr != null ? pct(rep.current.frr) : '—'}</div><div class="metric__cap">FRR</div></div>
        </div>

        ${curve}

        <div style="margin-top:12px">
          <div class="kv"><span>Текущий порог</span><span>${rep.current_threshold.toFixed(2)} / отрыв ${rep.current_margin.toFixed(2)}</span></div>
          <div class="kv"><span>Рекомендация</span><span>${rep.recommended_threshold != null ? rep.recommended_threshold.toFixed(2) : '—'}${rep.recommended_margin != null ? ' / ' + rep.recommended_margin.toFixed(2) : ''}</span></div>
          <div class="kv"><span>EER порог</span><span>${rep.eer_threshold != null ? rep.eer_threshold.toFixed(2) : '—'}</span></div>
          <div class="kv"><span>Своих / чужих образцов</span><span>${rep.genuine} / ${rep.impostor}</span></div>
        </div>

        ${rep.recommended_threshold != null ? `
          <button class="btn btn--primary" style="margin-top:12px" data-act="lab-apply">
            Применить ${rep.recommended_threshold.toFixed(2)}
          </button>` : ''}

        ${(rep.notes || []).map((n) => `
          <div class="row" style="gap:8px;margin-top:8px;font-size:12.5px;color:var(--warn)">
            ${icon('alert')}<span>${esc(n)}</span>
          </div>`).join('')}

        ${(rep.failures || []).length ? `
          <div class="section-title" style="margin-top:16px"><h2 style="font-size:14px">Плохие кадры</h2>
            <span class="t-cap">${rep.failures.length}</span></div>
          <div class="stack">
            ${rep.failures.slice(0, 6).map((f) => `
              <div class="row row--between" style="font-size:12.5px;padding:6px 0;border-bottom:1px dashed var(--line)">
                <span class="muted">#${f.sample_id}</span>
                <span>свой score <b>${f.own != null ? f.own.toFixed(3) : '—'}</b></span>
                <span class="muted">top1 ${f.top1 != null ? f.top1.toFixed(3) : '—'}</span>
              </div>`).join('')}
          </div>` : ''}

        ${(rep.confusions || []).length ? `
          <div class="section-title" style="margin-top:16px"><h2 style="font-size:14px">Путаница</h2>
            <span class="chip chip--danger">${rep.confusions.length}</span></div>
          <div class="stack">
            ${rep.confusions.slice(0, 6).map((c) => `
              <div class="row row--between" style="font-size:12.5px;padding:6px 0;border-bottom:1px dashed var(--line)">
                <span>свой ${empName(c.employee_id)}</span>
                <span class="chip chip--danger">→ ${empName(c.predicted)}</span>
                <span>${c.score != null ? c.score.toFixed(3) : '—'}</span>
              </div>`).join('')}
          </div>` : ''}

        ${(rep.per_employee || []).length ? `
          <div class="section-title" style="margin-top:16px"><h2 style="font-size:14px">По людям</h2></div>
          <div class="stack">
            ${rep.per_employee.slice(0, 8).map((e) => `
              <div class="row row--between" style="font-size:12.5px;padding:6px 0;border-bottom:1px dashed var(--line)">
                <span class="grow">${empName(e.employee_id)}</span>
                <span class="muted">кадров ${e.samples}</span>
                <span>p50 <b>${e.own_p50 != null ? e.own_p50.toFixed(3) : '—'}</b></span>
                <span class="${e.misses ? 'chip chip--warn' : 'chip chip--ok'}">промахи ${e.misses}</span>
              </div>`).join('')}
          </div>` : ''}
      `}
    </section>

    <section class="card">
      <div class="section-title">
        <h2>Образцы</h2>
        <span class="t-cap">${lab.samples.length}</span>
      </div>
      ${lab.samples.length === 0 ? '<div class="t-cap">Пока пусто.</div>' : `
        <div class="stack">
          ${lab.samples.slice(0, 20).map((s) => {
            const q = s.quality || {};
            return `
              <div class="row row--between" style="padding:7px 0;border-bottom:1px dashed var(--line);gap:8px">
                <div class="grow">
                  <div style="font-size:13px;font-weight:600">
                    ${s.full_name ? esc(s.full_name) : '<span class="muted">чужой</span>'}
                    ${q.ok ? '' : '<span class="chip chip--warn" style="margin-left:6px">качество</span>'}
                  </div>
                  <div class="t-cap">#${s.id} · ${esc(fmtTime(s.created_at))} · ${s.image && s.image.w ? s.image.w + '×' + s.image.h : '—'}</div>
                </div>
                ${s.employee_id && s.quality && s.quality.ok !== false
                  ? `<button class="btn btn--sm btn--ghost" data-act="lab-promote" data-id="${s.id}">в эталон</button>`
                  : ''}
                <button class="btn btn--icon btn--ghost" data-act="lab-del" data-id="${s.id}" aria-label="Удалить">${icon('trash')}</button>
              </div>`;
          }).join('')}
        </div>`}
    </section>
  `;
}

function empName(id) {
  if (!id) return 'чужой';
  const e = S.employees.find((x) => x.id === id);
  return e ? e.full_name : id.slice(0, 8);
}

function sweepChart(rep) {
  const rows = rep.sweep.filter((r) => r.threshold >= 0.2 && r.threshold <= 0.8);
  if (!rows.length) return '';
  const w = 280;
  const h = 96;
  const pts = (key) =>
    rows.map((r, i) => {
      const x = (i / Math.max(1, rows.length - 1)) * w;
      const y = h - Math.min(1, Math.max(0, r[key])) * h;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
  const cur = rep.current_threshold;
  const curX = Math.min(1, Math.max(0, (cur - 0.2) / 0.6)) * w;

  return `
    <div style="margin-top:12px">
      <svg viewBox="0 0 ${w} ${h + 18}" width="100%" height="120" role="img"
           aria-label="FAR и FRR по порогу">
        <line x1="0" y1="${h}" x2="${w}" y2="${h}" stroke="var(--line-2)" stroke-width="1"/>
        <line x1="${curX}" y1="0" x2="${curX}" y2="${h}" stroke="var(--accent)" stroke-width="1" stroke-dasharray="4 4" opacity="0.7"/>
        <polyline points="${pts('far')}" fill="none" stroke="var(--danger)" stroke-width="2"/>
        <polyline points="${pts('frr')}" fill="none" stroke="var(--info)" stroke-width="2"/>
        <text x="2" y="${h + 14}" font-size="9" fill="var(--ink-3)">порог 0.2 … 0.8</text>
        <text x="${Math.min(w - 60, Math.max(2, curX + 4))}" y="10" font-size="9" fill="var(--accent)">${cur.toFixed(2)}</text>
      </svg>
      <div class="row" style="gap:12px;font-size:11px;margin-top:2px">
        <span style="color:var(--danger)">— FAR (чужие приняты)</span>
        <span style="color:var(--info)">— FRR (свои отвергнуты)</span>
      </div>
    </div>`;
}

function viewEvents() {
  return `
    <section class="card">
      <div class="section-title">
        <h2>Журнал</h2>
        <div class="row" style="gap:6px">
          <button class="btn btn--icon btn--ghost" data-act="events-refresh" aria-label="Обновить">${icon('refresh')}</button>
          <button class="btn btn--icon btn--ghost" data-act="events-export" aria-label="Скачать">${icon('download')}</button>
        </div>
      </div>

      ${S.events.length === 0 ? `<div class="t-cap">Записей нет. Сделайте пару проверок.</div>` : `
        <div class="events">
          ${S.events.map((e) => {
            const meta = STATUS_META[e.status] || { cls: '', label: e.status };
            const name = (S.employees.find((x) => x.id === e.employee_id) || {}).full_name
              || (e.top_candidates && e.top_candidates[0] && e.top_candidates[0].name)
              || (e.employee_id ? e.employee_id.slice(0, 8) : '—');
            const t = e.timings || {};
            return `
              <div class="event">
                <div class="event__top">
                  <span class="event__name">${esc(name)}</span>
                  <span class="chip ${meta.cls}">${esc(meta.label)}</span>
                </div>
                <div class="event__meta">
                  <span>${esc(fmtTime(e.server_time))}</span>
                  <span>режим: <b>${esc(e.mode)}</b></span>
                  ${e.server_score != null ? `<span>score: <b>${Number(e.server_score).toFixed(3)}</b></span>` : ''}
                  ${e.local_score != null ? `<span>локально: <b>${Number(e.local_score).toFixed(3)}</b></span>` : ''}
                  ${e.margin != null ? `<span>отрыв: <b>${Number(e.margin).toFixed(3)}</b></span>` : ''}
                  ${t.total_ms != null ? `<span>всего: <b>${fmtMs(t.total_ms)}</b></span>` : ''}
                </div>
                ${e.reason ? `<div class="t-cap">${esc(e.reason)}</div>` : ''}
                ${e.status === 'MISMATCH' || e.status === 'PENDING_VERIFICATION' ? `
                  <button class="btn btn--ghost btn--sm" style="margin-top:4px;align-self:flex-start"
                    data-act="event-approve" data-id="${esc(e.id)}">Разобрать вручную</button>` : ''}
              </div>`;
          }).join('')}
        </div>`}
    </section>
  `;
}

function viewSettings() {
  const th = S.thresholds;
  const cal = S.calibration;
  return `
    <section class="card">
      <div class="section-title"><h2>Порог решения</h2></div>
      <div class="t-cap" style="margin-bottom:12px">
        Порог — минимальный score для «это он». Отрыв — насколько топ-1 должен опережать топ-2.
      </div>
      ${th ? `
        <div class="field" style="margin-bottom:14px">
          <label>Порог: <b id="thVal">${th.threshold.toFixed(2)}</b></label>
          <input type="range" min="0.20" max="0.80" step="0.01" value="${th.threshold}" data-act="th-range" data-key="threshold" />
        </div>
        <div class="field" style="margin-bottom:14px">
          <label>Отрыв: <b id="mgVal">${th.margin.toFixed(2)}</b></label>
          <input type="range" min="0.00" max="0.30" step="0.01" value="${th.margin}" data-act="mg-range" data-key="margin" />
        </div>
        <button class="btn btn--primary" data-act="th-save">Сохранить пороги</button>
      ` : '<div class="t-cap">Сервер недоступен.</div>'}
    </section>

    <section class="card">
      <div class="section-title"><h2>Калибровка</h2></div>
      ${cal ? `
        <div class="metrics">
          <div class="metric"><div class="metric__val">${cal.sample.events}</div><div class="metric__cap">события</div></div>
          <div class="metric"><div class="metric__val">${cal.sample.genuine}</div><div class="metric__cap">свои</div></div>
          <div class="metric"><div class="metric__val">${cal.sample.impostor}</div><div class="metric__cap">чужие</div></div>
        </div>
        <div style="margin-top:12px">
          <div class="kv"><span>Свои p05 / p50</span><span>${cal.genuine.p05 ?? '—'} / ${cal.genuine.p50 ?? '—'}</span></div>
          <div class="kv"><span>Чужие p95 / max</span><span>${cal.impostor.p95 ?? '—'} / ${cal.impostor.max ?? '—'}</span></div>
          <div class="kv"><span>Отрыв p05</span><span>${cal.margin.p05 ?? '—'}</span></div>
        </div>
        <div class="row" style="gap:8px;margin-top:12px;align-items:flex-start">
          <span class="chip ${cal.suggestion.ready ? 'chip--ok' : 'chip--warn'}">${cal.suggestion.ready ? 'можно ставить' : 'мало данных'}</span>
          <span class="t-cap">${esc(cal.suggestion.note)}</span>
        </div>
        ${cal.suggestion.ready && cal.suggestion.threshold != null ? `
          <button class="btn btn--ghost btn--sm" style="margin-top:10px"
            data-act="th-apply-suggest">Применить ${cal.suggestion.threshold}</button>` : ''}
      ` : '<div class="t-cap">Нет отчёта: сервер недоступен.</div>'}
    </section>

    <section class="card">
      <div class="section-title"><h2>Данные</h2></div>
      <div class="kv"><span>Сотрудники</span><span>${(S.stats && S.stats.employees) ?? '—'}</span></div>
      <div class="kv"><span>Эталоны</span><span>${(S.stats && S.stats.embeddings) ?? '—'}</span></div>
      <div class="kv"><span>События</span><span>${(S.stats && S.stats.events) ?? '—'}</span></div>
      <button class="btn btn--ghost btn--sm" style="margin-top:12px" data-act="purge">Удалить просроченные фото</button>
      <div class="t-cap" style="margin-top:8px">
        Фото на диске зашифрованы. Срок хранения — ${(S.thresholds && S.thresholds.photo_ttl_days) ?? 7} дн., затем удаляются.
      </div>
    </section>

    <section class="card">
      <div class="section-title"><h2>Гейты качества</h2></div>
      <div class="t-cap" style="margin-bottom:12px">
        Кадр, не прошедший эти проверки, не станет эталоном и не даст вердикт «это он».
      </div>
      ${S.thresholds && S.thresholds.quality_gates ? (() => {
        const g = S.thresholds.quality_gates;
        const rows = [
          ['min_face_px', 'Размер лица, px', 40, 400, 5],
          ['min_sharpness', 'Резкость', 0, 400, 10],
          ['min_det_score', 'Уверенность детектора', 0.2, 0.95, 0.05],
          ['max_yaw', 'Поворот головы, °', 5, 60, 1],
          ['max_roll', 'Наклон головы, °', 5, 60, 1],
        ];
        return rows.map(([key, label, min, max, step]) => `
          <div class="field" style="margin-bottom:12px">
            <label>${label}: <b data-gate-val="${key}">${Number(g[key]).toFixed(key === 'min_det_score' ? 2 : 0)}</b></label>
            <input type="range" min="${min}" max="${max}" step="${step}" value="${g[key]}"
              data-act="gate-range" data-key="${key}" />
          </div>`).join('');
      })() : '<div class="t-cap">Сервер недоступен.</div>'}
      <button class="btn btn--ghost" data-act="gate-save">Сохранить гейты</button>
    </section>

    <section class="card">
      <div class="section-title"><h2>Статусы событий</h2></div>
      ${Object.entries(STATUS_META).map(([key, m]) => `
        <div class="row" style="gap:8px;padding:4px 0">
          <span class="chip ${m.cls}">${m.label}</span>
          <span class="t-cap">${key}</span>
        </div>`).join('')}
    </section>
  `;
}

// ── рендер ───────────────────────────────────────────────────────────────────
const VIEWS = {
  home: viewHome,
  enroll: viewEnroll,
  identify: viewIdentify,
  verify: viewVerify,
  lab: viewLab,
  events: viewEvents,
  settings: viewSettings,
};

async function render() {
  const app = $('#app');
  if (!app) return;   // тест или подмена DOM могли убрать контейнер
  const scrollY = window.scrollY;
  app.innerHTML = VIEWS[S.tab]();
  $$('.tab').forEach((b) => b.classList.toggle('is-on', b.dataset.tab === S.tab));
  window.scrollTo(0, scrollY);

  if (['enroll', 'identify', 'verify', 'lab'].includes(S.tab)) {
    const video = $('#cam');
    if (video) {
      const ok = await ensureCamera(video);
      if (!ok) render();
      else startCamLoop();
    }
  } else {
    stopCamLoop();
    stopCamera();
  }
}

/** Угол поворота головы по 468 точкам: нос относительно центра глаз. */
function yawFromFaceMesh(points) {
  if (!points || points.length < 400) return 0;
  // 33/263 — внешние углы глаз; 1 — кончик носа; 234/454 — уши
  const le = points[33];
  const re = points[263];
  const nose = points[1];
  if (!le || !re || !nose) return 0;
  const eyeMidX = (le.x + re.x) / 2;
  const eyeDist = Math.abs(re.x - le.x) || 0.001;
  // в 3D-сетке поворот виден по смещению носа к одному глазу
  const ratio = (nose.x - eyeMidX) / eyeDist;
  // 0.5 по норме ≈ 45°, калибровка по реальным лицам
  const deg = Math.max(-85, Math.min(85, ratio * 150));
  return Math.round(deg);
}

/** Обновить индикаторы ракурса без полной перерисовки (камера не перезапускается). */
function updatePoseChips(yaw) {
  const el = $('#poseChips');
  if (!el) return;
  const have = {
    front: S.shots.some((s) => Math.abs(s.yaw || 0) < 20),
    left: S.shots.some((s) => (s.yaw || 0) < -25),
    right: S.shots.some((s) => (s.yaw || 0) > 25),
  };
  const now = Math.abs(yaw) < 20 ? 'front' : (yaw < 0 ? 'left' : 'right');
  el.querySelectorAll('[data-pose-chip]').forEach((chip) => {
    const k = chip.getAttribute('data-pose-chip');
    chip.classList.toggle('is-done', have[k]);
    chip.classList.toggle('is-now', now === k);
  });
  const hint = $('#poseHint');
  if (hint) {
    const next = !have.front ? 'front' : (!have.left ? 'left' : (!have.right ? 'right' : null));
    hint.textContent = next
      ? `${next === 'front' ? 'Посмотрите прямо' : next === 'left' ? 'Поверните голову влево' : 'Теперь вправо'} — ракурс определится сам`
      : 'Все три ракурса есть. Можно сохранять.';
  }
}

function startCamLoop() {
  stopCamLoop();

  // ЖИВАЯ КАМЕРА НЕ ТРЕБУЕТ 3D-МАСКУ.
  // Здесь нет загрузки Face Mesh: овал и угол головы даёт сервер (он уже
  // считает позу и границы лица). 15 МБ WASM нужны только для красивой
  // сетки на снимке — их грузим лениво, в момент «Снять»/«Загрузить фото».
  camLoop = setInterval(() => {
    const video = $('#cam');
    if (!video || !video.videoWidth) return;

    const host = $('#camGuide');
    if (host && !faceGuide) {
      faceGuide = new FaceGuide(host);
      faceGuide._mirrored = camera ? camera.facing === 'user' : true;
      faceGuide.setSourceSize(videoNaturalSize());
      faceGuide.startAnimation();
      const tri = tesselationTriangles();
      if (tri && tri.length) faceGuide.setTopology(tri);
    } else if (faceGuide && host && faceGuide.host !== host) {
      faceGuide.bind(host);
      faceGuide._mirrored = camera ? camera.facing === 'user' : true;
      faceGuide.setSourceSize(videoNaturalSize());
      faceGuide.startAnimation();
      const tri = tesselationTriangles();
      if (tri && tri.length) faceGuide.setTopology(tri);
    }
    if (!faceGuide) return;
    window.__guide = faceGuide;   // для тестов и отладки в консоли
    faceGuide.setSourceSize(videoNaturalSize());
    faceGuide._mirrored = camera ? camera.facing === 'user' : true;

    // Живой режим: только сервер. Он даёт границы лица (овал), угол головы
    // и качество кадра. Локальный Face Mesh здесь не используется вообще —
    // поэтому нет ни загрузки 15 МБ, ни индикатора «загружаем маску».

    // подсказка от сервера: ~1.1 с, чтобы не нагружать канал
    if (document.hidden || S.guideBusy) return;
    const now = Date.now();
    if (now - lastGuideAt < GUIDE_INTERVAL_MS) return;
    lastGuideAt = now;
    void requestGuide();
  }, 250);
}

async function requestGuide() {
  if (!camera || !camera.live || S.guideBusy) return;
  S.guideBusy = true;
  try {
    const frame = await camera.grab({ mirror: false, small: true });
    const fd = new FormData();
    fd.append('photo', frame.blob, 'frame.jpg');
    const res = await api.preview(fd);
    S.guide = res;
    applyGuide(res);
  } catch (err) {
    // живая подсказка не должна мешать работе: оставляем прошлое состояние
  } finally {
    S.guideBusy = false;
  }
}

function applyGuide(res) {
  if (!faceGuide) return;
  const hint = $('#camHint');
  const q = res && res.quality;
  const detected = !!(res && res.detected);
  const yaw = (q && q.pose && typeof q.pose.yaw === 'number') ? q.pose.yaw : 0;
  S.liveYaw = Math.round(yaw);

  // Овал строим из bbox лица, который вернул сервер. Сетку не рисуем.
  const lm = res && res.landmarks;
  const primary = lm && (lm.primary || lm);
  const bbox = primary && primary.bbox
    ? primary.bbox
    : (primary && primary.points && primary.points.length
      ? bboxFromNormalizedPoints(primary.points)
      : null);

  if (detected) {
    faceGuide.updateOval(bbox, yaw, q ? q.ok : true, camera && camera.facing === 'user');
  } else {
    faceGuide.clearOval();
  }

  if (hint) {
    if (!detected) {
      hint.textContent = 'Наведите камеру на лицо';
    } else if (res.faces_count > 1) {
      hint.textContent = `В кадре ${res.faces_count} лица — проверяйте по одному`;
    } else {
      // Главная подсказка — про взгляд. Она есть, даже если качество не идеально.
      hint.textContent = Math.abs(yaw) < 15
        ? 'Смотрите прямо'
        : (yaw < 0 ? `Влево ${Math.abs(Math.round(yaw))}°` : `Вправо ${Math.round(yaw)}°`);
    }
  }
  updatePoseChips(yaw);
}

/** Границы лица из нормализованных точек (сервер может отдать массив). */
function bboxFromNormalizedPoints(points) {
  if (!points || !points.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX)) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function stopCamLoop() {
  if (camLoop) clearInterval(camLoop);
  camLoop = null;
  if (guideTimer) clearTimeout(guideTimer);
  guideTimer = null;
  S.guide = null;
  if (faceGuide) {
    faceGuide.stopAnimation();
    faceGuide.clear();
  }
}

// ── действия ─────────────────────────────────────────────────────────────────
function flash() {
  const el = $('#camFlash');
  if (!el) return;
  el.classList.add('is-on');
  setTimeout(() => el.classList.remove('is-on'), 110);
}

async function takeShot() {
  try {
    flash();
    const shot = await camera.grab();
    // сервер уже оценил кадр в живой подсказке — используем это, а не локальную
    // эвристику: она браковала нормальные кадры и путала людей
    const g = S.guide;
    const q = g && g.quality ? g.quality : null;
    const local = await localSharpness(shot.dataUrl);
    return {
      blob: shot.blob,
      dataUrl: shot.dataUrl,
      bytes: shot.blob.size,
      quality: q
        ? {
            ok: q.ok,
            reasons: q.reasons || [],
            checks: q.checks || {},
            metrics: q.metrics || {},
            sharpness: (q.metrics && q.metrics.sharpness) || local.sharpness,
            brightness: (q.metrics && q.metrics.brightness) || local.brightness,
            yaw: q.metrics ? q.metrics.yaw : null,
          }
        : {
            ok: true,
            reasons: [],
            sharpness: local.sharpness,
            brightness: local.brightness,
          },
      landmarks: g ? g.landmarks : null,
    };
  } catch (err) {
    toast(err.message || 'Не удалось снять кадр', 'bad');
    return null;
  }
}

async function shotFromFile(file) {
  try {
    const shot = await fileToShot(file);
    const q = await localSharpness(shot.dataUrl);
    return {
      blob: shot.blob,
      dataUrl: shot.dataUrl,
      bytes: shot.blob.size,
      quality: {
        ok: q.sharpness >= 60 && q.brightness >= 40 && q.brightness <= 235,
        sharpness: q.sharpness,
        brightness: q.brightness,
      },
    };
  } catch (err) {
    toast('Не удалось прочитать фото', 'bad');
    return null;
  }
}

function formDataWith(shot, fields = {}) {
  const fd = new FormData();
  fd.append('photo', shot.blob, 'shot.jpg');
  Object.entries(fields).forEach(([k, v]) => fd.append(k, v));
  return fd;
}

async function doEnroll() {
  if (S.busy) return;
  if (!S.shots.length) {
    toast('Нужен хотя бы один кадр', 'warn');
    return;
  }
  S.busy = true;
  render();

  const fd = new FormData();
  fd.append('full_name', S.enroll.full_name.trim());
  if (S.enroll.position) fd.append('position', S.enroll.position.trim());
  if (S.enroll.department) fd.append('department', S.enroll.department.trim());
  if (S.enroll.tab_number) fd.append('tab_number', S.enroll.tab_number.trim());
  fd.append('consent', String(S.enroll.consent));
  S.shots.forEach((s, i) => fd.append('photos', s.blob, `shot-${i}.jpg`));

  try {
    const res = await api.createEmployee(fd);
    toast(`Записан: ${res.full_name} · эталонов ${res.added_embeddings}`, 'ok');
    S.shots = [];
    S.enroll = { full_name: '', position: '', department: '', tab_number: '', consent: false };
    await Promise.all([loadEmployees(), loadHealth(), loadSettings()]);
  } catch (err) {
    const detail = err.detail;
    if (err.status === 409 && detail && detail.duplicates) {
      const who = detail.duplicates.map((d) => `${d.name} (${Number(d.score).toFixed(3)})`).join(', ');
      const add = window.confirm(
        `Похоже, этот человек уже записан: ${who}.\n\nДобавить кадры в его карточку?`
      );
      if (add) {
        const target = detail.duplicates[0];
        const extra = new FormData();
        S.shots.forEach((s, i) => extra.append('photos', s.blob, `shot-${i}.jpg`));
        try {
          const res = await api.addPhotos(target.employee_id, extra);
          toast(`Добавлено кадров: ${res.added_embeddings}`, 'ok');
          S.shots = [];
          await Promise.all([loadEmployees(), loadHealth(), loadSettings()]);
        } catch (e2) {
          toast(e2.message, 'bad');
        }
      }
    } else if (detail && detail.rejected) {
      const reasons = detail.rejected.flatMap((r) => r.reasons || []).slice(0, 2);
      toast(`Кадры не приняты: ${reasons.join(' ')}`, 'bad');
    } else {
      toast(err.message, 'bad');
    }
  } finally {
    S.busy = false;
    render();
  }
}

async function doIdentify(shot) {
  if (S.busy) return;
  S.busy = true;
  render();
  try {
    const res = await api.identify(formDataWith(shot, { save_event: 'true' }));
    S.lastIdentify = res;
    await Promise.all([loadEvents(), loadSettings(), loadHealth()]);
    if (res.decision === 'MATCH') toast('Совпало', 'ok');
    else if (res.decision === 'AMBIGUOUS') toast('Похожи двое — нужен ручной выбор', 'warn');
    else toast(res.reason || 'Не распознан', 'warn');
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    S.busy = false;
    render();
  }
}

async function doVerify(shot) {
  if (S.busy || !S.verifyEmployeeId) return;
  S.busy = true;
  render();
  try {
    const res = await api.verify(formDataWith(shot, { employee_id: S.verifyEmployeeId, save_event: 'true' }));
    S.lastVerify = res;
    await Promise.all([loadEvents(), loadSettings(), loadHealth()]);
    toast(res.decision === 'MATCH' ? 'Совпадение подтверждено' : (res.reason || 'Не совпало'),
      res.decision === 'MATCH' ? 'ok' : 'bad');
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    S.busy = false;
    render();
  }
}

async function doOverride(id) {
  const note = window.prompt('Комментарий к ручному подтверждению', 'проверено на месте');
  if (!note) return;
  try {
    await fetch(`${API_BASE}/events/${id}/override`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note }),
    });
    toast('Событие помечено MANUAL_OVERRIDE', 'ok');
    await loadEvents();
    render();
  } catch {
    toast('Не удалось обновить событие', 'bad');
  }
}

// ── события UI ───────────────────────────────────────────────────────────────
function bind() {
  document.addEventListener('click', async (ev) => {
    const go = ev.target.closest('[data-go]');
    if (go) {
      S.tab = go.dataset.go;
      render();
      return;
    }

    const tab = ev.target.closest('.tab');
    if (tab) {
      S.tab = tab.dataset.tab;
      if (S.tab === 'events') await loadEvents();
      if (S.tab === 'settings') await loadSettings();
      if (S.tab === 'lab') await loadLab();
      render();
      return;
    }

    const t = ev.target.closest('[data-act]');
    if (!t) return;
    const act = t.dataset.act;

    switch (act) {
      case 'cam-start': {
        S.camRequested = true;
        S.camError = '';
        await render();
        break;
      }
      case 'cam-flip':
        try {
          S.camRequested = true;
          await camera.switchFacing();
          await render();
          toast('Камера переключена');
        } catch (err) {
          toast(err.message, 'bad');
        }
        break;
      case 'shot': {
        const shot = await takeShot();
        if (!shot) break;
        // ракурс определяется по реальному углу головы, а не выбором кнопки
        const yaw = Math.round(S.liveYaw || 0);
        shot.yaw = yaw;
        shot.pose = Math.abs(yaw) < 20 ? 'front' : (yaw < 0 ? 'left' : 'right');
        shot.poseLabel = Math.abs(yaw) < 20
          ? 'Прямо'
          : (yaw < 0 ? `Влево ${Math.abs(yaw)}°` : `Вправо ${yaw}°`);
        S.shots.push(shot);
        if (!shot.quality.ok) {
          toast((shot.quality.reasons || [])[0] || 'Кадр лучше переснять', 'warn');
        } else {
          toast(`Сохранён ракурс: ${shot.poseLabel}`, 'ok');
        }
        render();
        break;
      }
      case 'shot-del':
        S.shots.splice(Number(t.dataset.idx), 1);
        render();
        break;
      case 'enroll-submit':
        await doEnroll();
        break;
      case 'emp-del': {
        const id = t.dataset.id;
        if (!window.confirm('Удалить сотрудника, его эталоны и образцы из тестовой базы?')) break;
        try {
          await api.deleteEmployee(id);
          toast('Удалён', 'ok');
          await Promise.all([loadEmployees(), loadHealth(), loadSettings()]);
          render();
        } catch (err) {
          toast(err.message, 'bad');
        }
        break;
      }
      case 'identify-shot': {
        const shot = await takeShot();
        if (shot) await doIdentify(shot);
        break;
      }
      case 'scan-identify': {
        if (S.lastScan && S.lastScan.blob) {
          const shot = { blob: S.lastScan.blob, dataUrl: S.lastScan.dataUrl, bytes: S.lastScan.blob.size, quality: { ok: true } };
          await doIdentify(shot);
        }
        break;
      }
      case 'verify-shot': {
        const shot = await takeShot();
        if (shot) await doVerify(shot);
        break;
      }
      case 'verify-select':
        S.verifyEmployeeId = t.value;
        break;
      case 'lab-employee':
        S.lab.employeeId = t.value;
        break;
      case 'lab-capture': {
        const shot = await takeShot();
        if (shot) await addLabSamples([shot]);
        break;
      }
      case 'lab-del': {
        try {
          await api.labDeleteSample(Number(t.dataset.id));
          toast('Образец удалён', 'ok');
          await loadLab();
          render();
        } catch (err) {
          toast(err.message, 'bad');
        }
        break;
      }
      case 'lab-promote': {
        try {
          const res = await api.labPromote(Number(t.dataset.id));
          toast(res.added_embedding ? 'Кадр добавлен в эталоны' : res.note, res.added_embedding ? 'ok' : 'warn');
          await Promise.all([loadEmployees(), loadHealth()]);
          await loadLab();
          render();
        } catch (err) {
          toast(err.message, 'bad');
        }
        break;
      }
      case 'lab-report':
        await loadLab(true);
        render();
        break;
      case 'lab-apply': {
        const thr = S.lab.report && S.lab.report.recommended_threshold;
        if (thr == null) break;
        if (!window.confirm(`Применить порог ${Number(thr).toFixed(2)}? Это изменит решения системы.`)) break;
        try {
          await api.labApply({});
          toast(`Порог применён: ${Number(thr).toFixed(2)}`, 'ok');
          await loadSettings();
          await loadLab(true);
          render();
        } catch (err) {
          toast(err.message, 'bad');
        }
        break;
      }
      case 'events-refresh':
        await loadEvents();
        render();
        break;
      case 'events-export': {
        const blob = new Blob([JSON.stringify(S.events, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `face-events-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
        a.click();
        URL.revokeObjectURL(url);
        break;
      }
      case 'event-approve':
        await doOverride(t.dataset.id);
        break;
      case 'th-range':
      case 'mg-range': {
        const key = t.dataset.key;
        if (key === 'threshold') $('#thVal').textContent = Number(t.value).toFixed(2);
        else $('#mgVal').textContent = Number(t.value).toFixed(2);
        break;
      }
      case 'th-save': {
        const th = Number($('[data-key="threshold"]').value);
        const mg = Number($('[data-key="margin"]').value);
        try {
          await api.setThresholds({ threshold: th, margin: mg });
          toast(`Порог ${th.toFixed(2)}, отрыв ${mg.toFixed(2)}`, 'ok');
          await loadSettings();
          render();
        } catch (err) {
          toast(err.message, 'bad');
        }
        break;
      }
      case 'th-apply-suggest': {
        const v = Number(t.textContent.match(/([0-9.]+)/)[1]);
        try {
          await api.setThresholds({ threshold: v });
          toast(`Порог ${v.toFixed(2)}`, 'ok');
          await loadSettings();
          render();
        } catch (err) {
          toast(err.message, 'bad');
        }
        break;
      }
      case 'gate-range': {
        const key = t.dataset.key;
        const label = $(`[data-gate-val="${key}"]`);
        if (label) label.textContent = key === 'min_det_score'
          ? Number(t.value).toFixed(2)
          : Number(t.value).toFixed(0);
        break;
      }
      case 'gate-save': {
        const payload = {};
        $$('[data-act="gate-range"]').forEach((el) => {
          payload[el.dataset.key] = Number(el.value);
        });
        try {
          await api.setQualityGates(payload);
          toast('Гейты качества сохранены', 'ok');
          await loadSettings();
          render();
        } catch (err) {
          toast(err.message, 'bad');
        }
        break;
      }
      case 'purge':
        try {
          const res = await api.purge();
          toast(`Удалено фото: ${res.removed}`, 'ok');
        } catch (err) {
          toast(err.message, 'bad');
        }
        break;
      default:
        break;
    }
  });

  document.addEventListener('change', async (ev) => {
    // поля ввода (в т.ч. чекбокс согласия) не имеют data-act — их тоже надо ловить
    const t = ev.target.closest('[data-act], [data-field]');
    if (!t) return;

    if (t.dataset.act === 'cam-file') {
      const file = t.files && t.files[0];
      if (!file) return;
      const shot = await shotFromFile(file);
      if (shot) {
        S.shots.push(shot);
        if (!shot.quality.ok) toast('Кадр смазан или тёмный — лучше переснять', 'warn');
        render();
      }
      t.value = '';
      return;
    }
    if (t.dataset.act === 'enroll-file') {
      const files = Array.from(t.files || []).slice(0, 5);
      t.value = '';
      if (!files.length) return;

      const yawNames = (y) => (Math.abs(y) < 20 ? 'Прямо' : (y < 0 ? `Влево ${Math.abs(Math.round(y))}°` : `Вправо ${Math.round(y)}°`));
      let added = 0;
      let rejected = 0;

      for (const file of files) {
        const shot = await shotFromFile(file);
        if (!shot) continue;

        // Ракурс считаем по самому фото: сервер возвращает угол головы,
        // поэтому человеку не нужно выбирать «влево/вправо» вручную.
        let yaw = 0;
        try {
          const fd = new FormData();
          fd.append('photo', shot.blob, 'upload.jpg');
          const res = await api.preview(fd);
          const q = res && res.quality;
          const pose = (q && q.pose) || null;
          yaw = pose ? pose.yaw : 0;
          shot.quality = q
            ? { ok: q.ok, reasons: q.reasons || [], metrics: q.metrics || {}, pose }
            : { ok: true, reasons: [] };
          shot.faces = res ? res.faces_count : 1;
          if (res && !res.detected) {
            rejected++;
            toast('На фото не найдено лицо', 'bad');
            continue;
          }
        } catch (err) {
          shot.quality = { ok: true, reasons: [] };
        }

        shot.yaw = Math.round(yaw);
        shot.pose = Math.abs(yaw) < 20 ? 'front' : (yaw < 0 ? 'left' : 'right');
        shot.poseLabel = yawNames(yaw);
        shot.fromFile = true;

        // 3D-маска — только для загруженного фото (по просьбе заказчика:
        // в живой камере достаточно овала, а сетка нужна при разборе фото).
        // Маска не должна ломать загрузку: кадр сохраняется и без неё.
        try {
          shot.mesh = await buildPhotoMesh(shot.dataUrl);
          shot.meshEdges = shot.mesh ? shot.mesh.edges.length : 0;
        } catch (err) {
          shot.mesh = null;
          shot.meshEdges = 0;
        }

        S.shots.push(shot);
        added++;
        if (!shot.quality.ok) {
          toast((shot.quality.reasons || [])[0] || 'Кадр желательно переснять', 'warn');
        }
      }

      if (added) {
        toast(`Добавлено кадров: ${added}${rejected ? `, без лица: ${rejected}` : ''}`, 'ok');
      }
      render();
      return;
    }
    if (t.dataset.act === 'sample-file') {
      const file = t.files && t.files[0];
      t.value = '';
      if (!file) return;
      const shot = await shotFromFile(file);
      if (shot) await addLabSamples([shot]);
      return;
    }
    if (t.dataset.act === 'scan-file') {
      const file = t.files && t.files[0];
      t.value = '';
      if (!file) return;
      const shot = await shotFromFile(file);
      if (shot) await scanPhoto(shot);
      return;
    }
    if (t.dataset.act === 'identify-file') {
      const file = t.files && t.files[0];
      if (!file) return;
      const shot = await shotFromFile(file);
      if (shot) await doIdentify(shot);
      t.value = '';
      return;
    }
    if (t.dataset.act === 'verify-file') {
      const file = t.files && t.files[0];
      if (!file) return;
      const shot = await shotFromFile(file);
      if (shot) await doVerify(shot);
      t.value = '';
      return;
    }
    if (t.dataset.act === 'verify-select') {
      S.verifyEmployeeId = t.value;
      return;
    }
    if (t.dataset.act === 'lab-employee') {
      S.lab.employeeId = t.value;
      return;
    }
    if (t.dataset.act === 'lab-file') {
      const files = Array.from(t.files || []).slice(0, 10);
      t.value = '';
      if (!files.length) return;
      const shots = [];
      for (const file of files) {
        const shot = await shotFromFile(file);
        if (shot) shots.push(shot);
      }
      if (shots.length) await addLabSamples(shots);
      return;
    }
    if (t.dataset.field === 'consent') {
      S.enroll.consent = t.checked;
      // не перерисовываем весь экран: иначе поток камеры перезапускается
      // и пользователь теряет кадр прямо в момент записи
      syncEnrollButton();
      return;
    }
  });

  document.addEventListener('input', (ev) => {
    const t = ev.target.closest('[data-field]');
    if (t && t.dataset.field && t.tagName === 'INPUT' && t.type !== 'checkbox') {
      S.enroll[t.dataset.field] = t.value;
      syncEnrollButton();
    }
  });
}

/** Состояние кнопки «Сохранить эталон» — без полной перерисовки экрана. */
function syncEnrollButton() {
  const btn = $('[data-act="enroll-submit"]');
  if (!btn) return;
  const can = S.enroll.full_name.trim().length >= 2 && S.enroll.consent && S.shots.length > 0 && !S.busy;
  btn.disabled = !can;
  const hint = $('#enrollHint');
  if (hint) {
    if (can) hint.textContent = '';
    else if (S.shots.length === 0) hint.textContent = 'Снимите хотя бы один кадр';
    else if (S.enroll.full_name.trim().length < 2) hint.textContent = 'Укажите ФИО';
    else if (!S.enroll.consent) hint.textContent = 'Отметьте согласие на обработку данных';
    else hint.textContent = '';
  }
}

function initTheme() {
  const saved = localStorage.getItem('face-theme');
  if (saved) document.documentElement.dataset.theme = saved;
  const btn = $('#themeBtn');
  const paint = () => {
    if (!btn) return;
    btn.innerHTML = icon(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon');
  };
  paint();
  if (!btn) return;
  btn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('face-theme', next);
    paint();
  });
}

function paintIcons() {
  $$('.tab__ico').forEach((el) => {
    el.innerHTML = icon(el.dataset.ico);
  });
}

// ── bootstrap ────────────────────────────────────────────────────────────────
(async function boot() {
  paintIcons();
  initTheme();
  bind();

  await Promise.all([loadHealth(), loadEmployees(), loadSettings()]);
  await render();

  // обновляем статус движка и счётчики периодически
  setInterval(async () => {
    if (S.tab === 'home') {
      await Promise.all([loadHealth(), loadSettings()]);
      if (S.tab === 'home') render();
    }
  }, 15000);

  window.addEventListener('beforeunload', () => {
    stopCamLoop();
    stopCamera();
  });
})();
