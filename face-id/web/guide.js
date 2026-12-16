/* Живой гид по лицу: mesh-каркас.

   Два источника точек:
   1. MediaPipe Face Mesh (468 точек, локально в браузере) — мимика: брови,
      веки, уши, открытый рот. Обновляется каждый кадр, без сети.
   2. Сервер 106 точек — запасной вариант, если Face Mesh недоступен
      (старое устройство без WASM).

   Каркас: рёбра строятся по связям из топологии MediaPipe, поэтому маска
   повторяет форму лица, а не рисует овал.
*/

/** Детерминированный псевдослучайный — сетка не должна дрожать между кадрами. */
function hash(i) {
  const x = Math.sin(i * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

/* Раскладка 2d106det (серверный запасной вариант).
   96..101 нижняя дуга губ, 102..105 верхняя — по ним видно раскрытие рта. */
export const GROUPS = {
  contour: Array.from({ length: 33 }, (_, i) => i),
  eyebrow_left: Array.from({ length: 10 }, (_, i) => 33 + i),
  eyebrow_right: Array.from({ length: 10 }, (_, i) => 43 + i),
  nose: Array.from({ length: 19 }, (_, i) => 53 + i),
  eye_left: Array.from({ length: 12 }, (_, i) => 72 + i),
  eye_right: Array.from({ length: 12 }, (_, i) => 84 + i),
  lips_lower: [96, 97, 98, 99, 100, 101],
  lips_upper: [102, 103, 104, 105],
  lips: Array.from({ length: 10 }, (_, i) => 96 + i),
};

/* Топология Face Mesh: какие точки соединять рёбрами.
   Полный граф 468×468 — это 100k линий, телефон умрёт. Берём осмысленные
   контуры: овал, брови, глаза, нос, губы и уши. */
const MESH_RINGS = {
  // контур лица (овал) — MediaPipe FACE_OVAL
  oval: [
    10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379,
    378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127,
    162, 21, 54, 103, 67, 109,
  ],
  left_eye: [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246],
  right_eye: [362, 382, 381, 380, 374, 373, 390, 249, 263, 466, 388, 387, 386, 385, 384, 398],
  left_brow: [46, 53, 52, 65, 55, 70, 63, 105, 66, 107],
  right_brow: [276, 283, 282, 295, 285, 300, 293, 334, 296, 336],
  lips_outer: [
    61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291,
    409, 270, 269, 267, 0, 37, 39, 40, 185,
  ],
  lips_inner: [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13, 82, 81, 80, 191],
  nose_bridge: [168, 6, 197, 195, 5, 4, 1, 2, 98, 327],
  nose_bottom: [98, 129, 49, 131, 134, 51, 281, 275, 278, 294, 327],
  // контур уха (левое/правое) — отдельной линией
  left_ear: [234, 93, 132, 58, 172, 136, 150, 149, 176, 148, 152],
  right_ear: [454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152],
};

const EAR_LEFT = MESH_RINGS.left_ear;
const EAR_RIGHT = MESH_RINGS.right_ear;
const LIPS_OUTER = MESH_RINGS.lips_outer;
const EYE_LEFT = MESH_RINGS.left_eye;
const EYE_RIGHT = MESH_RINGS.right_eye;
const BROW_LEFT = MESH_RINGS.left_brow;
const BROW_RIGHT = MESH_RINGS.right_brow;

/* Полная триангуляция лица.
   MediaPipe отдаёт её в FACE_LANDMARKS_TESSELATION; здесь — плоский список
   индексов по три, на случай если константа недоступна (старый бандл).
   Верхняя часть лица покрывается треугольниками по «сетке», что даёт сплошное
   полотно, а не отдельные линии. */
const FACE_TESSELATION = (() => {
  const out = [];
  const addTri = (a, b, c) => out.push(a, b, c);

  // основной контур
  const oval = MESH_RINGS.oval;
  // центральная вертикаль: лоб → нос → подбородок
  const spine = [10, 151, 9, 8, 168, 6, 197, 195, 5, 4, 1, 2, 98, 327, 326, 167, 164, 393, 152];
  // боковые «лучи» от оси к контуру
  const leftSide = [
    [127, 234], [162, 93], [21, 132], [54, 58], [103, 172], [67, 136],
    [109, 150], [338, 149], [297, 176], [332, 148],
  ];
  const rightSide = [
    [356, 454], [389, 323], [251, 361], [284, 288], [332, 397], [297, 365],
    [338, 379], [378, 400], [400, 377], [152, 148],
  ];

  // полотно: связываем ось с боками
  for (let i = 0; i < spine.length - 1; i++) {
    const a = spine[i];
    const b = spine[i + 1];
    const l = leftSide[Math.min(i, leftSide.length - 1)];
    const r = rightSide[Math.min(i, rightSide.length - 1)];
    addTri(a, b, l[1]);
    addTri(a, b, r[1]);
    addTri(a, l[1], r[1]);
  }
  // замыкаем контур треугольниками
  for (let i = 0; i < oval.length - 1; i++) {
    addTri(oval[i], oval[i + 1], spine[Math.floor((i / oval.length) * spine.length)]);
  }
  return out;
})();

/** Собрать рёбра из колец (каждое кольцо — замкнутая линия). */
export function meshEdgesFromTopology() {
  const edges = [];
  for (const ring of Object.values(MESH_RINGS)) {
    for (let i = 0; i < ring.length - 1; i++) {
      edges.push([ring[i], ring[i + 1]]);
    }
  }
  // поперечные связи: держат форму при повороте (глаз→бровь, рот→контур)
  const cross = [
    [33, 46], [133, 107], [362, 276], [263, 336],       // глаза → брови
    [61, 0], [291, 0],                                   // углы рта → центр
    [168, 6], [6, 197],                                  // переносица
    [152, 148], [152, 377],                              // подбородок → уши
    [234, 127], [454, 356],                              // уши → контур
  ];
  for (const [a, b] of cross) edges.push([a, b]);
  return edges;
}

const FACE_EDGES = meshEdgesFromTopology();

/**
 * Каркас из 468 точек Face Mesh по ВСТРОЕННОЙ триангуляции MediaPipe.
 *
 * Раньше рёбра собирались вручную из «колец» — из-за этого каркас был рваный
 * (кусок щеки, кусок глаза) и выглядел сломанным. MediaPipe отдаёт готовую
 * топологию FACE_LANDMARKS_TESSELATION: это полная сетка на всё лицо,
 * как на референсе. Берём её, а не выдумываем связи.
 */
export function buildMesh468(points, blendshapes, topology) {
  if (!points || points.length < 400) {
    return { nodes: [], edges: [], dense: false, source: 'none' };
  }

  const nodes = points.map((p) => ({ x: p.x, y: p.y, z: p.z || 0, k: 3 }));

  let edges = [];
  const tess = topology || FACE_TESSELATION;

  if (tess && tess.length) {
    // topology приходит и парами [a,b], и плоским списком [a,b,c, a,b,c,...] —
    // поддерживаем оба формата, иначе каркас молча остаётся пустым
    const seen = new Set();
    const push = (a, b) => {
      const x = Number(a);
      const y = Number(b);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (x >= nodes.length || y >= nodes.length) return;
      const key = x < y ? x + ',' + y : y + ',' + x;
      if (seen.has(key)) return;
      seen.add(key);
      edges.push([x, y]);
    };

    const isPairList = Array.isArray(tess[0]);
    if (isPairList) {
      for (const pair of tess) {
        if (Array.isArray(pair) && pair.length >= 2) push(pair[0], pair[1]);
      }
    } else {
      for (let i = 0; i + 2 < tess.length; i += 3) {
        push(tess[i], tess[i + 1]);
        push(tess[i + 1], tess[i + 2]);
        push(tess[i + 2], tess[i]);
      }
    }
  }

  // если топология недоступна — минимальный запасной контур
  if (!edges.length) {
    edges = FACE_EDGES.filter(([a, b]) => nodes[a] && nodes[b]);
  }

  return {
    nodes,
    edges,
    dense: true,
    source: 'facemesh',
    blendshapes: blendshapes || null,
    ears: { left: EAR_LEFT, right: EAR_RIGHT },
    lips: LIPS_OUTER,
    eyes: { left: EYE_LEFT, right: EYE_RIGHT },
    brows: { left: BROW_LEFT, right: BROW_RIGHT },
  };
}

/* --- запасной вариант: 106 точек сервера --- */

export function buildMesh(landmarks) {
  const primary = landmarks && (landmarks.primary || landmarks);
  if (!primary) return { nodes: [], edges: [], dense: false, source: 'none' };

  if (Array.isArray(primary.points) && primary.points.length >= 106) {
    return buildDense106(primary);
  }
  return buildSparse(primary);
}

function buildDense106(primary) {
  const pts = primary.points;
  const nodes = pts.map((p) => ({ x: p.x, y: p.y, k: 3 }));
  const edges = [];
  const add = (a, b) => edges.push([a, b]);

  const contour = GROUPS.contour;
  for (let i = 0; i < contour.length - 1; i++) add(contour[i], contour[i + 1]);
  for (const g of ['eyebrow_left', 'eyebrow_right', 'eye_left', 'eye_right']) {
    const idx = GROUPS[g];
    for (let i = 0; i < idx.length - 1; i++) add(idx[i], idx[i + 1]);
  }
  const nose = GROUPS.nose;
  for (let i = 0; i < Math.min(10, nose.length - 1); i++) add(nose[i], nose[i + 1]);

  const lower = GROUPS.lips_lower;
  const upper = GROUPS.lips_upper;
  for (let i = 0; i < upper.length; i++) {
    add(upper[i], lower[Math.min(lower.length - 1, i + 1)]);
  }
  for (let i = 0; i < lower.length - 1; i++) add(lower[i], lower[i + 1]);
  for (let i = 0; i < upper.length - 1; i++) add(upper[i], upper[i + 1]);
  add(upper[0], lower[0]);
  add(upper[upper.length - 1], lower[lower.length - 1]);

  const tie = (group, side) => {
    const g = GROUPS[group];
    if (!g.length || !side.length) return;
    add(g[Math.floor(g.length / 2)], side[Math.floor(side.length / 2)]);
  };
  tie('eyebrow_left', contour.slice(0, 8));
  tie('eyebrow_right', contour.slice(25, 33));
  tie('eye_left', contour.slice(2, 8));
  tie('eye_right', contour.slice(25, 31));
  tie('lips', contour.slice(13, 20));

  return { nodes, edges, dense: true, source: 'server106' };
}

function buildSparse(primary) {
  const pts = primary.points || {};
  const oval = pts.oval;
  const nodes = [];
  const edges = [];
  if (!oval) return { nodes, edges, dense: false, source: 'none' };

  const N_RING = 40;
  for (let i = 0; i < N_RING; i++) {
    const a = (i / N_RING) * Math.PI * 2;
    nodes.push({ x: oval.cx + Math.cos(a) * oval.rx, y: oval.cy + Math.sin(a) * oval.ry, k: 0 });
    edges.push([i, (i + 1) % N_RING]);
  }
  return { nodes, edges, dense: false, source: 'sparse5' };
}

function boundsOf(nodes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of nodes) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  return {
    cx: (minX + maxX) / 2,
    cy: (minY + maxY) / 2,
    rx: (maxX - minX) / 2 || 0.01,
    ry: (maxY - minY) / 2 || 0.01,
  };
}

export class FaceGuide {
  constructor(hostEl) {
    this.host = hostEl;
    this.canvas = null;
    this.ctx = null;
    this.last = null;
    this.ok = null;
    this._source = null;
    this._mirrored = true;
    this._mesh = null;
    this._phase = 0;
    this._raf = null;
    this._track = null;
    this._prevGray = null;
    this._topology = null;
    this._ensure();
  }

  _ensure() {
    if (!this.host || this.canvas) return;
    const c = document.createElement('canvas');
    c.className = 'cam__guideCanvas';
    this.host.appendChild(c);
    this.canvas = c;
    this.ctx = c.getContext('2d');
  }

  bind(hostEl) {
    this.host = hostEl;
    this.canvas = null;
    this.ctx = null;
    this._prevGray = null;
    if (hostEl) this._ensure();
    this.redraw();
  }

  setSourceSize(size) {
    if (!size || !size.w || !size.h) return;
    const prev = this._source;
    if (prev && prev.w === size.w && prev.h === size.h) return;
    this._source = size;
    this.redraw();
  }

  clear() {
    this.last = null;
    this.ok = null;
    this._mesh = null;
    this._track = null;
    this._prevGray = null;
    this.stopAnimation();
    this.redraw();
  }

  update(landmarks, qualityOk, mirrored = true) {
    this.last = landmarks;
    this.ok = qualityOk;
    this._mirrored = mirrored;
    this._mesh = landmarks ? buildMesh(landmarks) : null;
    this._track = null;
    this._prevGray = null;
    this.redraw();
  }

  /**
   * ЖИВОЙ режим: только овал лица. Никакой сетки — в камере она не нужна
   * и требует загрузки 15 МБ WASM. Здесь только рамка и угол поворота.
   */
  updateOval(bbox, yaw, qualityOk, mirrored = true) {
    this.last = null;
    this._oval = bbox || null;
    this._liveYaw = yaw || 0;
    this.ok = qualityOk;
    this._mirrored = mirrored;
    this._mesh = null;
    this.redraw();
  }

  clearOval() {
    this._oval = null;
    this._liveYaw = 0;
    this.redraw();
  }

  /**
   * Обновить каркас по локальному Face Mesh (468 точек).
   * Вызывается каждый кадр — поэтому мимика (брови, рот) живая, без сети.
   */
  updateFaceMesh(parsed, qualityOk, mirrored = true) {
    if (!parsed || !parsed.primary) return;
    this.last = null;                 // серверные 106 больше не главные
    this.ok = qualityOk;
    this._mirrored = mirrored;
    this._mesh = buildMesh468(parsed.primary, parsed.blendshapes, this._topology);
    this._blendshapes = parsed.blendshapes || null;
    this._track = null;               // локальные точки не нуждаются в трекере
    this._prevGray = null;
    this.redraw();
  }

  /** Передать готовую триангуляцию MediaPipe (плоский список индексов по три). */
  setTopology(triangles) {
    if (Array.isArray(triangles) && triangles.length) {
      this._topology = triangles;
    }
  }

  startAnimation() {
    if (this._raf) return;
    const FRAME_MS = 1000 / 24;
    let last = 0;
    const tick = (ts) => {
      if (ts - last >= FRAME_MS) {
        last = ts;
        this._phase = (this._phase || 0) + 0.03;
        this.redraw();
      }
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  stopAnimation() {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = null;
  }

  /** Локальный трекер: сдвиг лица по двум кадрам — каркас едет сразу. */
  trackVideo(video) {
    if (!video || !video.videoWidth) return;
    const W = 48, H = 48;
    if (!this._small) {
      this._small = document.createElement('canvas');
      this._small.width = W;
      this._small.height = H;
      this._smallCtx = this._small.getContext('2d', { willReadFrequently: true });
    }
    const ctx = this._smallCtx;
    ctx.drawImage(video, 0, 0, W, H);
    const { data } = ctx.getImageData(0, 0, W, H);
    const gray = new Uint8Array(W * H);
    for (let i = 0, p = 0; i < data.length; i += 4, p++) {
      gray[p] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    }
    if (!this._prevGray) {
      this._prevGray = gray;
      return;
    }
    const R = 3;
    let best = { dx: 0, dy: 0, sad: Infinity };
    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) {
        let sad = 0, n = 0;
        for (let y = 6; y < H - 6; y += 2) {
          for (let x = 6; x < W - 6; x += 2) {
            sad += Math.abs(gray[y * W + x] - this._prevGray[(y + dy) * W + (x + dx)]);
            n++;
          }
        }
        sad /= n || 1;
        if (sad < best.sad) best = { dx, dy, sad };
      }
    }
    this._prevGray = gray;
    if (!this._track) this._track = { dx: 0, dy: 0 };
    this._track.dx += best.dx / W;
    this._track.dy += best.dy / H;
    this._track.dx *= 0.92;
    this._track.dy *= 0.92;
  }

  _resize() {
    const rect = this.host.getBoundingClientRect();
    const dpr = Math.min(1.5, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    return { w, h };
  }

  _mapper(w, h) {
    const src = this._source;
    const t = this._track || { dx: 0, dy: 0 };
    return (nx0, ny0) => {
      const nx = nx0 + t.dx;
      const ny = ny0 + t.dy;
      if (!src) return [(this._mirrored ? 1 - nx : nx) * w, ny * h];
      const scale = Math.max(w / src.w, h / src.h);
      const drawW = src.w * scale;
      const drawH = src.h * scale;
      const offX = (w - drawW) / 2;
      const offY = (h - drawH) / 2;
      const x = this._mirrored ? (1 - nx) * drawW + offX : nx * drawW + offX;
      return [x, ny * drawH + offY];
    };
  }

  redraw() {
    if (!this.canvas || !this.ctx) return;
    const { w, h } = this._resize();
    const ctx = this.ctx;
    ctx.clearRect(0, 0, w, h);

    const rgb = this.ok === false ? [229, 72, 77] : [64, 196, 255];
    const accent = `rgb(${rgb.join(',')})`;
    const phase = this._phase || 0;
    const map = this._mapper(w, h);

    // ── ЖИВОЙ режим: овал лица, без сетки ────────────────────────────
    if (!this.last && !this._mesh) {
      const oval = this._oval;
      ctx.save();

      if (!oval) {
        const [ax, ay] = map(0.5, 0.46);
        ctx.strokeStyle = 'rgba(120,200,255,0.42)';
        ctx.lineWidth = 2;
        ctx.setLineDash([9, 11]);
        const rr = Math.min(w, h) * 0.3;
        ctx.beginPath();
        ctx.ellipse(ax, ay, rr * 0.78, rr, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
        this._label(ctx, w, h, 'Наведите камеру на лицо', accent);
        return;
      }

      const [cx, cy] = map(oval.x + oval.w / 2, oval.y + oval.h / 2);
      const scale = this._source
        ? Math.max(w / this._source.w, h / this._source.h)
        : 1;
      const rx = Math.abs((oval.w / 2) * (this._source ? this._source.w : 1) * scale * 1.15);
      const ry = Math.abs((oval.h / 2) * (this._source ? this._source.h : 1) * scale * 1.15);

      ctx.strokeStyle = `rgba(${rgb.join(',')},0.95)`;
      ctx.lineWidth = 2.5;
      ctx.shadowColor = accent;
      ctx.shadowBlur = 20;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();

      ctx.shadowBlur = 0;
      ctx.strokeStyle = `rgba(${rgb.join(',')},0.22)`;
      ctx.lineWidth = 1;
      ctx.setLineDash([6, 12]);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx * 1.06, ry * 1.06, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      this._corners(ctx, cx, cy, rx * 1.2, ry * 1.2, rgb);
      ctx.restore();

      const yaw = Math.round(this._liveYaw || 0);
      const text = Math.abs(yaw) < 15
        ? 'Смотрите прямо'
        : (yaw < 0 ? `Влево ${Math.abs(yaw)}°` : `Вправо ${yaw}°`);
      this._label(ctx, w, h, text, accent);
      return;
    }

    if (!this.last) {
      const [ax, ay] = map(0.5, 0.46);
      ctx.save();
      ctx.strokeStyle = 'rgba(120,200,255,0.45)';
      ctx.lineWidth = 2;
      ctx.setLineDash([8, 10]);
      const rr = Math.min(w, h) * 0.3;
      ctx.beginPath();
      ctx.ellipse(ax, ay, rr * 0.78, rr, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      this._label(ctx, w, h, 'Наведите камеру на лицо', accent);
      return;
    }

    const mesh = this._mesh || buildMesh(this.last);
    const primary = (this.last && (this.last.primary || this.last)) || null;
    const bbox = primary && primary.bbox ? primary.bbox : boundsOf(mesh.nodes);

    if (!mesh.nodes.length) {
      this._label(ctx, w, h, 'Лицо захвачено', accent);
      return;
    }

    // --- каркас: рёбра ---
    ctx.save();
    ctx.strokeStyle = `rgba(${rgb.join(',')},0.55)`;
    ctx.lineWidth = 1;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 6;
    ctx.beginPath();
    for (const [a, b] of mesh.edges) {
      const na = mesh.nodes[a];
      const nb = mesh.nodes[b];
      if (!na || !nb) continue;
      const [x1, y1] = map(na.x, na.y);
      const [x2, y2] = map(nb.x, nb.y);
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
    }
    ctx.stroke();
    ctx.restore();

    // --- скан-линия ---
    if (bbox) {
      const [bx, by] = map(bbox.x + bbox.w / 2, bbox.y);
      const [, by2] = map(bbox.x + bbox.w / 2, bbox.y + bbox.h);
      const halfW = (bbox.w / 2) * w * 1.1;
      const scanY = by + ((phase * 0.5) % 1) * (by2 - by);
      const grad = ctx.createLinearGradient(0, scanY - 20, 0, scanY + 20);
      grad.addColorStop(0, 'rgba(120,210,255,0)');
      grad.addColorStop(0.5, 'rgba(160,230,255,0.25)');
      grad.addColorStop(1, 'rgba(120,210,255,0)');
      ctx.save();
      ctx.fillStyle = grad;
      ctx.fillRect(bx - halfW, scanY - 20, halfW * 2, 40);
      ctx.strokeStyle = 'rgba(190,240,255,0.85)';
      ctx.lineWidth = 1.1;
      ctx.shadowColor = accent;
      ctx.shadowBlur = 12;
      ctx.beginPath();
      ctx.moveTo(bx - halfW * 0.9, scanY);
      ctx.lineTo(bx + halfW * 0.9, scanY);
      ctx.stroke();
      ctx.restore();
    }

    // --- точки ---
    for (const node of mesh.nodes) {
      const [x, y] = map(node.x, node.y);
      if (node.k === 3) {
        const pulse = 0.75 + 0.25 * Math.sin(phase * 2.2 + (x + y) * 0.01);
        ctx.fillStyle = `rgba(230,248,255,${pulse})`;
        ctx.beginPath();
        ctx.arc(x, y, 1.35, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.globalAlpha = 0.4;
        ctx.fillStyle = `rgba(${rgb.join(',')},0.9)`;
        ctx.beginPath();
        ctx.arc(x, y, 1.1, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }

    // --- ключевые точки (глаза и уши) — ярче ---
    const highlight = mesh.source === 'facemesh'
      ? {
          eye_left: MESH_RINGS.left_eye,
          eye_right: MESH_RINGS.right_eye,
          left_ear: MESH_RINGS.left_ear,
          right_ear: MESH_RINGS.right_ear,
        }
      : {
          eye_left: GROUPS.eye_left,
          eye_right: GROUPS.eye_right,
        };
    for (const idx of Object.values(highlight)) {
      for (const i of idx) {
        const node = mesh.nodes[i];
        if (!node) continue;
        const [x, y] = map(node.x, node.y);
        ctx.save();
        ctx.shadowColor = '#FFFFFF';
        ctx.shadowBlur = 10;
        ctx.fillStyle = '#FFFFFF';
        ctx.beginPath();
        ctx.arc(x, y, 1.9, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    if (bbox) {
      const [cx, cy] = map(bbox.x + bbox.w / 2, bbox.y + bbox.h / 2);
      this._corners(ctx, cx, cy, (bbox.w / 2) * w * 1.15, (bbox.h / 2) * h * 1.15, rgb);
    }
    this._label(ctx, w, h, this.ok === false ? 'Поправьте положение' : 'Лицо захвачено', accent);
  }

  _corners(ctx, cx, cy, rx, ry, rgb) {
    const arm = Math.min(Math.abs(rx), Math.abs(ry)) * 0.26;
    const xs = [cx - Math.abs(rx), cx + Math.abs(rx)];
    const ys = [cy - Math.abs(ry), cy + Math.abs(ry)];
    ctx.save();
    ctx.strokeStyle = `rgba(${rgb.join(',')},0.95)`;
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const px = sx < 0 ? xs[0] : xs[1];
      const py = sy < 0 ? ys[0] : ys[1];
      ctx.beginPath();
      ctx.moveTo(px, py + sy * arm);
      ctx.lineTo(px, py);
      ctx.lineTo(px - sx * arm, py);
      ctx.stroke();
    }
    ctx.restore();
  }

  _label(ctx, w, h, text, color) {
    const fs = Math.max(11, Math.round(w * 0.032));
    ctx.save();
    ctx.font = `600 ${fs}px Inter, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillStyle = color;
    ctx.shadowColor = 'rgba(0,0,0,0.65)';
    ctx.shadowBlur = 8;
    ctx.fillText(text, w / 2, h * 0.05);
    ctx.restore();
  }
}

/** Отрисовать каркас поверх готового снимка (превью результата). */
export function drawLandmarksOnCanvas(canvas, landmarks, qualityOk) {
  if (!canvas || !landmarks) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const rgb = qualityOk === false ? [229, 72, 77] : [64, 196, 255];
  const mesh = buildMesh(landmarks);
  if (!mesh.nodes.length) return;
  const at = (n) => [n.x * w, n.y * h];

  ctx.save();
  ctx.strokeStyle = `rgba(${rgb.join(',')},0.5)`;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (const [a, b] of mesh.edges) {
    const na = mesh.nodes[a];
    const nb = mesh.nodes[b];
    if (!na || !nb) continue;
    const [x1, y1] = at(na);
    const [x2, y2] = at(nb);
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
  }
  ctx.stroke();
  ctx.restore();

  for (const node of mesh.nodes) {
    const [x, y] = at(node);
    ctx.fillStyle = node.k === 3 ? 'rgba(235,250,255,0.95)' : `rgba(${rgb.join(',')},0.8)`;
    ctx.beginPath();
    ctx.arc(x, y, node.k === 3 ? 1.5 : 1.1, 0, Math.PI * 2);
    ctx.fill();
  }
}
