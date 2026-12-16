/**
 * ASGARD Oil — Level 1 playable prototype
 * Механика: tap → oil, idle от качалки/ярлов, LEVEL-UP, frenzy, склад, милестоун.
 */
(() => {
  'use strict';

  const STAGE = 1;
  const STAGES_TOTAL = 11;
  const SAVE_KEY = 'asgard-oil-l1-v1';
  const TICK_MS = 100;
  const FRENZY_MS = 10000;
  const FRENZY_CD_MS = 45000;
  const FRENZY_MULT = 3;
  const STORAGE_WARN = 0.92;

  const SUFFIXES = [
    '', 'K', 'M', 'B', 'T',
    'aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg', 'hh', 'ii', 'jj',
  ];

  const MANAGERS = [
    { id: 'bjorn', name: 'Бьорн', title: 'Качальщик', cost: 50, rate: 1.2, unlockAt: 0 },
    { id: 'sigrid', name: 'Сигрид', title: 'Бригадир', cost: 400, rate: 9, unlockAt: 5 },
    { id: 'ragnar', name: 'Рагнар', title: 'Ярл промысла', cost: 3500, rate: 65, unlockAt: 12 },
    { id: 'freya', name: 'Фрейя', title: 'Руно-логист', cost: 28000, rate: 420, unlockAt: 20 },
  ];

  const MILESTONE_GOAL = 8.76e6; // 8.76M для L1 (в оригинале B — здесь масштаб двора)

  function formatNum(n, opts = {}) {
    n = Math.max(0, Number(n) || 0);
    const decimals = opts.rate ? true : false;
    if (n < 1000) {
      if (decimals) {
        if (n < 10) return n.toFixed(1).replace(/\.0$/, '');
        return String(Math.floor(n));
      }
      return String(Math.floor(n));
    }
    let tier = 0;
    let v = n;
    while (v >= 1000 && tier < SUFFIXES.length - 1) {
      v /= 1000;
      tier += 1;
    }
    const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2;
    return v.toFixed(digits).replace(/\.0+$/, '').replace(/(\.\d)0$/, '$1') + SUFFIXES[tier];
  }

  function clamp(v, a, b) {
    return Math.max(a, Math.min(b, v));
  }

  function tapPower(level) {
    return 1 * Math.pow(1.18, level - 1);
  }

  function pumpIdle(level) {
    return 0.15 * Math.pow(1.16, level - 1);
  }

  function levelUpCost(level) {
    return Math.floor(15 * Math.pow(1.15, level - 1));
  }

  function storageCap(level, extra) {
    return Math.floor(80 + level * 28 + (extra || 0));
  }

  function defaultState() {
    return {
      oil: 0,
      gems: 0,
      earned: 0,
      pumpLevel: 1,
      playerLevel: 1,
      xp: 0,
      storageExtra: 0,
      managers: Object.fromEntries(MANAGERS.map((m) => [m.id, 0])),
      frenzyUntil: 0,
      frenzyReadyAt: 0,
      milestoneClaimed: false,
      stageCleared: false,
      totalTaps: 0,
      startedAt: Date.now(),
    };
  }

  let state = load() || defaultState();
  let lastTick = performance.now();
  let floatingSeq = 0;
  let managersDirty = true;
  let lastUiSec = -1;
  let lastSaveAt = 0;

  const el = {
    oil: document.getElementById('oilValue'),
    rate: document.getElementById('rateValue'),
    gems: document.getElementById('gemsValue'),
    stage: document.getElementById('stageValue'),
    xpFill: document.getElementById('xpFill'),
    xpLabel: document.getElementById('xpLabel'),
    storageText: document.getElementById('storageText'),
    storageFill: document.getElementById('storageFill'),
    levelBtn: document.getElementById('levelUpBtn'),
    levelCost: document.getElementById('levelCost'),
    pumpLevel: document.getElementById('pumpLevel'),
    tapZone: document.getElementById('tapZone'),
    pump: document.getElementById('pump'),
    floats: document.getElementById('floats'),
    managers: document.getElementById('managers'),
    frenzyBtn: document.getElementById('frenzyBtn'),
    frenzyCd: document.getElementById('frenzyCd'),
    milestone: document.getElementById('milestone'),
    milestoneVal: document.getElementById('milestoneVal'),
    panelStats: document.getElementById('panelStats'),
    panelUpgrades: document.getElementById('panelUpgrades'),
    winModal: document.getElementById('winModal'),
    toast: document.getElementById('toast'),
    energyFill: document.getElementById('energyFill'),
  };

  function load() {
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const base = defaultState();
      return { ...base, ...parsed, managers: { ...base.managers, ...(parsed.managers || {}) } };
    } catch {
      return null;
    }
  }

  function save() {
    localStorage.setItem(SAVE_KEY, JSON.stringify(state));
  }

  function frenzyMult() {
    return Date.now() < state.frenzyUntil ? FRENZY_MULT : 1;
  }

  function managersRate() {
    return MANAGERS.reduce((sum, m) => sum + (state.managers[m.id] || 0) * m.rate, 0);
  }

  function idlePerSec() {
    return (pumpIdle(state.pumpLevel) + managersRate()) * frenzyMult();
  }

  function currentTap() {
    return tapPower(state.pumpLevel) * frenzyMult();
  }

  function storageMax() {
    return storageCap(state.pumpLevel, state.storageExtra);
  }

  function storageUsedApprox() {
    // склад = «накопленная добыча до продажи»; здесь oil лежит в одном пуле,
    // визуально заполняем от остатка до следующего level-up / капа.
    const cap = storageMax();
    const soft = state.oil % Math.max(cap, 1);
    return soft;
  }

  function xpNeed(level) {
    return Math.floor(40 + level * 25);
  }

  function addOil(amount, opts = {}) {
    if (amount <= 0) return 0;
    const gained = amount;
    state.oil += gained;
    state.earned += gained;
    if (!opts.silentXp) {
      state.xp += Math.max(0.2, Math.sqrt(gained) * 0.35);
      while (state.xp >= xpNeed(state.playerLevel)) {
        state.xp -= xpNeed(state.playerLevel);
        state.playerLevel += 1;
        state.gems += 1;
        toast(`Уровень ярла ${state.playerLevel}! +1 руна`);
      }
    }
    checkMilestone();
    return gained;
  }

  function checkMilestone() {
    if (!state.milestoneClaimed && state.earned >= MILESTONE_GOAL) {
      state.milestoneClaimed = true;
      state.gems += 5;
      toast('Милестоун двора! +5 рун');
    }
    if (!state.stageCleared && state.pumpLevel >= 25 && state.earned >= 1e5) {
      state.stageCleared = true;
      showWin();
    }
  }

  function spawnFloat(x, y, text) {
    const node = document.createElement('div');
    node.className = 'float';
    node.textContent = text;
    node.style.left = `${x}px`;
    node.style.top = `${y}px`;
    node.style.setProperty('--drift', `${(Math.random() * 40 - 20).toFixed(1)}px`);
    el.floats.appendChild(node);
    floatingSeq += 1;
    setTimeout(() => node.remove(), 900);
  }

  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.toast.classList.remove('show'), 2200);
  }

  function showWin() {
    el.winModal.classList.add('open');
  }

  function doTap(clientX, clientY) {
    const gain = addOil(currentTap());
    state.totalTaps += 1;
    const rect = el.tapZone.getBoundingClientRect();
    const x = (clientX ?? rect.left + rect.width * 0.55) - rect.left;
    const y = (clientY ?? rect.top + rect.height * 0.42) - rect.top;
    spawnFloat(x, y, `+${formatNum(gain)}`);
    el.pump.classList.remove('nod');
    void el.pump.offsetWidth;
    el.pump.classList.add('nod');
    el.tapZone.classList.add('pulse');
    setTimeout(() => el.tapZone.classList.remove('pulse'), 120);
    render(true);
    save();
  }

  function tryLevelUp() {
    const cost = levelUpCost(state.pumpLevel);
    if (state.oil < cost) {
      toast('Не хватает нефти');
      return;
    }
    state.oil -= cost;
    state.pumpLevel += 1;
    managersDirty = true;
    toast(`Качалка ур. ${state.pumpLevel}`);
    checkMilestone();
    render(true);
    save();
  }

  function tryHire(id) {
    const def = MANAGERS.find((m) => m.id === id);
    if (!def) return;
    if (state.pumpLevel < def.unlockAt) {
      toast(`Откроется на ур. качалки ${def.unlockAt}`);
      return;
    }
    const owned = state.managers[id] || 0;
    const cost = Math.floor(def.cost * Math.pow(1.12, owned));
    if (state.oil < cost) {
      toast('Не хватает нефти');
      return;
    }
    state.oil -= cost;
    state.managers[id] = owned + 1;
    managersDirty = true;
    toast(`${def.name} ×${state.managers[id]}`);
    render(true);
    save();
  }

  function tryFrenzy() {
    const now = Date.now();
    if (now < state.frenzyReadyAt) return;
    state.frenzyUntil = now + FRENZY_MS;
    state.frenzyReadyAt = now + FRENZY_CD_MS;
    el.tapZone.classList.add('frenzy');
    setTimeout(() => el.tapZone.classList.remove('frenzy'), FRENZY_MS);
    toast(`Берсерк ×${FRENZY_MULT}!`);
    render();
    save();
  }

  function buyStorage() {
    const cost = Math.floor(200 * Math.pow(1.35, state.storageExtra / 40));
    if (state.oil < cost) {
      toast('Не хватает нефти');
      return;
    }
    state.oil -= cost;
    state.storageExtra += 40;
    toast('Склад расширен');
    render();
    save();
  }

  function renderManagers() {
    if (!managersDirty) return;
    managersDirty = false;
    el.managers.innerHTML = MANAGERS.map((m) => {
      const owned = state.managers[m.id] || 0;
      const locked = state.pumpLevel < m.unlockAt;
      const cost = Math.floor(m.cost * Math.pow(1.12, owned));
      return `
        <button class="mgr ${locked ? 'locked' : ''}" data-hire="${m.id}" ${locked ? 'disabled' : ''}>
          <span class="mgr-avatar" data-who="${m.id}"></span>
          <span class="mgr-meta">
            <strong>${m.name}</strong>
            <small>${locked ? `ур. ${m.unlockAt}` : `${formatNum(m.rate, { rate: true })}/с · ×${owned}`}</small>
            <em>${locked ? '🔒' : formatNum(cost)}</em>
          </span>
        </button>
      `;
    }).join('');
  }

  function render(forceManagers) {
    if (forceManagers) managersDirty = true;
    const rate = idlePerSec();
    const cost = levelUpCost(state.pumpLevel);
    const cap = storageMax();
    const used = Math.min(cap, storageUsedApprox());
    const canUp = state.oil >= cost;
    const now = Date.now();
    const frenzyOn = now < state.frenzyUntil;
    const cdLeft = Math.max(0, state.frenzyReadyAt - now);

    el.oil.textContent = formatNum(state.oil);
    el.rate.textContent = `${formatNum(rate, { rate: true })}/сек`;
    el.gems.textContent = String(state.gems);
    el.stage.textContent = `${STAGE}/${STAGES_TOTAL}`;
    el.pumpLevel.textContent = `ур. ${state.pumpLevel}`;
    el.levelCost.textContent = formatNum(cost);
    el.levelBtn.classList.toggle('ready', canUp);
    el.levelBtn.disabled = !canUp;

    const need = xpNeed(state.playerLevel);
    el.xpFill.style.width = `${clamp((state.xp / need) * 100, 0, 100)}%`;
    el.xpLabel.textContent = `Ярл ${state.playerLevel}`;

    el.storageText.textContent = `${Math.floor(used)}/${cap}`;
    el.storageFill.style.width = `${clamp((used / cap) * 100, 0, 100)}%`;
    el.storageFill.classList.toggle('hot', used / cap >= STORAGE_WARN);

    el.milestoneVal.textContent = formatNum(MILESTONE_GOAL);
    el.milestone.classList.toggle('done', state.milestoneClaimed);
    el.milestone.querySelector('.ms-prog').style.width =
      `${clamp((state.earned / MILESTONE_GOAL) * 100, 0, 100)}%`;

    el.frenzyBtn.classList.toggle('active', frenzyOn);
    el.frenzyBtn.classList.toggle('cooling', !frenzyOn && cdLeft > 0);
    el.frenzyBtn.disabled = cdLeft > 0 && !frenzyOn;
    el.frenzyCd.textContent = frenzyOn
      ? `${Math.ceil((state.frenzyUntil - now) / 1000)}с`
      : cdLeft > 0
        ? `${Math.ceil(cdLeft / 1000)}с`
        : 'GO';

    const energy = frenzyOn
      ? (state.frenzyUntil - now) / FRENZY_MS
      : cdLeft > 0
        ? 1 - cdLeft / FRENZY_CD_MS
        : 1;
    el.energyFill.style.height = `${clamp(energy * 100, 4, 100)}%`;

    renderManagers();

    document.getElementById('statTap').textContent = formatNum(currentTap(), { rate: true });
    document.getElementById('statIdle').textContent = `${formatNum(rate, { rate: true })}/с`;
    document.getElementById('statEarned').textContent = formatNum(state.earned);
    document.getElementById('statTaps').textContent = String(state.totalTaps);
    document.getElementById('storageBuyCost').textContent = formatNum(
      Math.floor(200 * Math.pow(1.35, state.storageExtra / 40)),
    );
  }

  function grantIdleXp(dt) {
    if (dt <= 0) return;
    state.xp += dt * 0.15;
    while (state.xp >= xpNeed(state.playerLevel)) {
      state.xp -= xpNeed(state.playerLevel);
      state.playerLevel += 1;
      state.gems += 1;
      toast(`Уровень ярла ${state.playerLevel}! +1 руна`);
    }
  }

  function tick(now) {
    const dt = Math.min(0.25, (now - lastTick) / 1000);
    lastTick = now;
    const rate = idlePerSec();
    if (rate > 0) addOil(rate * dt, { silentXp: true });
    grantIdleXp(dt);
    checkMilestone();

    const sec = Math.floor(now / 100);
    if (sec !== lastUiSec) {
      lastUiSec = sec;
      render();
    }
    if (now - lastSaveAt > 2000) {
      lastSaveAt = now;
      save();
    }
    requestAnimationFrame(tick);
  }

  // events
  el.tapZone.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    doTap(e.clientX, e.clientY);
  });

  el.levelBtn.addEventListener('click', tryLevelUp);
  el.frenzyBtn.addEventListener('click', tryFrenzy);

  el.managers.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-hire]');
    if (!btn) return;
    tryHire(btn.dataset.hire);
  });

  document.getElementById('btnStats').addEventListener('click', () => {
    el.panelStats.classList.toggle('open');
    el.panelUpgrades.classList.remove('open');
  });
  document.getElementById('btnUpgrades').addEventListener('click', () => {
    el.panelUpgrades.classList.toggle('open');
    el.panelStats.classList.remove('open');
  });
  document.getElementById('buyStorage').addEventListener('click', buyStorage);
  document.getElementById('resetSave').addEventListener('click', () => {
    if (!confirm('Сбросить прогресс уровня 1?')) return;
    state = defaultState();
    save();
    el.winModal.classList.remove('open');
    toast('Промысел с нуля');
    render();
  });
  document.getElementById('winClose').addEventListener('click', () => {
    el.winModal.classList.remove('open');
  });
  document.querySelectorAll('[data-close-panel]').forEach((b) => {
    b.addEventListener('click', () => {
      el.panelStats.classList.remove('open');
      el.panelUpgrades.classList.remove('open');
    });
  });

  // keyboard help for desktop
  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space') {
      e.preventDefault();
      doTap();
    }
    if (e.key === 'u' || e.key === 'U') tryLevelUp();
    if (e.key === 'f' || e.key === 'F') tryFrenzy();
  });

  render();
  requestAnimationFrame(tick);
  toast('Тапай по качалке — качай чёрное золото Асгарда');
})();
