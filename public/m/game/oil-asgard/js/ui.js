/**
 * ASGARD OIL — DOM-оверлей: HUD, кнопки, модалки, экраны карты и прокачки.
 * Только представление, никакой экономики: все числа приходят из game.js.
 */

import {
  tankCap, totals, sellValue, tierCost, rigCost, moduleCost, MODULES,
  MAX_TIER, MAX_RIGS, TIER_NAMES, RAGE_MAX, idlePerSec, tapPerHit,
  reservoirCost, reservoirHours, RESERVOIR_MAX, fieldCap, filledHours,
} from './core/econ.js';
import { slotFor, ROWS } from './render/layout.js';
import {
  LOCATIONS, locationById, unlockState, fieldPower,
} from './core/locations.js';
import { JARLS, jarlById } from './core/jarls.js';
import { save } from './core/state.js';
import * as sound from './core/sound.js';

/** Сохранение после смены ярла: прогресс живёт в localStorage. */
function saveJarl(game) {
  try { save(game.store, game.state); } catch { /* без сохранения игра не встанет */ }
}

const el = (tag, cls, html) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html != null) n.innerHTML = html;
  return n;
};

export function fmt(n) {
  n = Math.max(0, Number(n) || 0);
  if (n < 1000) return n < 10 ? n.toFixed(1).replace(/\.0$/, '') : String(Math.floor(n));
  const suf = ['', 'K', 'M', 'B', 'T', 'aa', 'bb'];
  let i = 0;
  while (n >= 1000 && i < suf.length - 1) { n /= 1000; i += 1; }
  const d = n >= 100 ? 0 : n >= 10 ? 1 : 2;
  return `${n.toFixed(d).replace(/\.0+$/, '')}${suf[i]}`;
}

export class Ui {
  constructor({ root, game }) {
    this.root = root;
    this.game = game;
    this.toastTimer = null;
    this.screen = 'field';
    this.build();
  }

  build() {
    // НЕ затираем root: там живёт canvas. Все элементы UI — в отдельном слое.
    this.root.querySelector('.ao-overlay')?.remove();
    this.overlay = el('div', 'ao-overlay');
    this.root.appendChild(this.overlay);
    const mount = this.overlay;
    // HUD
    this.hud = el('div', 'ao-hud');
    this.hud.innerHTML = `
      <div class="ao-hud-top">
        <div class="ao-chip ao-stage" id="aoStage">ДВОР ЯРЛА</div>
        <div class="ao-oilwrap">
          <div class="ao-brand">ASGARD OIL</div>
          <div class="ao-oilpill"><span class="ao-oilico"></span><span id="aoOil">0</span></div>
          <div class="ao-rate" id="aoRate">0/сек</div>
        </div>
        <div class="ao-chip ao-runes"><span>ᚱ</span> <span id="aoRunes">0</span></div>
      </div>
      <div class="ao-rage"><i id="aoRageFill"></i><b id="aoRageText">ЯРОСТЬ</b></div>
    `;
    mount.appendChild(this.hud);

    // низ
    this.bottom = el('div', 'ao-bottom');
    this.bottom.innerHTML = `
      <div class="ao-bars">
        <div class="ao-tank">
          <span class="ao-tank-label">Бак</span>
          <div class="ao-tank-track"><i id="aoTankFill"></i></div>
          <span class="ao-tank-num" id="aoTankNum">0/0</span>
        </div>
      </div>
      <button class="ao-btn ao-sell" id="aoSell" type="button">
        СЛИТЬ НЕФТЬ <small>ᚱ <span id="aoSellVal">0</span></small>
      </button>
      <div class="ao-minirow">
        <button class="ao-mini" id="aoMenu" type="button">Меню</button>
        <button class="ao-mini" id="aoUpgrade" type="button">⬆ Ступень</button>
        <button class="ao-mini" id="aoBuyRig" type="button">+ Качалка</button>
        <button class="ao-mini" id="aoMap" type="button">Карта</button>
        <button class="ao-mini" id="aoField" type="button">Поле</button>
      </div>
    `;
    mount.appendChild(this.bottom);

    // модалки
    this.modal = el('div', 'ao-modal');
    mount.appendChild(this.modal);

    this.toastEl = el('div', 'ao-toast');
    mount.appendChild(this.toastEl);

    this.floats = el('div', 'ao-floats');
    mount.appendChild(this.floats);

    // привязки
    this.$oil = mount.querySelector('#aoOil');
    this.$rate = mount.querySelector('#aoRate');
    this.$runes = mount.querySelector('#aoRunes');
    this.$stage = mount.querySelector('#aoStage');
    this.$rageFill = mount.querySelector('#aoRageFill');
    this.$rageText = mount.querySelector('#aoRageText');
    this.$tankFill = mount.querySelector('#aoTankFill');
    this.$tankNum = mount.querySelector('#aoTankNum');
    this.$sellVal = mount.querySelector('#aoSellVal');

    mount.querySelector('#aoSell').addEventListener('click', () => this.game.sell());
    mount.querySelector('#aoMenu').addEventListener('click', () => this.openMenu());
    mount.querySelector('#aoUpgrade').addEventListener('click', () => this.openRig());
    mount.querySelector('#aoBuyRig').addEventListener('click', () => this.game.buyRig());
    mount.querySelector('#aoMap').addEventListener('click', () => this.openMap());
    mount.querySelector('#aoField').addEventListener('click', () => this.openField());
  }

  render(state, game) {
    const active = state.rigs[state.activeRig] || state.rigs[0];
    const t = totals(state.rigs);
    const stored = state.stored || 0;
    // резервуар один на поле: ёмкость считается по суммарному пассиву и часам
    const cap = fieldCap(state.rigs, state.reservoirLevel, state.effLevel);
    const loc = locationById(state.currentLocation);

    this.$oil.textContent = fmt(stored);
    this.$rate.textContent = `${fmt(t.idle)}/сек`;
    this.$runes.textContent = String(state.runes);
    this.$stage.textContent = (loc.title || loc.name || 'ДВОР ЯРЛА').toUpperCase();
    this.$sellVal.textContent = String(Math.floor(sellValue(stored, loc.barrelsPerRune) + (state.runeFraction || 0)));

    const rage = Math.min(100, ((state.rage || 0) / RAGE_MAX) * 100);
    this.$rageFill.style.width = `${rage}%`;
    const now = Date.now();
    const shouting = now < state.shoutUntil;
    const cooling = !shouting && now < (state.rageReadyAt || 0);
    this.$rageText.textContent = shouting ? 'ЯРЛ КРИЧИТ!' : cooling ? 'ПЕРЕДЫШКА' : 'ЯРОСТЬ';
    this.hud.classList.toggle('shouting', shouting);
    this.hud.classList.toggle('cooling', cooling);

    const fill = Math.min(100, (stored / Math.max(1, cap)) * 100);
    this.$tankFill.style.width = `${fill}%`;
    this.$tankNum.textContent = `${fmt(stored)}/${fmt(cap)}`;
    this.$tankFill.classList.toggle('full', fill > 95);

    const tierBtn = this.root.querySelector('#aoUpgrade');
    const tc = active ? tierCost(active.tier, active.index, state.currentLocation) : null;
    // цена отдельной строкой: иначе «Ступень 3 · ᚱ227» переносится посередине
    tierBtn.innerHTML = tc == null
      ? 'МАКСИМУМ'
      : `<span>⬆ Ступень ${active.tier + 1}</span><b>ᚱ ${fmt(tc)}</b>`;
    tierBtn.classList.toggle('ready', tc != null && state.runes >= tc);
    tierBtn.disabled = tc == null;

    const buyBtn = this.root.querySelector('#aoBuyRig');
    const rc = rigCost(state.rigs.length + 1, state.currentLocation);
    buyBtn.innerHTML = `<span>+ Качалка</span><b>ᚱ ${fmt(rc)}</b>`;
    buyBtn.classList.toggle('ready', state.runes >= rc && state.rigs.length < MAX_RIGS);
    buyBtn.disabled = state.rigs.length >= MAX_RIGS;
    buyBtn.title = state.rigs.length >= MAX_RIGS ? `Предел поля — ${MAX_RIGS} качалок` : '';
  }

  toast(msg) {
    this.toastEl.textContent = msg;
    this.toastEl.classList.add('show');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toastEl.classList.remove('show'), 2100);
  }

  floatText(x, y, text, kind = 'oil') {
    const n = el('div', `ao-float ao-float--${kind}`, text);
    n.style.left = `${x}px`;
    n.style.top = `${y}px`;
    this.floats.appendChild(n);
    setTimeout(() => n.remove(), 950);
  }

  closeModal() {
    this.modal.classList.remove('open');
    this.modal.innerHTML = '';
  }

  openModal(html) {
    this.modal.innerHTML = '';
    const card = el('div', 'ao-card', html);
    this.modal.appendChild(card);
    this.modal.classList.add('open');
    this.modal.onclick = (e) => { if (e.target === this.modal) this.closeModal(); };
    return card;
  }

  // ── меню игры ─────────────────────────────────────────────────────────────
  openMenu() {
    const state = this.game.state;
    const loc = locationById(state.currentLocation);
    const power = fieldPower(state.rigs);
    const rank = this.rankFor(power);
    const cover = this.game.assetUrl?.('world/cover-directors')
      || this.game.assetUrl?.('world/cover')
      || '';

    const jarlStrip = JARLS.map((j) => {
      const img = this.game.assetUrl?.(j.portrait) || '';
      return `<button type="button" class="ao-jarl-chip" data-jarl="${j.id}" aria-label="${j.name}">
        ${img ? `<img src="${img}" alt="">` : '<span class="ao-jarl-ph"></span>'}
        <b>${j.name.split(' ')[0]}</b>
      </button>`;
    }).join('');

    const card = this.openModal(`
      <div class="ao-menu">
        <div class="ao-menu-hero ao-menu-hero-directors" ${cover ? `style="background-image:linear-gradient(180deg, rgba(8,18,28,0.05) 0%, rgba(8,18,28,0.55) 45%, rgba(8,18,28,0.96) 100%), url('${cover}')"` : ''}>
          <span class="ao-menu-brand">ASGARD OIL</span>
          <span class="ao-menu-sub">${rank} · ${loc.name}</span>
          <span class="ao-menu-tag">Ярлы промысла</span>
        </div>
        <div class="ao-jarl-strip">${jarlStrip}</div>
        <div class="ao-menu-stats">
          <div>${this.icon('icon-rune-game')}<b>ᚱ ${fmt(state.runes)}</b><span>руны</span></div>
          <div><b>${power}</b><span>сила поля</span></div>
          <div><b>${state.rigs.length}/${MAX_RIGS}</b><span>качалок</span></div>
        </div>
        <button class="ao-btn ao-menu-play" data-act="field">ИГРАТЬ: МОЁ ПОЛЕ</button>
        <div class="ao-menu-grid">
          <button class="ao-menu-item" data-act="map">Карта</button>
          <button class="ao-menu-item" data-act="rating">Рейтинг</button>
          <button class="ao-menu-item" data-act="runes">Руны</button>
          <button class="ao-menu-item" data-act="boosts">Бусты</button>
        </div>
        <div class="ao-menu-foot">
          <button class="ao-mini" data-act="jarls">Наша команда</button>
          <button class="ao-mini" data-act="settings">Настройки</button>
          <button class="ao-mini" data-act="rules">Правила</button>
          <button class="ao-mini" data-act="close">Закрыть</button>
        </div>
      </div>
    `);

    card.querySelectorAll('[data-jarl]').forEach((b) => {
      b.onclick = () => this.openJarls(b.dataset.jarl);
    });
    card.querySelectorAll('[data-act]').forEach((b) => {
      b.onclick = () => {
        const act = b.dataset.act;
        if (act === 'close') return this.closeModal();
        if (act === 'field') return this.openField();
        if (act === 'map') return this.openMap();
        if (act === 'rating') return this.openRating();
        if (act === 'runes') return this.openRunes();
        if (act === 'boosts') return this.openBoosts();
        if (act === 'jarls') return this.openJarls();
        if (act === 'settings') return this.openSettings();
        if (act === 'rules') return this.openRules();
        return undefined;
      };
    });
  }

  /** Титул по силе поля: та же шкала, что в рейтинге на сервере. */
  rankFor(power) {
    // Максимум силы поля — 12 качалок × 6 ступеней = 72, пороги подогнаны под это
    const RANKS = [
      [1, 'Трэль'], [12, 'Карл'], [24, 'Хускарл'], [36, 'Дружинник'],
      [48, 'Витязь'], [60, 'Ярл'], [72, 'Конунг'],
    ];
    let title = RANKS[0][1];
    for (const [min, name] of RANKS) if (power >= min) title = name;
    return title;
  }

  /** Иконка из манифеста или пустая строка: битую картинку не показываем. */
  icon(key, cls = 'ao-ico') {
    const url = this.game.assetUrl?.(`icons/${key}`);
    if (!url) return '';
    return `<span class="${cls}" style="background-image:url('${url}')"></span>`;
  }

  // ── настройки ─────────────────────────────────────────────────────────────
  openSettings() {
    const state = this.game.state;
    const s = state.settings || {};
    const sw = (key, label, hint) => `
      <button class="ao-set ${s[key] ? 'on' : ''}" data-set="${key}">
        <span>${label}</span>
        <i>${s[key] ? 'вкл' : 'выкл'}</i>
        ${hint ? `<em>${hint}</em>` : ''}
      </button>`;

    const card = this.openModal(`
      <button class="ao-x" data-close>×</button>
      <h3>Настройки</h3>
      <div class="ao-sets">
        ${sw('sound', 'Звук', 'удар, сбор, крик')}
        ${sw('music', 'Музыка', 'тихая тема')}
        ${sw('vibration', 'Вибрация', 'отклик на тап')}
        ${sw('push', 'Push', '«хранилища полны»')}
        ${sw('hideInRating', 'Скрыть из рейтинга', 'свой ранг остаётся виден')}
      </div>
      <button class="ao-btn ao-danger" id="aoResetBtn">СБРОСИТЬ ПРОГРЕСС</button>
      <p class="ao-hint">Сброс стирает поле, руны и ступени. Отменить нельзя.</p>
    `);

    card.querySelector('[data-close]').onclick = () => this.closeModal();
    card.querySelectorAll('[data-set]').forEach((b) => {
      b.onclick = () => {
        const key = b.dataset.set;
        state.settings[key] = !state.settings[key];
        sound.configure({ sound: state.settings.sound, music: state.settings.music });
        if (key === 'sound') sound.tap();
        this.game.persistSettings?.();
        this.openSettings();
      };
    });
    card.querySelector('#aoResetBtn').onclick = () => {
      const answer = prompt('Сброс прогресса. Напишите СБРОС, чтобы подтвердить.');
      if (answer === 'СБРОС') {
        this.game.hardReset();
        this.closeModal();
      } else {
        this.toast('Сброс отменён');
      }
    };
  }

  // ── правила ───────────────────────────────────────────────────────────────
  openRules() {
    const card = this.openModal(`
      <button class="ao-x" data-close>×</button>
      <h3>Как играть</h3>
      <div class="ao-rules">
        <p><b>Тапай</b> по полю — нефть льётся в резервуар. Набери ярость тапами — ярл закричит и добыча ×2.5 на 10 сек, потом пауза ~20 сек.</p>
        <p><b>Резервуар</b> копит нефть, пока тебя нет. Уровень 0 держит 4 часа, уровень 5 — 14 часов, с талантом до 16.</p>
        <p><b>Ступень</b> качалки — шесть уровней от деревянной вышки до сияния Асгарда. Чем выше, тем больше пассив.</p>
        <p><b>Месторождения</b> открываются по силе поля. В новых локациях добыча выше, но руна дороже.</p>
        <p><b>Обменник</b> меняет руны рабочих на игровые: 1 к 100. Обратно — дороже, 2000 к 1, чтобы нельзя было гонять руны кругом.</p>
        <p><b>Рейтинг</b> считает силу поля: сумма ступеней всех качалок. Сезон — месяц.</p>
      </div>
    `);
    card.querySelector('[data-close]').onclick = () => this.closeModal();
  }

  /** Карточки ярлов — директора как викинги промысла. */
  openJarls(focusId = null) {
    const activeId = this.game.state.jarlId || 'oleg-s';
    const cards = JARLS.map((j) => {
      const img = this.game.assetUrl?.(j.portrait) || '';
      const isActive = j.id === activeId;
      const focus = focusId && j.id === focusId ? ' focus' : '';
      return `<article class="ao-jarl-card${focus}${isActive ? ' active' : ''}" data-id="${j.id}">
        <div class="ao-jarl-art">${img ? `<img src="${img}" alt="${j.name}">` : ''}</div>
        <div class="ao-jarl-body">
          <b>${j.name}</b>
          <span class="ao-jarl-role">${j.role}</span>
          <em>${j.title}</em>
          <p>${j.blurb}</p>
          <small>Опыт в отрасли — более ${j.years} лет</small>
          <span class="ao-jarl-bonus">${j.bonus?.label || ''}</span>
          ${isActive
    ? '<span class="ao-jarl-active">ВЫ ИГРАЕТЕ ЗА НЕГО</span>'
    : `<button class="ao-btn ao-jarl-pick" data-pick="${j.id}">Играть за него</button>`}
        </div>
      </article>`;
    }).join('');

    const card = this.openModal(`
      <button class="ao-x" data-close>×</button>
      <h3>Наша команда</h3>
      <p class="ao-sub">Три ярла ASGARD — рулевой, паруса и разведка горизонтов</p>
      <div class="ao-jarls">${cards}</div>
      <button class="ao-btn" data-back>В меню</button>
    `);
    card.querySelector('[data-close]').onclick = () => this.closeModal();
    card.querySelector('[data-back]').onclick = () => this.openMenu();
    card.querySelectorAll('[data-pick]').forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.pick;
        this.game.state.jarlId = id;
        saveJarl(this.game);
        this.game.applyJarl();          // ярл встал на поле и ушёл на сервер
        this.openJarls(id);
        this.toast(`Теперь промыслом правит ${jarlById(id).name.split(' ')[0]}`);
      };
    });
    if (focusId) {
      card.querySelector(`.ao-jarl-card[data-id="${focusId}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  }

  // ── бусты ─────────────────────────────────────────────────────────────────
  openBoosts() {
    const state = this.game.state;
    const BOOSTS = [
      { kind: 'rush', name: 'Ускорение', desc: 'пассив ×2 на 4 часа', cost: 400 },
      { kind: 'lucky', name: 'Удача', desc: 'добыча ×1.5 на 8 часов', cost: 900 },
      { kind: 'hands', name: 'Золотые руки', desc: 'тап ×1.25 на 6 часов', cost: 600 },
    ];
    const list = BOOSTS.map((b) => `
      <button class="ao-boost" data-boost="${b.kind}" ${state.runes < b.cost ? 'disabled' : ''}>
        ${this.icon(`icon-boost-${b.kind}`, 'ao-ico ao-ico-lg')}
        <b>${b.name}</b>
        <span>${b.desc}</span>
        <em>ᚱ ${b.cost}</em>
      </button>`).join('');

    const card = this.openModal(`
      <button class="ao-x" data-close>×</button>
      <h3>Бусты</h3>
      <p class="ao-sub">У тебя ᚱ ${fmt(state.runes)}. Буст срезает время, но не отменяет его.</p>
      <div class="ao-boosts">${list}</div>
    `);
    card.querySelector('[data-close]').onclick = () => this.closeModal();
    card.querySelectorAll('[data-boost]').forEach((b) => {
      b.onclick = () => {
        if (this.game.buyBoost) this.game.buyBoost(b.dataset.boost);
        else this.toast('Буст покупается на сервере');
      };
    });
  }

  // ── рейтинг ───────────────────────────────────────────────────────────────
  openRating() {
    const state = this.game.state;
    const power = fieldPower(state.rigs);
    const buildRows = (data) => {
      if (!data?.players?.length) {
        return `<p class="ao-hint">Рейтинг загружается с сервера. Пока видно только твою силу поля: ${power}.</p>`;
      }
      return data.players.map((r) => `<div class="ao-rate-row ${r.isMe ? 'me' : ''}">
          <span class="ao-rate-place">${r.place}</span>
          <span class="ao-rate-name">${r.name}${r.isMe ? ' (ты)' : ''}</span>
          <span class="ao-rate-rank">${r.rank}</span>
          <span class="ao-rate-power">${fmt(r.power)}</span>
        </div>`).join('');
    };
    const buildMine = (data) => {
      const me = data?.me;
      if (!me) return '';
      return `<div class="ao-rate-row ao-rate-self" id="aoRateSelf">
        <span class="ao-rate-place">${me.hidden ? '—' : (me.place ?? '—')}</span>
        <span class="ao-rate-name">${me.hidden ? 'Ты (скрыт из рейтинга)' : 'Ты'}</span>
        <span class="ao-rate-rank">${me.rank}</span>
        <span class="ao-rate-power">${fmt(me.power)}</span>
      </div>`;
    };

    const data = this.ratingData || null;
    const card = this.openModal(`
      <button class="ao-x" data-close>×</button>
      <h3>Рейтинг</h3>
      <p class="ao-sub">Сезон ${new Date().toISOString().slice(0, 7)} · сила поля ${power} · ${this.rankFor(power)}</p>
      <div class="ao-rates">${buildRows(data)}</div>
      ${buildMine(data)}
    `);
    card.querySelector('[data-close]').onclick = () => this.closeModal();

    // Один запрос: раньше openRating() вызывал сам себя после fetch → шторм /leaderboard.
    if (this._ratingFetch) return;
    this._ratingFetch = true;
    this.game.loadLeaderboard?.().then((res) => {
      this._ratingFetch = false;
      if (!res?.players) return;
      this.ratingData = res;
      if (!this.modal.classList.contains('open')) return;
      const box = this.modal.querySelector('.ao-rates');
      if (box) box.innerHTML = buildRows(res);
      const old = this.modal.querySelector('#aoRateSelf');
      const html = buildMine(res);
      if (old && html) old.outerHTML = html;
      else if (!old && html) this.modal.querySelector('.ao-card')?.insertAdjacentHTML('beforeend', html);
    }).catch(() => { this._ratingFetch = false; });
  }

  // ── руны и обменник ───────────────────────────────────────────────────────
  openRunes() {
    const state = this.game.state;
    const ex = this.exchangeStatus || null;
    const rates = ex?.rates || { in_per_field: 100, out_per_field: 2000, daily_in_cap: 5000, daily_out_cap: 5, min_tenure_days: 7 };
    const allowed = ex ? ex.allowed : null;
    const tenure = ex?.tenureDays;
    const rem = ex?.remaining;
    const fieldRunes = ex?.fieldRunes;

    if (!ex && this.game.hasServer?.()) {
      // статус ещё не загружен: сначала тянем его, потом рисуем с данными,
      // иначе первый показ всегда «обменник проверяет стаж на сервере»
      this.refreshExchange().then(() => {
        if (this.modal.classList.contains('open')) this.openRunes();
      });
    }

    const statusLine = allowed === null
      ? '<p class="ao-hint">Обменник проверяет стаж и лимиты на сервере.</p>'
      : allowed
        ? `<p class="ao-hint">Стаж ${tenure} дн — обменник открыт. За сегодня можно внести ${rem.in} рабочих рун, вывести ${rem.out}.</p>`
        : `<p class="ao-hint">Обменник откроется на ${rates.min_tenure_days}-й день игры. Сейчас ${tenure} дн.</p>`;

    const card = this.openModal(`
      <button class="ao-x" data-close>×</button>
      <h3>Руны</h3>
      <p class="ao-sub">Игровые ᚱ ${fmt(state.runes)} · рабочие ᚱ ${fieldRunes == null ? '—' : fmt(fieldRunes)}</p>
      <div class="ao-rate-cards">
        <div class="ao-rate-card">
          <b>Внести в игру</b>
          <span>1 рабочая = ${rates.in_per_field} игровых</span>
        </div>
        <div class="ao-rate-card">
          <b>Вывести из игры</b>
          <span>${rates.out_per_field} игровых = 1 рабочая</span>
        </div>
      </div>
      ${statusLine}
      <div class="ao-exchange" ${allowed === false ? 'inert' : ''}>
        <button class="ao-boost" data-ex="in" ${allowed === false ? 'disabled' : ''}>
          <b>Внести 1 рабочую</b>
          <span>получишь ${rates.in_per_field} игровых</span>
          <em>вход</em>
        </button>
        <button class="ao-boost" data-ex="out" ${allowed === false ? 'disabled' : ''}>
          <b>Вывести ${rates.out_per_field} игровых</b>
          <span>получишь 1 рабочую</span>
          <em>выход</em>
        </button>
      </div>
      <p class="ao-hint">Курс асимметричный не случайно: при зеркальном курсе руны гонялись бы туда-обратно без потерь.</p>
    `);

    card.querySelector('[data-close]').onclick = () => this.closeModal();
    card.querySelectorAll('[data-ex]').forEach((b) => {
      b.onclick = async () => {
        const dir = b.dataset.ex;
        const amount = dir === 'in' ? 1 : rates.out_per_field;
        try {
          await this.game.exchange(dir, amount);
          this.toast(dir === 'in' ? 'Руны внесены' : 'Руны выведены');
          await this.refreshExchange();
          this.openRunes();
        } catch (e) {
          this.toast(e.message);
        }
      };
    });

    if (!this.exchangeStatus) this.refreshExchange();
  }

  async refreshExchange() {
    try {
      this.exchangeStatus = await this.game.loadExchangeStatus();
    } catch {
      this.exchangeStatus = null;
    }
  }

  // ── карточка качалки ──────────────────────────────────────────────────────
  openRig() {
    const state = this.game.state;
    const rig = state.rigs[state.activeRig];
    if (!rig) return;
    const tc = tierCost(rig.tier, rig.index, state.currentLocation);
    const loc = locationById(state.currentLocation);
    const fieldIdle = totals(state.rigs).idle;
    const share = fieldIdle > 0 ? Math.round((idlePerSec(rig) / fieldIdle) * 100) : 0;

    const modsHtml = Object.entries(MODULES).map(([key, m]) => {
      const lvl = rig.mods[key] || 0;
      const cost = moduleCost(lvl);
      const maxed = lvl >= m.max;
      return `
        <button class="ao-mod ${maxed ? 'maxed' : ''}" data-mod="${key}" ${maxed ? 'disabled' : ''}>
          <b>${m.name}</b>
          <span>${m.desc}</span>
          <em>ур. ${lvl}/${m.max}${maxed ? '' : ` · 🛢️ ${cost}`}</em>
        </button>`;
    }).join('');

    const tiersHtml = Array.from({ length: MAX_TIER }, (_, i) => {
      const t = i + 1;
      const cls = t < rig.tier ? 'done' : t === rig.tier ? 'cur' : 'next';
      return `<span class="ao-tier ${cls}">${t}<i>${TIER_NAMES[i]}</i></span>`;
    }).join('');

    const card = this.openModal(`
      <button class="ao-x" data-close>×</button>
      <h3>Качалка №${rig.index}</h3>
      <p class="ao-sub">${TIER_NAMES[rig.tier - 1]} · ${fmt(tapPerHit(rig))} за тап · ${fmt(idlePerSec(rig))}/сек</p>
      <div class="ao-tiers">${tiersHtml}</div>
      <button class="ao-btn ao-up" id="aoDoTier" ${tc == null ? 'disabled' : ''}>
        ${tc == null ? 'МАКСИМУМ' : `УЛУЧШИТЬ ДО ${rig.tier + 1} · ᚱ${tc}`}
      </button>
      <div class="ao-mods">${modsHtml}</div>
      <p class="ao-hint">Эта качалка даёт <b>${share}%</b> пассива поля. Модули покупаются нефтью из общего резервуара: сейчас ${fmt(state.stored || 0)} из ${fmt(fieldCap(state.rigs, state.reservoirLevel, state.effLevel))}. Локация ${loc.name}: 1 руна = ${loc.barrelsPerRune} баррелей.</p>
    `);

    card.querySelector('[data-close]').onclick = () => this.closeModal();
    card.querySelector('#aoDoTier').onclick = () => {
      this.game.buyTier();
      this.openRig();
    };
    card.querySelectorAll('[data-mod]').forEach((b) => {
      b.onclick = () => {
        this.game.buyModule(b.dataset.mod);
        this.openRig();
      };
    });
  }

  // ── карточка поля: резервуар и все качалки ────────────────────────────────
  openField() {
    const state = this.game.state;
    const cap = fieldCap(state.rigs, state.reservoirLevel, state.effLevel);
    const stored = state.stored || 0;
    const hours = reservoirHours(state.reservoirLevel, state.effLevel);
    const filled = filledHours(state.rigs, stored, state.effLevel);
    const rc = reservoirCost(state.reservoirLevel);
    const loc = locationById(state.currentLocation);
    const idle = totals(state.rigs).idle;
    // сколько рун накопится к утру от текущего заполнения
    const toMorning = sellValue(Math.max(0, cap - stored), loc.barrelsPerRune);

    const rigsHtml = state.rigs.map((r, i) => {
      const c = tierCost(r.tier, r.index, state.currentLocation);
      const cur = i === state.activeRig ? ' cur' : '';
      return `<button class="ao-frow${cur}" data-sel="${i}">
        <span class="ao-fnum">${i + 1}</span>
        <span class="ao-ftier">ступень ${r.tier}</span>
        <span class="ao-fcost">${c == null ? 'макс' : `ᚱ ${fmt(c)}`}</span>
      </button>`;
    }).join('');

    const card = this.openModal(`
      <button class="ao-x" data-close>×</button>
      <h3>Поле: ${loc.name}</h3>
      <p class="ao-sub">${state.rigs.length} из ${MAX_RIGS} качалок · пассив ${fmt(idle)}/сек · сила поля ${fieldPower(state.rigs)}</p>
      <div class="ao-res">
        <div class="ao-res-head">
          <b>Резервуар ур. ${state.reservoirLevel} из ${RESERVOIR_MAX}</b>
          <span>держит ${hours} ч</span>
        </div>
        <div class="ao-res-bar"><i style="width:${Math.min(100, (filled / Math.max(1, hours)) * 100).toFixed(0)}%"></i></div>
        <p class="ao-hint">Заполнен на ${filled.toFixed(1)} ч из ${hours} ч · к утру накопится ᚱ ${fmt(toMorning)}</p>
        <button class="ao-btn" id="aoDoRes" ${rc == null ? 'disabled' : ''}>
          ${rc == null ? 'РЕЗЕРВУАР НА МАКСИМУМЕ' : `УВЕЛИЧИТЬ РЕЗЕРВУАР · ᚱ${rc}`}
        </button>
      </div>
      <div class="ao-flist">${rigsHtml}</div>
    `);

    card.querySelector('[data-close]').onclick = () => this.closeModal();
    card.querySelector('#aoDoRes').onclick = () => {
      this.game.buyReservoir();
      this.openField();
    };
    card.querySelectorAll('[data-sel]').forEach((b) => {
      b.onclick = () => {
        this.game.selectRig(Number(b.dataset.sel));
        this.openRig();
      };
    });
  }

  // ── карта ─────────────────────────────────────────────────────────────────
  /** Сводка по месторождению для превью на карте. */
  fieldPreviewStats(locId) {
    const state = this.game.state;
    const loc = locationById(locId);
    const current = state.currentLocation === locId;
    const cached = state.fieldsByLocation?.[locId];
    const rigs = current ? state.rigs : (cached?.rigs || []);
    const idle = rigs.length ? totals(rigs).idle : 0;
    const hours = reservoirHours(state.reservoirLevel || 0, state.effLevel || 0);
    const cap = rigs.length
      ? fieldCap(rigs, state.reservoirLevel || 0, state.effLevel || 0)
      : 0;
    const stored = current ? (state.stored || 0) : 0;
    const maxTier = rigs.reduce((m, r) => Math.max(m, Number(r.tier) || 1), 0);
    return {
      loc,
      current,
      unlocked: state.unlocked[locId] != null,
      rigs: rigs.length,
      idle,
      hours,
      cap,
      stored,
      maxTier,
      power: fieldPower(rigs),
    };
  }

  openMap() {
    const state = this.game.state;
    const mapUrl = this.game.assetUrl?.('world/map-russia')
      || this.game.assetUrl?.('world/map')
      || '';

    const markers = LOCATIONS.map((loc) => {
      const unlocked = state.unlocked[loc.id] != null;
      const current = state.currentLocation === loc.id;
      const pin = loc.pin || { x: 50, y: 50 };
      const cls = ['ao-marker', unlocked ? 'open' : 'locked', current ? 'cur' : ''].join(' ');
      const label = unlocked ? String((current ? state.rigs : state.fieldsByLocation?.[loc.id]?.rigs || []).length || (unlocked ? 1 : 0)) : '🔒';
      return `<button type="button" class="${cls}" data-pin="${loc.id}" style="left:${pin.x}%;top:${pin.y}%" aria-label="${loc.name}">
        <b>${label}</b>
        <span>${loc.name.split(' ')[0]}</span>
      </button>`;
    }).join('');

    const card = this.openModal(`
      <button class="ao-x" data-close>×</button>
      <h3>Карта промысла</h3>
      <p class="ao-sub">Открыто ${Object.keys(state.unlocked).length} из ${LOCATIONS.length} · ткни качалку</p>
      <div class="ao-mapwrap">
        ${mapUrl ? `<img src="${mapUrl}" alt="Карта месторождений" draggable="false">` : ''}
        <div class="ao-mapgrid">${markers}</div>
      </div>
      <div class="ao-map-preview" id="aoMapPreview">
        <p class="ao-hint">Выбери месторождение на карте</p>
      </div>
    `);

    const preview = card.querySelector('#aoMapPreview');
    const showPreview = (locId) => {
      const p = this.fieldPreviewStats(locId);
      const st = unlockState(p.loc, {
        rigs: state.rigs,
        runes: state.runes,
        unlocked: state.unlocked,
        fieldTiers: state.unlocked,
      });
      const progress = !p.unlocked
        ? `<div class="ao-loc-progress">${st.progress.map((x) => `<span class="${x.done ? 'done' : ''}">${x.text}</span>`).join('')}</div>`
        : '';
      let action = '';
      if (p.current) {
        action = `<button class="ao-btn" data-go="${locId}">На поле</button>`;
      } else if (p.unlocked) {
        action = `<button class="ao-btn" data-go="${locId}">Перейти</button>`;
      } else if (st.ok) {
        action = `<button class="ao-btn" data-go="${locId}">Открыть · ᚱ${p.loc.unlock?.runes || 0}</button>`;
      } else {
        action = `<button class="ao-btn" disabled>Ещё закрыто</button>`;
      }

      const stats = p.unlocked ? `
        <div class="ao-map-stats">
          <div><b>${p.rigs}</b><span>качалок</span></div>
          <div><b>${fmt(p.idle)}/с</b><span>пассив</span></div>
          <div><b>${fmt(p.cap)}</b><span>резервуар</span></div>
          <div><b>${p.hours.toFixed(0)}ч</b><span>ёмкость</span></div>
          <div><b>${p.maxTier || 1}</b><span>ступень</span></div>
          <div><b>x${p.loc.output.toFixed(1)}</b><span>добыча</span></div>
        </div>
        <p class="ao-map-eco">1ᚱ = ${p.loc.barrelsPerRune} барр · цены апгрейда x${p.loc.costMult.toFixed(1)}${p.current && p.stored ? ` · в баке ${fmt(p.stored)}` : ''}</p>
      ` : `
        <p class="ao-map-eco">Добыча x${p.loc.output.toFixed(1)} · 1ᚱ = ${p.loc.barrelsPerRune} барр · цены x${p.loc.costMult.toFixed(1)}</p>
      `;

      preview.innerHTML = `
        <div class="ao-map-head">
          ${this.icon(`icon-loc-${locId === 'yard' ? 'yard' : locId}`, 'ao-ico ao-ico-loc')}
          <div>
            <b>${p.loc.name}</b>
            <span>${p.loc.region || ''}${p.current ? ' · вы здесь' : p.unlocked ? ' · открыто' : ' · закрыто'}</span>
          </div>
        </div>
        <p class="ao-loc-blurb">${p.loc.blurb}</p>
        ${stats}
        ${progress}
        <div class="ao-map-actions">${action}</div>
      `;
      preview.querySelector('[data-go]')?.addEventListener('click', async () => {
        const id = locId;
        if (state.unlocked[id] == null) {
          if (!this.game.unlockLocation(id)) return;
        }
        await this.game.switchLocation(id);
        this.closeModal();
      });
    };

    card.querySelector('[data-close]').onclick = () => this.closeModal();
    card.querySelectorAll('[data-pin]').forEach((b) => {
      b.onclick = () => {
        card.querySelectorAll('.ao-marker').forEach((m) => m.classList.remove('focus'));
        b.classList.add('focus');
        showPreview(b.dataset.pin);
      };
    });
    // сразу превью текущей
    const curBtn = card.querySelector(`.ao-marker[data-pin="${state.currentLocation}"]`);
    if (curBtn) {
      curBtn.classList.add('focus');
      showPreview(state.currentLocation);
    }
  }

  // ── офлайн ────────────────────────────────────────────────────────────────
  offline(summary, onOk) {
    const mins = Math.round(summary.seconds / 60);
    const capped = summary.cappedBy === 'tank' ? 'бак заполнен' : summary.cappedBy === 'time' ? 'лимит 8 часов' : 'полный сбор';
    const card = this.openModal(`
      <h3>Пока тебя не было</h3>
      <p class="ao-sub">${mins} мин · КПД ${Math.round(summary.eff * 100)}% · ${capped}</p>
      <div class="ao-offline">
        <span class="ao-oilico big"></span>
        <b>+${fmt(summary.barrels)}</b>
        <small>баррелей</small>
      </div>
      <button class="ao-btn" data-ok>Забрать</button>
    `);
    card.querySelector('[data-ok]').onclick = () => {
      this.closeModal();
      onOk?.();
    };
  }

  // ── вспомогательный экран для отладки ─────────────────────────────────────
  openStats() {
    const s = this.game.state;
    this.openModal(`
      <h3>Сводка</h3>
      <p class="ao-sub">тапов ${s.stats.taps} · продано ${fmt(s.stats.sold)} · криков ${s.stats.shouts}</p>
      <button class="ao-btn" data-close>Закрыть</button>
    `).querySelector('[data-close]').onclick = () => this.closeModal();
  }
}
