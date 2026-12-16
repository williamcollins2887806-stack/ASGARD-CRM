/**
 * ASGARD OIL — игровой цикл.
 * Связывает состояние, экономику, рендер и ввод. Без фреймворков.
 */

import {
  tapPerHit, idlePerSec, tankCap, totals, sellValue, rigCost, tierCost, moduleCost,
  tickRig, offlineGain, MAX_TIER, RAGE_MAX, RAGE_PER_TAP, SHOUT_MS, RAGE_COOLDOWN_MS, TIER_NAMES, MODULES,
  reservoirCost, reservoirHours, fieldCap, RESERVOIR_MAX, newRig,
} from './core/econ.js';
import {
  freshState, load, save, applyOffline, sellAll, reset, SAVE_KEY,
  capacityOf, tickField, jarlMult,
} from './core/state.js';
import {
  LOCATIONS, locationById, locationIndex, unlockState, fieldPower,
} from './core/locations.js';
import * as sound from './core/sound.js';
import { DEFAULT_GEOM, step } from './core/kinematics.js';
import { Camera, Particles, drawParallaxLayer } from './render/field.js';
import { drawBackdrop } from './render/sky.js';
import { drawRigVector, RIG_ART_BOUNDS, rigFitFor } from './render/rigVector.js';
import { slotFor, cameraFactor, drawOrder, hitOrder, MAX_RIGS, canBuyRig } from './render/layout.js';
import { VikingRenderer } from './render/viking.js';
import { JARLS, jarlById } from './core/jarls.js';

const RPM = 9;
const TICK_MS = 1000 / 60;

export class Game {
  constructor({ canvas, overlays, store }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.ui = overlays;
    this.store = store;

    this.state = load(store) || freshState();
    this.camera = new Camera();
    this.particles = new Particles(160);
    this.images = new Map();
    this.loading = new Map();

    this.theta = 0;
    this.animSec = 0;
    this.prevPhi = null;
    this.lastUpstroke = true;
    this.last = 0;
    this.saveAcc = 0;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.view = { w: 0, h: 0 };

    this.boss = new VikingRenderer({
      ctx: this.ctx,
      loader: (p) => this.image(p),
      who: this.state.jarlId || 'brigadier',
      back: true,
      // наличие кадра со спины берём из манифеста, а не пробным 404-запросом
      hasAsset: (key) => this.hasAsset(key),
    });

    // буровики: три разных викинга, ставятся по очереди
    this.drillers = ['driller-a', 'driller-b', 'driller-c'].map((who) => new VikingRenderer({
      ctx: this.ctx,
      loader: (p) => this.image(p),
      who,
    }));
    this.drillerCache = new Map();

    this.onResize = this.onResize.bind(this);
    this.loop = this.loop.bind(this);
    this.onPointer = this.onPointer.bind(this);
  }

  // ── ресурсы ────────────────────────────────────────────────────────────────
  /**
   * Есть ли файл в паке. Спрашиваем манифест, а не сервер: пробный запрос
   * отсутствующего кадра даёт 404 в консоль на каждом кадре и валит гейт.
   */
  hasAsset(rel) {
    return !!this.assetKeys?.has(rel.replace(/\.webp$/, ''));
  }

  image(rel) {
    const key = rel;
    if (this.images.has(key)) return this.images.get(key);
    // файла нет на диске — запоминаем, чтобы не долбить сервер 404 каждый кадр
    if (this.missing?.has(key)) return null;
    if (this.loading.has(key)) return null;
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => { this.images.set(key, img); this.loading.delete(key); };
    img.onerror = () => {
      this.loading.delete(key);
      this.missing = this.missing || new Set();
      this.missing.add(key);
    };
    this.loading.set(key, true);
    // абсолютный путь от модуля: кадры снимаются со /demo/, относительный давал 404
    img.src = new URL(`../assets/${rel}`, import.meta.url).href;
    return img;
  }

  // ── жизненный цикл ────────────────────────────────────────────────────────
  start() {
    this.onResize();
    // Двойной замер: первый кадр может прийти до применения CSS-анимации
    // входа, из-за чего поле на миг рисовалось в масштабе всего экрана.
    requestAnimationFrame(() => this.onResize());
    window.addEventListener('resize', this.onResize);
    window.addEventListener('orientationchange', () => setTimeout(() => this.onResize(), 120));
    this.canvas.addEventListener('pointerdown', this.onPointer);
    this.loadManifest();
    // звук включаем по первому жесту: до него браузер блокирует AudioContext
    sound.configure({
      sound: this.state.settings?.sound !== false,
      music: this.state.settings?.music === true,
    });
    const unlock = () => {
      sound.unlockAudio();
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
    window.addEventListener('pointerdown', unlock, { once: true });
    window.addEventListener('keydown', unlock, { once: true });

    const off = applyOffline(this.state, Date.now());
    if (off) this.showOffline(off);

    // серверный прогресс: начисление офлайна считает сервер по last_sync_at,
    // клиентское «я отсутствовал 8 часов» не принимается.
    // Сначала пробуем восстановить поле на новом устройстве, потом шлём снимок.
    this.restoreFromServer()
      .catch(() => false)
      .then(() => this.syncServer())
      .then((st) => {
        if (st) this.ui.render(this.state, this);
      });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.syncServer();
    });

    this.stashCurrentField();
    this.ui.render(this.state, this);
    // Один раз после обновления показываем заставку с ярлами-директорами.
    try {
      if (!localStorage.getItem('asgard-oil-jarls-splash-v1')) {
        localStorage.setItem('asgard-oil-jarls-splash-v1', '1');
        setTimeout(() => this.ui.openJarls?.(), 450);
      }
    } catch { /* ignore */ }
    requestAnimationFrame(this.loop);
  }

  /**
   * Список кадров из манифеста арт-пака. Нужен, чтобы не запрашивать
   * отсутствующие файлы: 404 в консоли валит гейт визуальной приёмки.
   */
  loadManifest() {
    this.assetKeys = new Set();
    fetch(new URL('../assets/manifest.json', import.meta.url).href)
      .then((r) => (r.ok ? r.json() : null))
      .then((m) => {
        this.manifest = m;
        for (const a of m?.assets || []) this.assetKeys.add(a.key);
        // Предзагрузка поз ярла: иначе первый крик на долю секунды
        // откатывался на старый sheet из трёх фигур.
        [
          'people/brigadier-back-idle.webp',
          'people/brigadier-back-pull.webp',
          'people/brigadier-back-shout.webp',
          'people/brigadier-shout.webp',
          'people/brigadier-idle.webp',
          'people/brigadier-pull.webp',
        ].forEach((p) => this.image(p));
      })
      .catch(() => { /* манифеста нет — работаем без подсказок */ });
  }

  onResize() {
    const rect = this.canvas.getBoundingClientRect();
    // До применения CSS (шрифты, safe-area) rect бывает 0 или во весь экран —
    // тогда игра «растягивалась» так, что качалка занимала весь дисплей.
    // Берём размер контейнера, а если и он пуст — текущий view.
    const host = this.canvas.parentElement?.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width || host?.width || this.view.w || window.innerWidth));
    const h = Math.max(1, Math.round(rect.height || host?.height || this.view.h || window.innerHeight));
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.view = { w, h };
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    // смена размера обнуляет плавный масштаб — иначе качалка «прыгает»
    this.rigScale = [];
  }

  // ── ввод ──────────────────────────────────────────────────────────────────
  onPointer(ev) {
    const rect = this.canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;

    // ярл: тап по нему даёт нефть
    const bossPos = this.bossScreenPos();
    const dBoss = Math.hypot((sx - bossPos.x) / 1.0, (sy - (bossPos.y - bossPos.h * 0.45)) / 1.0);
    if (dBoss < bossPos.r * 1.5) {
      this.tap(sx, sy);
      return;
    }

    // качалка: тап делает её активной И качает.
    // Раньше брали ПЕРВУЮ попавшую в бокс качалку, а боксы соседей
    // перекрываются — тап по одной выбирал другую, и казалось, что
    // «тап качает все качалки». Теперь выбираем БЛИЖАЙШУЮ к точке тапа.
    const play = this.playRect();
    const slots = this.rigScreenSlots(play, 0);
    let best = -1;
    let bestDist = Infinity;
    for (const idx of hitOrder(this.state.rigs.length)) {
      const sl = slots[idx];
      const halfW = (sl.fit.w * sl.scale) / 2;
      const top = sl.y - sl.fit.h * sl.scale;
      const inside = sx > sl.x - halfW && sx < sl.x + halfW
        && sy > top && sy < sl.y + 6 * sl.scale;
      if (!inside) continue;
      // нормализуем расстояние по размерам бокса: дальняя качалка меньше,
      // и «ближайшая» должна считаться в её собственных координатах
      const dx = Math.abs(sx - sl.x) / Math.max(1, halfW);
      const dy = Math.abs(sy - (sl.y - sl.fit.h * sl.scale * 0.5)) / Math.max(1, sl.fit.h * sl.scale * 0.5);
      const dist = dx * dx + dy * dy;
      if (dist < bestDist) { bestDist = dist; best = idx; }
    }
    if (best >= 0) {
      // Раньше тап по качалке ТОЛЬКО выбирал её, и добычи не было: игрок
      // видел то 80, то 20 баррелей — зависело от того, попал он в качалку
      // или в пустое поле, и какая качалка была активной. Теперь выбранная
      // качалка сразу и качается, и даёт видимый отклик именно она.
      if (best !== this.state.activeRig) this.state.activeRig = best;
      this.tap(sx, sy, best);
      return;
    }

    // пустой тап по полю — тоже качаем активную
    this.tap(sx, sy);
  }

  /**
   * Верх нижней панели HUD в пикселях canvas.
   *
   * Раньше здесь стояла доля 0.1623 «по замеру 137 из 844». На другом
   * телефоне панель занимает больше (safe-area, перенос строк) — и мастер
   * уходил под неё: видно было только по пояс. Меряем живую панель.
   */
  panelTop() {
    const root = this.canvas?.parentElement;
    const panel = root?.querySelector?.('.ao-bottom');
    if (panel) {
      const r = panel.getBoundingClientRect();
      if (r.height > 0) {
        const hostR = this.canvas.getBoundingClientRect();
        return Math.max(0, r.top - hostR.top);
      }
    }
    return this.view.h * (1 - 0.1623);
  }

  bossScreenPos() {
    const rect = this.playRect();
    const { h: H } = this.view;
    // Мастер стоит по центру, лицом к бригаде, и впереди всех: его подошвы
    // на линии нижней панели, но НЕ под ней — иначе фигура обрезана.
    //
    // Рост привязан к ВЫСОТЕ поля, а не к отъезду камеры. Раньше здесь был
    // cameraFactor(n): при 11 качалках ярл сжимался до 103 px и его портрет
    // (аспект 1.6) превращался в узкую полоску — фигура «резалась по бокам».
    // Качалки при этом уже уменьшаются сами, множить сжатие не нужно.
    const h = Math.max(120, Math.min(rect.h * 0.42, 260));

    // подошвы ставим на 2 px выше панели: тень остаётся видна, ноги целы
    const panel = this.panelTop();
    const feet = Math.min(H - 2, panel - 2);
    return {
      x: rect.x + rect.w / 2,
      y: feet,
      r: h * 0.42,
      h,
    };
  }

  /** Буровик для качалки: три викинга по кругу, у каждой свой. */
  drillerFor(index) {
    return this.drillers[index % this.drillers.length];
  }

  tap(sx, sy, rigIndex = null) {
    const idx = rigIndex == null ? this.state.activeRig : rigIndex;
    const rig = this.state.rigs[idx];
    if (!rig) return;
    const shout = Date.now() < this.state.shoutUntil;
    const gain = tapPerHit(rig, shout) * jarlMult(this.state).tap;
    const cap = capacityOf(this.state);
    const stored = this.state.stored || 0;

    // Бак НЕЛЬЗЯ перелить: ёмкость — это физический объём резервуара,
    // и «5.65K при баке 4.03K» ломало и смысл прокачки, и цифру на HUD.
    // Раньше здесь стояло «тап не упирается в потолок» — игрок качал
    // бесконечно и не видел, зачем покупать резервуар.
    if (stored >= cap) {
      this.state.stats.taps += 1; // нажатие всё равно считается
      this.ui.toast('Резервуар полон — слей нефть');
      this.ui.floatText(sx, sy, 'полно', 'oil');
      this.ui.render(this.state, this);
      return;
    }

    const added = Math.min(gain, cap - stored);
    this.state.stored = stored + added;
    this.state.stats.taps += 1;
    sound.tap();

    // Ярость: не копится во время крика и ещё RAGE_COOLDOWN_MS после него.
    // Иначе при быстром тапе крик вспыхивал каждые ~100 ударов.
    const now = Date.now();
    const shouting = now < this.state.shoutUntil;
    const cooling = now < (this.state.rageReadyAt || 0);
    if (!shouting && !cooling) {
      this.state.rage = Math.min(RAGE_MAX, (this.state.rage || 0) + RAGE_PER_TAP);
      if (this.state.rage >= RAGE_MAX) {
        this.state.rage = 0;
        this.state.shoutUntil = now + SHOUT_MS;
        this.state.rageReadyAt = this.state.shoutUntil + RAGE_COOLDOWN_MS;
        this.state.stats.shouts += 1;
        this.boss.pose = 'shout';
        sound.shout();
        this.ui.toast('Ярл орёт: качаем!');
      }
    }

    this.particles.burst(sx, sy, 'oil', 5, { spread: 60, lift: 80, size: 9 });
    this.ui.floatText(sx, sy, `+${gain.toFixed(1)}`, 'oil');
    // Отклик ИМЕННО на ту качалку, по которой тапнули: подпрыгивание и
    // вспышка. Без этого все качалки качаются сами по себе, и кажется,
    // будто тап качает их все разом.
    this.rigKick = this.rigKick || {};
    this.rigKick[idx] = performance.now();
    this.ui.render(this.state, this);
  }

  selectRig(index) {
    if (index < 0 || index >= this.state.rigs.length) return;
    this.state.activeRig = index;
    this.particles.burst(this.view.w / 2, this.view.h * 0.5, 'spark', 4, { spread: 40, size: 10 });
    this.ui.render(this.state, this);
  }

  // ── действия ──────────────────────────────────────────────────────────────
  sell() {
    const res = sellAll(this.state);
    if (!res.runes) { this.ui.toast('Резервуар пуст'); return; }
    sound.collect();
    // на сервере сбор фиксирует сам сервер и обнуляет notified_full_at,
    // иначе пуш «хранилища полны» не придёт за следующее заполнение
    this.collectServer();
    this.particles.burst(this.view.w / 2, this.view.h * 0.4, 'spark', 12, { spread: 160, size: 12 });
    this.ui.toast(`+${res.runes} рун`);
    this.ui.render(this.state, this);
    save(this.store, this.state);
  }

  buyTier() {
    const rig = this.state.rigs[this.state.activeRig];
    if (!rig || rig.tier >= MAX_TIER) return;
    const cost = tierCost(rig.tier, rig.index, this.state.currentLocation);
    if (this.state.runes < cost) { this.ui.toast(`Нужно ${cost} рун`); return; }

    this.state.runes -= cost;
    rig.tier += 1;
    this.touchLocationTier();
    sound.upgrade();
    // сервер узнаёт о покупке снимком, а не отдельным роутом: источник
    // истины по полю — клиент, сервер хранит копию для рейтинга
    this.syncServer();
    this.particles.burst(this.view.w / 2, this.view.h * 0.55, 'spark', 14, { spread: 180, size: 12 });
    this.ui.toast(`Ступень ${rig.tier}: ${TIER_NAMES[rig.tier - 1]}`);
    this.ui.render(this.state, this);
    save(this.store, this.state);
  }

  buyRig() {
    const index = this.state.rigs.length + 1;
    if (!canBuyRig(this.state.rigs.length)) { this.ui.toast(`На этом поле ${MAX_RIGS} качалок — предел`); return; }
    const cost = rigCost(index, this.state.currentLocation);
    if (this.state.runes < cost) { this.ui.toast(`Нужно ${cost} рун`); return; }

    this.state.runes -= cost;
    this.state.rigs.push(newRig(index, this.state.currentLocation));
    this.state.activeRig = this.state.rigs.length - 1;
    this.syncServer();
    this.ui.toast('Новая качалка встала на поле');
    this.ui.render(this.state, this);
    save(this.store, this.state);
  }

  buyModule(key) {
    const rig = this.state.rigs[this.state.activeRig];
    if (!rig) return;
    const level = rig.mods[key] || 0;
    if (level >= MODULES[key].max) return;
    const cost = moduleCost(level);
    // модули покупаются нефтью из общего резервуара поля
    if ((this.state.stored || 0) < cost) { this.ui.toast(`Нужно ${cost} баррелей в резервуаре`); return; }

    this.state.stored -= cost;
    rig.mods[key] = level + 1;
    this.syncServer();
    this.ui.toast(`${MODULES[key].name} ур. ${level + 1}`);
    this.ui.render(this.state, this);
    save(this.store, this.state);
  }

  /** Прокачка общего резервуара поля. */
  buyReservoir() {
    const cost = reservoirCost(this.state.reservoirLevel);
    if (cost == null) { this.ui.toast('Резервуар на максимуме'); return; }
    if (this.state.runes < cost) { this.ui.toast(`Нужно ${cost} рун`); return; }

    this.state.runes -= cost;
    this.state.reservoirLevel += 1;
    this.syncServer();
    this.ui.toast(`Резервуар ${this.state.reservoirLevel}: держит ${reservoirHours(this.state.reservoirLevel, this.state.effLevel)} ч`);
    this.ui.render(this.state, this);
    save(this.store, this.state);
  }

  /** Запомнить максимальную достигнутую ступень на текущей локации. */
  touchLocationTier() {
    const id = this.state.currentLocation;
    const maxTier = this.state.rigs.reduce((m, r) => Math.max(m, r.tier), 0);
    this.state.unlocked[id] = Math.max(this.state.unlocked[id] || 0, maxTier);
  }

  /** Открыть локацию: проверить условие и списать руны. */
  unlockLocation(id) {
    const loc = locationById(id);
    if (!loc || this.state.unlocked[id] != null) return false;
    const st = unlockState(loc, {
      rigs: this.state.rigs,
      runes: this.state.runes,
      unlocked: this.state.unlocked,
      fieldTiers: this.state.unlocked,
    });
    if (!st.ok) {
      const left = st.progress.filter((p) => !p.done).map((p) => p.text).join(', ');
      this.ui.toast(`Закрыто: нужно ${left}`);
      return false;
    }
    if (loc.unlock?.runes) this.state.runes -= loc.unlock.runes;
    this.state.unlocked[id] = 0;
    this.ui.toast(`${loc.name} открыта`);
    this.ui.render(this.state, this);
    save(this.store, this.state);
    return true;
  }

  /** Кладёт текущее поле в кэш локаций — иначе переезд затирает качалки. */
  stashCurrentField() {
    const id = this.state.currentLocation;
    if (!id) return;
    this.state.fieldsByLocation = this.state.fieldsByLocation || {};
    this.state.fieldsByLocation[id] = {
      rigs: (this.state.rigs || []).map((r) => ({ ...r, mods: { ...(r.mods || {}) } })),
      activeRig: this.state.activeRig || 0,
    };
    const maxTier = (this.state.rigs || []).reduce((m, r) => Math.max(m, Number(r.tier) || 1), 0);
    this.state.unlocked[id] = Math.max(this.state.unlocked[id] || 0, maxTier);
  }

  applyFieldSnapshot(id, rigs, activeRig = 0) {
    const list = (rigs && rigs.length)
      ? rigs.map((r, i) => ({
        id: r.id || `rig-${i + 1}`,
        index: r.index || r.slot || (i + 1),
        location: id,
        tier: Math.min(6, Math.max(1, Number(r.tier) || 1)),
        stored: 0,
        mods: {
          motor: Number(r.mods?.motor) || 0,
          drill: Number(r.mods?.drill) || 0,
          tank: Number(r.mods?.tank) || 0,
        },
      }))
      : [newRig(1, id)];
    this.state.rigs = list;
    this.state.activeRig = Math.max(0, Math.min(list.length - 1, activeRig || 0));
    this.state.fieldsByLocation = this.state.fieldsByLocation || {};
    this.state.fieldsByLocation[id] = { rigs: list, activeRig: this.state.activeRig };
  }

  /** Перейти на локацию. Своё поле качалок у каждой локации — храним в fieldsByLocation. */
  async switchLocation(id) {
    const loc = locationById(id);
    if (this.state.unlocked[id] == null) { this.ui.toast('Локация ещё закрыта'); return; }
    if (this.state.currentLocation === id) return;

    // Непроданная нефть сгорает при переезде (так же на сервере /field/switch).
    if ((this.state.stored || 0) > 0) {
      this.ui.toast('Слей нефть перед переездом — бак обнулится');
    }

    this.stashCurrentField();
    await this.syncServer?.().catch?.(() => null);

    if (this.hasServer()) {
      try {
        const st = await this.api('/field/switch', {
          method: 'POST',
          body: JSON.stringify({ location: id }),
        });
        if (st?.rigs) {
          this.state.currentLocation = id;
          this.state.field = { id, name: loc.name };
          this.state.stored = Number(st.player?.stored) || 0;
          this.state.reservoirLevel = Number(st.player?.reservoirLevel) || this.state.reservoirLevel;
          this.applyFieldSnapshot(id, st.rigs, 0);
          this.state.stage = id;
          this.rigScale = [];
          this.prevPhiRig = [];
          this.ui.toast(`Перешли: ${loc.name}`);
          this.ui.render(this.state, this);
          save(this.store, this.state);
          return;
        }
      } catch {
        /* офлайн-путь ниже */
      }
    }

    const cached = this.state.fieldsByLocation?.[id];
    this.state.currentLocation = id;
    this.state.field = { id, name: loc.name };
    this.state.stored = 0;
    this.applyFieldSnapshot(id, cached?.rigs, cached?.activeRig || 0);
    this.state.stage = id;
    this.rigScale = [];
    this.prevPhiRig = [];
    this.ui.toast(`Перешли: ${loc.name}`);
    this.ui.render(this.state, this);
    save(this.store, this.state);
  }

  hireEff() {
    const cost = 20 + this.state.effLevel * 25;
    if (this.state.runes < cost) { this.ui.toast(`Нужно ${cost} рун`); return; }
    this.state.runes -= cost;
    this.state.effLevel += 1;
    this.ui.toast('Офлайн-эффективность выросла');
    this.ui.render(this.state, this);
    save(this.store, this.state);
  }

  hardReset() {
    // Серверную копию тоже стираем: иначе снимок останется, а рейтинг и пуш
    // продолжат считать по старому полю. Сервер прогресс вниз не отдаёт,
    // поэтому вернуть его на клиент он не сможет.
    if (this.hasServer()) {
      this.api('/reset', { method: 'POST', body: JSON.stringify({}) }).catch(() => {});
    }
    reset(this.store);
    this.state = freshState();
    this.ui.render(this.state, this);
    this.ui.toast('Промысел с нуля');
  }

  // ── сервер (если игра открыта под авторизацией) ───────────────────────────
  /**
   * Токен авторизации. Игра живёт внутри CRM, поэтому годятся оба токена:
   * field_token (мобильное приложение рабочего) и asgard_token (десктоп).
   * Раньше читался только field_token — в десктопной CRM его не пишут,
   * и весь серверный прогресс молча выключался.
   */
  fieldToken() {
    try {
      return localStorage.getItem('field_token')
        || localStorage.getItem('asgard_token')
        // мобильное приложение CRM пишет авторизацию в auth_token;
        // без этого прогресс с сервера не подтягивался и поле «обнулялось»
        || localStorage.getItem('auth_token')
        || null;
    } catch {
      return null;
    }
  }

  /** Есть ли авторизация: без неё игра работает локально, без сервера. */
  hasServer() {
    return !!this.fieldToken();
  }

  async api(path, opts = {}) {
    const token = this.fieldToken();
    if (!token) return null;
    const res = await fetch(`/api/oil${path}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(opts.headers || {}),
      },
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  }

  /**
   * Отправляет снимок прогресса на сервер (только ВВЕРХ).
   *
   * Прогресс поля живёт локально: тапы и пассив считаются в браузере.
   * Сервер хранит копию для рейтинга и пуша и НЕ отдаёт её обратно —
   * иначе он затирал бы более свежее локальное состояние (так и было:
   * 12 качалок превращались в одну, а проданные баррели «оживали»).
   */
  async syncServer() {
    if (!this.hasServer()) return null;
    try {
      const rigs = this.state.rigs.map((r) => ({
        slot: r.index,
        tier: r.tier,
        motor: r.mods?.motor || 0,
        drill: r.mods?.drill || 0,
        tank: r.mods?.tank || 0,
      }));
      const res = await this.api('/snapshot', {
        method: 'POST',
        body: JSON.stringify({
          currentLocation: this.state.currentLocation,
          reservoirLevel: this.state.reservoirLevel,
          effLevel: this.state.effLevel,
          stored: this.state.stored || 0,
          runeFraction: this.state.runeFraction || 0,
          rigs,
        }),
      });
      this.lastSnapshotAt = Date.now();
      return res;
    } catch {
      return null;
    }
  }

  /**
   * Сбор нефти. На сервер уходит снимок (stored = 0), а руны начисляются
   * локально — их источник истины тоже клиент. Серверный /collect здесь
   * не нужен: он начислял руны в «теневой» кошелёк, который расходился
   * с локальным и давал двойную продажу.
   */
  async collectServer() {
    return this.syncServer();
  }

  async loadExchangeStatus() {
    return this.api('/exchange/status').catch(() => null);
  }

  /**
   * Обмен рун: курс и лимиты считает сервер.
   *
   * Локальный баланс меняется строго на величину операции. Серверный
   * `runesGame` не применяется: поле и руны живут локально, а серверная
   * копия рун — только учёт обменника, она расходится с игровым балансом.
   */
  async exchange(direction, amount) {
    const res = await this.api('/exchange', {
      method: 'POST',
      body: JSON.stringify({ direction, amount }),
    });
    if (res) {
      if (direction === 'out' && res.gameSpent) {
        this.state.runes = Math.max(0, (this.state.runes || 0) - res.gameSpent);
      }
      if (direction === 'in' && res.gameGained) {
        this.state.runes = (this.state.runes || 0) + res.gameGained;
      }
      save(this.store, this.state);
      this.ui.render(this.state, this);
    }
    return res;
  }

  /** Настройки уходят и на сервер, чтобы пуш знал, слать ему или нет. */
  async persistSettings() {
    const s = this.state.settings || {};
    save(this.store, this.state);
    this.serverState().then((st) => {
      if (!st?.player) return;
      st.player.settings = s;
    }).catch(() => {});
    this.api('/settings', {
      method: 'POST',
      body: JSON.stringify({
        sound: s.sound !== false,
        music: s.music === true,
        vibration: s.vibration !== false,
        push: s.push !== false,
        hide_in_rating: s.hideInRating === true,
      }),
    }).catch(() => { /* офлайн — настройки останутся локально */ });
  }

  serverState() {
    return this.api('/state').catch(() => null);
  }

  /**
   * Забирает прогресс с сервера, если локально МЕНЬШЕ, чем на сервере.
   *
   * Почему не «только на чистом профиле», как было. Игрок уже имел локальный
   * сейв (одна качалка, немного нефти), а на сервере лежали 11 качалок 6-й
   * ступени. Условие «profiles fresh» не выполнялось — и прогресс молча
   * оставался потерянным. Теперь сравниваем силу поля: сервер сильнее —
   * подтягиваем его, локально сильнее — не трогаем (сервер не может откатить).
   */
  async restoreFromServer() {
    if (!this.hasServer()) return false;

    const st = await this.serverState();
    if (!st?.rigs?.length) return false;

    const serverPower = st.rigs.reduce((s, r) => s + (Number(r.tier) || 1), 0);
    if (serverPower <= 1) return false; // на сервере тоже пусто

    const localPower = (this.state.rigs || []).reduce((s, r) => s + (Number(r.tier) || 1), 0);
    const localRigs = this.state.rigs?.length || 0;
    const localRunes = Number(this.state.runes) || 0;
    // Локально уже наиграно больше — серверная копия устарела, не откатываем.
    if (localPower >= serverPower && localRigs >= st.rigs.length) return false;
    // Локально серьёзный прогресс (много рун) — тоже не затираем.
    if (localRunes > 5000) return false;

    const loc = st.player?.currentLocation || 'yard';
    this.state.currentLocation = loc;
    this.state.field = { id: loc, name: locationById(loc).name };
    this.state.reservoirLevel = Number(st.player?.reservoirLevel) || 0;
    this.state.effLevel = Number(st.player?.effLevel) || 0;
    this.state.stored = Number(st.player?.stored) || 0;
    this.state.rigs = st.rigs.map((r) => ({
      id: `rig-${r.slot}`,
      index: r.slot,
      location: loc,
      tier: Number(r.tier) || 1,
      stored: 0,
      mods: {
        motor: Number(r.mods?.motor) || 0,
        drill: Number(r.mods?.drill) || 0,
        tank: Number(r.mods?.tank) || 0,
      },
      phase: 0,
    }));
    this.state.unlocked = { yard: 0, ...(st.unlocked || {}) };
    // ярл тоже живёт на сервере: зашёл с другого телефона — он тот же
    if (st.player?.jarlId) this.state.jarlId = st.player.jarlId;
    this.applyJarl();
    save(this.store, this.state);
    this.ui.render(this.state, this);
    this.ui.toast('Поле восстановлено с сервера');
    return true;
  }

  /** Ставит выбранного ярла на поле и сообщает серверу. */
  applyJarl() {
    const jarl = jarlById(this.state.jarlId || 'oleg-s');
    if (this.boss.who !== jarl.id) this.boss.setWho(jarl.id);
    this.ui?.render?.(this.state, this);
    this.api('/settings', {
      method: 'POST',
      body: JSON.stringify({ jarlId: jarl.id }),
    }).catch(() => {});
    return jarl;
  }

  /** URL ассета по ключу манифеста; null, если файла нет — не долбим 404. */
  assetUrl(key) {
    // Манифест грузится асинхронно. Раньше до его прихода assetUrl возвращал
    // null, и открытая сразу карта/меню оставались без картинок — игрок видел
    // только точки месторождений. Пока манифеста нет, отдаём URL как есть:
    // ключи берутся из кода, мусорных запросов не будет.
    if (this.manifest) {
      const list = this.manifest.assets || [];
      if (!list.some((a) => a.key === key)) return null;
    }
    // game.js лежит в js/, ассеты — в assets/ рядом с js, не внутри
    return new URL(`../assets/${key}.webp`, import.meta.url).href;
  }

  async loadLeaderboard() {
    return this.api('/leaderboard').catch(() => null);
  }

  async buyBoost(kind) {
    try {
      const r = await this.api('/boost/buy', { method: 'POST', body: JSON.stringify({ kind }) });
      if (r) { this.ui.toast('Буст куплен'); return r; }
    } catch (e) {
      this.ui.toast(e.message);
    }
    return null;
  }

  // ── офлайн ────────────────────────────────────────────────────────────────
  showOffline(summary) {
    this.ui.offline(summary, () => {
      this.ui.render(this.state, this);
      save(this.store, this.state);
    });
  }

  // ── кадр ──────────────────────────────────────────────────────────────────
  drawBackground() {
    const { ctx } = this;
    const { w: W, h: H } = this.view;
    // Горизонт выше дальнего ряда (его земля на 44% зоны поля), иначе
    // качалки третьего-четвёртого ряда висят в небе.
    const horizon = H * 0.40;

    drawBackdrop(ctx, W, H, horizon, this.animSec || 0);
  }

  /** Видимая прямоугольная зона сцены между HUD и нижней панелью. */
  playRect() {
    const { w: W, h: H } = this.view;
    const top = Math.round(H * 0.155);
    const bottom = Math.round(H - Math.min(196, H * 0.26));
    return { x: W * 0.02, y: top, w: W * 0.96, h: Math.max(120, bottom - top) };
  }

  /**
   * Экранное место каждой качалки.
   * Размер задаётся так: качалка занимает свою долю ширины ряда, но глубокий ряд
   * всегда мельче переднего. Крупная ступень (2–6) сжимается под тот же слот.
   */
  rigScreenSlots(rect, steps) {
    const total = this.state.rigs.length;
    if (!total) return [];
    const cf = cameraFactor(total);
    const tier1W = rigFitFor(1).w;

    // сколько качалок в каждом ряду
    const perRow = new Map();
    for (let i = 0; i < total; i += 1) {
      const r = slotFor(i).row;
      perRow.set(r, (perRow.get(r) || 0) + 1);
    }
    const frontCount = Math.max(1, perRow.get(0) || 1);

    // ширина слота на переднем плане — точка отсчёта перспективы.
    // Передняя качалка одна, но есть задние: она уступает часть ширины,
    // чтобы задняя читалась справа, а не пряталась за ней.
    const frontShare = frontCount + (frontCount === 1 && total > 1 ? 0.5 : 0);
    const frontW = (rect.w * 0.94) / frontShare;

    const out = [];
    for (let i = 0; i < total; i += 1) {
      const s = slotFor(i);
      const rig = this.state.rigs[i];
      const fit = rigFitFor(rig.tier);

      // Своя доля ряда. Делим на корень из числа качалок, а не на само число:
      // при четырёх в ряду качалка уменьшается вдвое, а не вчетверо — иначе
      // дальние ряды вырождаются в точки по 26 px.
      const inRow = Math.max(1, perRow.get(s.row) || 1);
      const rowShare = (rect.w * 0.94) / Math.sqrt(inRow);
      let wantW = Math.min(rowShare * fit.screenShare * 1.1, rect.w * 0.86) * s.depth * cf;
      // Качалка не должна занимать весь экран по высоте: на узком телефоне
      // одна качалка растягивалась на всю сцену. Держим её в пределах 62%
      // высоты поля — тогда видно и землю, и соседние ряды.
      const maxH = rect.h * 0.62;
      if (fit.h > 0 && wantW / fit.w * fit.h > maxH) {
        wantW = (maxH / fit.h) * fit.w;
      }
      const raw = wantW / fit.w;

      // плавный переход размера при покупке: камера отъезжает, а не телепорт
      const prev = this.rigScale?.[i];
      const scale = prev == null ? raw : prev + (raw - prev) * Math.min(1, (steps ?? 1) * 0.16);
      this.rigScale = this.rigScale || [];
      this.rigScale[i] = scale;

      // одна качалка на всём поле — по центру; иначе строго по своему слоту,
      // чтобы вторая вставала справа в глубине, а не за первой
      const dx = total === 1 ? 0 : s.dx;
      const width = fit.w * scale;

      // не даём качалке выйти за край поля: центрируем в доступной полосе
      const minX = rect.x + width / 2;
      const maxX = rect.x + rect.w - width / 2;
      const rawX = rect.x + rect.w / 2 + dx * (rect.w / 2);
      const x = maxX >= minX ? Math.max(minX, Math.min(maxX, rawX)) : rect.x + rect.w / 2;

      out.push({
        i,
        row: s.row,
        scale,
        width,
        x,
        y: rect.y + rect.h * s.dy,
        fit,
      });
    }
    return out;
  }

  drawRigs() {
    const { ctx } = this;
    const rect = this.playRect();
    const total = this.state.rigs.length;
    if (!total) return;

    const slots = this.rigScreenSlots(rect);

    // сзади вперёд: ближние перекрывают дальние — читается глубина
    for (const idx of drawOrder(total)) {
      const slot = slots[idx];
      const rig = this.state.rigs[idx];
      const s = slot.scale;
      const fit = slot.fit;

      // тень под машиной — по ширине конкретной ступени
      ctx.save();
      ctx.globalAlpha = 0.22;
      ctx.fillStyle = '#06120c';
      ctx.beginPath();
      ctx.ellipse(slot.x, slot.y + 2, (fit.w * s) * 0.42, Math.max(5, 26 * s), 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      const originX = slot.x - ((fit.left + fit.right) / 2) * s;
      const originY = slot.y - fit.bottom * s;

      ctx.save();
      // клип по слоту: качалка не заезжает на HUD и на соседей
      ctx.beginPath();
      ctx.rect(slot.x - fit.w * s * 0.55, slot.y - fit.h * s - 10,
        fit.w * s * 1.10, fit.h * s + 20);
      ctx.clip();
      ctx.translate(originX, originY);
      ctx.scale(s, s);

      const st = step(this.theta + idx * 0.7, this.prevPhiRig?.[idx] ?? null, DEFAULT_GEOM);
      this.prevPhiRig = this.prevPhiRig || [];
      this.prevPhiRig[idx] = st.phi;

      // отклик на тап: качалка заметно подпрыгивает и светится ~180 мс,
      // чтобы было видно, какую именно качалку качнули
      const kickAt = this.rigKick?.[idx] || 0;
      const kickAge = (performance.now() - kickAt) / 180;
      if (kickAge < 1) {
        const k = 1 - kickAge;
        ctx.translate(0, -10 * k * k);
        ctx.shadowColor = 'rgba(255,216,115,0.9)';
        ctx.shadowBlur = 22 * k;
      }

      drawRigVector(ctx, {
        tier: rig.tier,
        phi: st.phi,
        theta: this.theta + idx * 0.7,
        active: idx === this.state.activeRig,
        lod: s >= 0.5,
      });
      ctx.restore();

      // буровик стоит справа от станины: точка арта переводится в экран
      // через ту же матрицу центрирования по границам
      const drillerArtX = 560;
      const artCx = (fit.left + fit.right) / 2;
      const driller = this.drillerFor(idx);
      // Рост буровика привязан к качалке: ~0.30 её высоты и НИКАКОГО
      // фиксированного минимума — иначе на дальнем ряду он выше качалки.
      const drillerH = Math.max(10, fit.h * s * 0.30);
      // Ширина кадра буровика ≈ h/1.45. У качалок крайнего правого слота
      // фигура уезжала за кромку поля и резалась по бокам — поджимаем X,
      // чтобы весь спрайт оставался внутри canvas.
      const drillerW = drillerH * 0.72;
      const halfW = Math.min(drillerW / 2, rect.w / 2 - 4);
      let drillerX = slot.x + (drillerArtX - artCx) * s;
      drillerX = Math.max(rect.x + halfW, Math.min(rect.x + rect.w - halfW, drillerX));
      driller.draw({
        x: drillerX,
        y: slot.y + 2,
        h: drillerH,
        shout: Date.now() < this.state.shoutUntil,
        upstroke: st.upstroke,
        now: performance.now(),
      });
    }

    // подсветку выбранной качалки убрали по приёмке: когда качалок много,
    // единственное светящееся кольцо под одной из них читалось как
    // «выбрана только она одна», хотя тап работает по любой.
  }

  drawScene() {
    // Кадр обязан начинаться с чистой поверхности. Без этого при смене
    // размера (зум, поворот телефона, появление адресной строки) на canvas
    // оставались отпечатки прошлых кадров — бригадир «раздваивался» на двух
    // и трёх. Сброс идёт в координатах кадра, а не CSS-пикселей.
    const { ctx } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    this.drawBackground();
    this.drawRigs();

    // мастер выходит на поле, когда качалок больше одной
    if (this.state.rigs.length >= 2) {
      const bp = this.bossScreenPos();
      const frame = step(this.theta, this.prevPhi, DEFAULT_GEOM);
      this.prevPhi = frame.phi;

      // тень под мастером, чтобы он не сливался с качалкой позади
      this.ctx.save();
      this.ctx.globalAlpha = 0.28;
      this.ctx.fillStyle = '#06120c';
      this.ctx.beginPath();
      this.ctx.ellipse(bp.x, bp.y + 1, bp.h * 0.30, bp.h * 0.075, 0, 0, Math.PI * 2);
      this.ctx.fill();
      this.ctx.restore();

      this.boss.draw({
        x: bp.x,
        y: bp.y,
        h: bp.h,
        shout: Date.now() < this.state.shoutUntil,
        upstroke: frame.upstroke,
        now: performance.now(),
      });
    }
    // частицы: капля-спрайт, а если ассета нет — цветной кружок в particles.js
    this.particles.draw(this.ctx, null);
  }

  loop(now) {
    const dt = Math.min(0.05, (now - (this.last || now)) / 1000);
    this.last = now;
    this.animSec += dt;

    // механизм
    this.theta += (RPM / 60) * Math.PI * 2 * dt;

    // пассив: льётся в общий резервуар поля
    const shout = Date.now() < this.state.shoutUntil;
    tickField(this.state, dt, shout);
    this.state.stats.playSec += dt;

    this.camera.update(dt);
    this.particles.update(dt);

    this.drawScene();

    // автосейв раз в 5 с
    this.saveAcc += dt;
    if (this.saveAcc > 5) {
      this.saveAcc = 0;
      save(this.store, this.state);
      this.ui.render(this.state, this);
    }

    requestAnimationFrame(this.loop);
  }
}
