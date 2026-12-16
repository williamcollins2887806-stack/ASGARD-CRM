/**
 * Тинг: камера, выключенная и включённая обратно, должна вернуть картинку.
 *
 * Дефект найден верификатором 18.11.2026 (L3 FAIL-1) на моём же фиксе
 * `trackIsLive`: mute теперь даёт `null` (правильно — рисуем аватар), но
 * плитка, собранная ВО ВРЕМЯ mute, создаётся БЕЗ `<video>` (`makeTile` при
 * `trackIsLive === null` вешает только класс `cam-off`). Обработчик
 * `TrackUnmuted` → `applyTileMuteState` работал только с уже существующим
 * `<video>`:
 *
 *     const video = tile.querySelector('video');
 *     if (video) video.classList.toggle('is-cam-off', !!opts.cam);
 *
 * То есть при включении камеры класс снимался, а показывать было нечего —
 * у зрителя навсегда оставался аватар до reconnect/повторного входа.
 * До фикса в этом окне создавался `<video>` (чёрный кадр), но после unmute
 * картинка возвращалась: правка обменяла «чёрный, но живой» на «аватар,
 * не оживает».
 *
 * Тест исполняет НАСТОЯЩИЙ код `ting_page.js` на минимальном стенде DOM
 * (без jsdom — его нет в зависимостях) и проверяет:
 *   • при mute видео скрывается, аватар остаётся;
 *   • при unmute `<video>` СОЗДАЁТСЯ, трек прикрепляется, класс снят;
 *   • для участника без публикации видео не создаётся (нельзя врать).
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0;
const fails = [];

function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('PASS ' + name);
  } catch (e) {
    fails.push(name + ' — ' + e.message);
    console.log('FAIL ' + name + ' — ' + e.message);
  }
}

/* ── Минимальный DOM ─────────────────────────────────────────────────────── */
class El {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = [];
    this.parent = null;
    this.classes = new Set();
    this.attrs = {};
    this.dataset = {};
    this.style = {};
    this.textContent = '';
    this.innerHTML = '';
    this.listeners = {};
    this.classList = {
      add: (...c) => c.forEach((x) => this.classes.add(x)),
      remove: (...c) => c.forEach((x) => this.classes.delete(x)),
      toggle: (c, on) => { if (on) this.classes.add(c); else this.classes.delete(c); },
      contains: (c) => this.classes.has(c),
    };
  }
  get firstChild() { return this.children[0] || null; }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  insertBefore(c, ref) {
    const i = ref ? this.children.indexOf(ref) : -1;
    c.parent = this;
    if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
    return c;
  }
  removeChild(c) {
    const i = this.children.indexOf(c);
    if (i >= 0) this.children.splice(i, 1);
    return c;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k.startsWith('data-')) this.dataset[k.slice(5)] = String(v); }
  getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener() {}
  querySelectorAll(sel) { return queryDeep(this, sel); }
  querySelector(sel) { return queryDeep(this, sel)[0] || null; }
  closest() { return null; }
}

function matches(el, sel) {
  /* Поддерживаем только то, что реально нужно: .класс, tag, [attr="v"]. */
  const parts = sel.trim().split(/(?=[.#\[])/).filter(Boolean);
  for (const p of parts) {
    if (p.startsWith('.')) {
      if (!el.classes.has(p.slice(1))) return false;
    } else if (p.startsWith('[')) {
      const m = p.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (!m) return false;
      const val = el.getAttribute(m[1]);
      if (val === null) return false;
      if (m[2] !== undefined && val !== m[2]) return false;
    } else if (p.startsWith('#')) {
      if (el.attrs.id !== p.slice(1)) return false;
    } else if (p && el.tagName !== p.toUpperCase()) {
      return false;
    }
  }
  return true;
}

function queryDeep(root, sel) {
  const out = [];
  const walk = (el) => {
    for (const c of el.children) {
      if (matches(c, sel)) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

/* ── Стенд ───────────────────────────────────────────────────────────────── */
const document = {
  body: new El('body'),
  createElement: (tag) => new El(tag),
};
const stage = new El('div');
stage.setAttribute('id', 'ting-stage');
document.body.appendChild(stage);

global.document = document;
global.window = global;
global.HTMLElement = El;

/* ── Имущество теста: берём НАСТОЯЩИЙ applyTileMuteState ─────────────────── */
const src = fs.readFileSync(path.join(ROOT, 'public/assets/js/ting_page.js'), 'utf8');
const start = src.indexOf('function applyTileMuteState(');
assert(start > 0, 'applyTileMuteState не найден в ting_page.js');
/* Достаём тело функции по балансу скобок. */
let depth = 0, end = start;
for (let i = start; i < src.length; i += 1) {
  if (src[i] === '{') depth += 1;
  else if (src[i] === '}') { depth -= 1; if (depth === 0) { end = i + 1; break; } }
}
const body = src.slice(start, end);

const fn = new Function('tile', `
  ${body}
  return applyTileMuteState;
`);

/* Заглушки того окружения, что функция использует. */
function makeHarness(withTrack) {
  const tile = new El('div');
  tile.classes.add('ting-tile');
  tile.setAttribute('data-id', 'user_a');
  const ph = new El('div');
  ph.classes.add('ting-tile-ph');
  tile.appendChild(ph);
  const lbl = new El('div');
  lbl.classes.add('lbl');
  lbl.innerHTML = '<span class="name">A</span>';
  tile.appendChild(lbl);
  stage.appendChild(tile);

  const track = {
    kind: 'video', sid: 'TR_v',
    attach(el) { el.__attached = this; },
  };
  const participant = {
    identity: 'user_a',
    videoTrackPublications: new Map([['TR_v', {
      track, isMuted: !withTrack, source: 'camera',
      mediaStreamTrack: { readyState: 'live' },
    }]]),
  };

  const env = {
    tile,
    track,
    participant,
    /* Ключевые зависимости функции. */
    findCrmParticipant: (id) => (id === 'user_a' || id === 'me' ? participant : null),
    crmPickVideo: () => gamePickVideo(participant),
    ensureTileAvatar: () => ph,
    svgMic: () => '<i></i>',
    qs: (sel) => (sel === '#ting-stage' ? stage : (sel === '#ting-filmstrip' ? null : null)),
  };
  return env;
}

/* Копия правила из core: mute → null. */
function gamePickVideo(p) {
  const pub = Array.from(p.videoTrackPublications.values())[0];
  if (!pub || !pub.track) return null;
  if (pub.isMuted === true || pub.track.isMuted === true) return null;
  return pub.track;
}

function run(env, opts) {
  /* Пересобираем функцию с подставленным окружением. */
  const outer = new Function('env', `
    var gamePickVideo = env.gamePickVideo;
    var findCrmParticipant = env.findCrmParticipant;
    var crmPickVideo = env.crmPickVideo;
    var ensureTileAvatar = env.ensureTileAvatar;
    var svgMic = env.svgMic;
    var state = { myIdentity: env.localIdentity || null,
                  lkRoom: (env.localIdentity ? { localParticipant: { identity: env.localIdentity } } : null) };
    function qs(s){ return env.qs(s); }
    ${body}
    applyTileMuteState(env.tile.dataset.id || 'user_a', ${JSON.stringify(opts)});
  `);
  env.gamePickVideo = gamePickVideo;
  outer(env);
}

/* ── Проверки ────────────────────────────────────────────────────────────── */

check('mute: видео скрыто, аватар есть', () => {
  stage.children.length = 0;
  const env = makeHarness(false);
  const v = new El('video');
  env.tile.insertBefore(v, env.tile.firstChild);
  run(env, { cam: true });
  assert(env.tile.classes.has('cam-off'), 'нет класса cam-off при mute');
  assert(v.classes.has('is-cam-off'), 'нет is-cam-off на видео');
  assert(env.tile.querySelector('.ting-tile-ph'), 'аватар пропал');
});

check('unmute: <video> СОЗДАЁТСЯ, если его не было (главная дыра)', () => {
  stage.children.length = 0;
  /* Плитка собрана во время mute: элемента video нет вообще. */
  const env = makeHarness(true);
  assert(!env.tile.querySelector('video'), 'предусловие: видео быть не должно');
  run(env, { cam: false });
  const v = env.tile.querySelector('video');
  assert(v, 'видео не создано — зритель навсегда останется с аватаром');
  assert(v.__attached === env.track, 'трек не прикреплён к новому видео');
  assert(!env.tile.classes.has('cam-off'), 'cam-off не снят');
  assert(!v.classes.has('is-cam-off'), 'is-cam-off не снят');
});

check('unmute: существующее видео переиспользуется, второе не создаётся', () => {
  stage.children.length = 0;
  const env = makeHarness(true);
  const v = new El('video');
  env.tile.insertBefore(v, env.tile.firstChild);
  run(env, { cam: false });
  assert(env.tile.querySelectorAll('video').length === 1, 'создано лишнее видео');
  assert(!v.classes.has('is-cam-off'), 'класс не снят с существующего видео');
});

check('unmute: своё видео — без звука и ЗЕРКАЛЬНОЕ (как в makeTile)', () => {
  stage.children.length = 0;
  const env = makeHarness(true);
  env.identity = 'me';
  env.tile.setAttribute('data-id', 'me');
  env.participant.identity = 'me';
  env.localIdentity = 'me';
  run(env, { cam: false });
  const v = env.tile.querySelector('video');
  assert(v, 'видео не создано');
  assert(v.muted === true, 'своё видео со звуком — будет эхо вторым путём');
  assert(v.classes.has('is-mirrored'), 'своё видео без зеркала — визуальный регресс');
});

check('unmute: чужое видео — без зеркала и без звука', () => {
  stage.children.length = 0;
  const env = makeHarness(true);
  run(env, { cam: false });
  const v = env.tile.querySelector('video');
  assert(v, 'видео не создано');
  assert(v.muted === true, 'чужое видео со звуком — эхо (звук идёт отдельным sink)');
  assert(!v.classes.has('is-mirrored'), 'чужое видео зеркальное — дефект');
});

check('нет публикации: видео НЕ создаётся (нельзя показывать пустоту)', () => {
  stage.children.length = 0;
  const env = makeHarness(true);
  env.participant.videoTrackPublications = new Map();
  run(env, { cam: false });
  assert(!env.tile.querySelector('video'), 'создано видео без трека — будет чёрный кадр');
  assert(!env.tile.classes.has('cam-off'), 'состояние сброшено безосновательно');
});

check('TV: обработчик TrackUnmuted создаёт видео через attachTrack', () => {
  const tv = fs.readFileSync(path.join(ROOT, 'public/ting-tv/index.html'), 'utf8');
  const i = tv.indexOf('RoomEvent.TrackUnmuted');
  assert(i > 0, 'нет обработчика TrackUnmuted на ТВ');
  const seg = tv.slice(i, tv.indexOf('RoomEvent.ParticipantConnected', i));
  assert(/if \(!tile\.querySelector\('video'\)[\s\S]{0,200}attachTrack\s*\(/.test(seg),
    'TrackUnmuted не создаёт видео через attachTrack — при mute-плитке картинка не вернётся');
  /* Класс должен сниматься ПОСЛЕ возможного создания элемента. */
  const createIdx = seg.indexOf('attachTrack(');
  const removeIdx = seg.indexOf("classList.remove('is-cam-off')");
  assert(createIdx > 0 && removeIdx > createIdx,
    'порядок неверный: класс снимается до создания видео');
});

console.log('\n=== ' + (pass + fails.length) + ' checks, ' + pass + ' PASS, ' + fails.length + ' FAIL ===');
if (fails.length) {
  fails.forEach((f) => console.log(' - ' + f));
  process.exit(1);
}
process.exit(0);
