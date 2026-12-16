window.AsgardOfficeSchedulePage=(function(){
  const {$, $$, esc, toast, showModal, closeModal} = AsgardUI;
  const isDirRole = (r)=> (window.AsgardAuth&&AsgardAuth.isDirectorRole)?AsgardAuth.isDirectorRole(r):(String(r||"" )==="DIRECTOR"||String(r||"" ).startsWith("DIRECTOR_"));

  /* Статусы дня. «отп» — ОТПУСК: витрина из графика отпусков, руками не ставится.
     «мед» и «ож» приходят из общего табеля (медосмотр и ожидание рейса). */
  const STATUS = [
    {code:"оф", label:"В офисе",             color:"var(--blue-l)"},
    {code:"уд", label:"Удалёнка",           color:"var(--cyan)"},
    {code:"об", label:"На объекте",         color:"var(--ok-t)"},
    {code:"бн", label:"На больничном",      color:"var(--err-t)"},
    {code:"сс", label:"За свой счёт",       color:"var(--amber)"},
    {code:"км", label:"Командировка",       color:"var(--purple)"},
    {code:"пг", label:"Встреча/переговоры", color:"var(--info-t)"},
    {code:"уч", label:"Учёба",              color:"var(--ok)"},
    {code:"ск", label:"Склад",              color:"var(--t2)"},
    {code:"мед",label:"Медосмотр",          color:"var(--info-t)"},
    {code:"ож", label:"Ожидание",           color:"var(--t3)"},
    {code:"вх", label:"Выходной",           color:"var(--t3)"},
    {code:"отп",label:"Отпуск",             color:"var(--gold)"},
    {code:"нп", label:"Не подтверждён",     color:"var(--err-t)"},
  ];

  const VAC_CODE = "отп";
  /* «нп» — машинный статус «не подтверждён»: ставит система, когда снят ложный
     «оф» (не было прохода СКУД). В ручном выборе его нет — как «отп». */
  const DISPUTE_CODE = "нп";
  /* В селекторе статуса отпуска НЕТ — он приходит только из графика отпусков. */
  const PICKER_STATUS = STATUS.filter(s=>s.code!==VAC_CODE && s.code!==DISPUTE_CODE);

  const MONTHS_RU = ['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];

  const IC_CAL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="17" rx="2.5"/><path d="M3 9h18M8 2.5v3M16 2.5v3"/><path d="M7.5 13h2M11 13h2M14.5 13h2M7.5 17h2M11 17h2"/></svg>';

  function resolveColor(col){
    if(!col || !String(col).includes('var(')) return col;
    const el=document.createElement('div');
    el.style.color=col;
    document.body.appendChild(el);
    const resolved=getComputedStyle(el).color;
    el.remove();
    return resolved;
  }
  function parseToRGB(col){
    if(!col) return null;
    let c=String(col).trim();
    if(!c) return null;
    if(c.includes('var(')) c=resolveColor(c);
    if(/^rgba?\(/i.test(c)){
      const m=c.match(/rgba?\(([^)]+)\)/i);
      if(!m) return null;
      const parts=m[1].split(',').map(x=>x.trim());
      const r=parseFloat(parts[0]), g=parseFloat(parts[1]), b=parseFloat(parts[2]);
      if([r,g,b].some(v=>Number.isNaN(v))) return null;
      return {r:Math.max(0,Math.min(255,Math.round(r))), g:Math.max(0,Math.min(255,Math.round(g))), b:Math.max(0,Math.min(255,Math.round(b)))};
    }
    if(c[0]==='#') c=c.slice(1);
    if(c.length===3) c=c.split('').map(ch=>ch+ch).join('');
    if(c.length!==6) return null;
    const r=parseInt(c.slice(0,2),16), g=parseInt(c.slice(2,4),16), b=parseInt(c.slice(4,6),16);
    if([r,g,b].some(v=>Number.isNaN(v))) return null;
    return {r,g,b};
  }
  function luminance({r,g,b}){
    const sr=[r,g,b].map(v=>{
      v/=255;
      return v<=0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4);
    });
    return 0.2126*sr[0] + 0.7152*sr[1] + 0.0722*sr[2];
  }
  function safeBaseColor(col){
    const rgb=parseToRGB(col);
    if(!rgb) return "var(--t2)";
    if(luminance(rgb) > 0.92) return "var(--t2)";
    return col;
  }
  function toRGBA(col, a){
    const rgb=parseToRGB(col);
    if(!rgb) return `rgba(148,163,184,${a})`;
    return `rgba(${rgb.r},${rgb.g},${rgb.b},${a})`;
  }

  function ymd(d){
    const x=new Date(d);
    const y=x.getFullYear();
    const m=String(x.getMonth()+1).padStart(2,'0');
    const dd=String(x.getDate()).padStart(2,'0');
    return `${y}-${m}-${dd}`;
  }
  function daysInMonth(year, month){ return new Date(year, month+1, 0).getDate(); }

  function fmtDM(iso){ const p=String(iso||'').slice(0,10).split('-'); return p.length===3?`${p[2]}.${p[1]}`:String(iso||''); }
  function fmtRange(a,b){ return `${fmtDM(a)}–${fmtDM(b)}`; }

  /* Короткие подписи праздников для шапки колонки (полный title — в tooltip). */
  const HOL_SHORT = {
    'День народного единства': 'Нар. ед.',
    'Новый год': 'Нов. год',
    'Рождество Христово': 'Рожд.',
    'День защитника Отечества': '23 фев',
    'Международный женский день': '8 марта',
    'Праздник Весны и Труда': '1 мая',
    'День Победы': '9 мая',
    'День России': 'День РФ',
  };
  function shortHol(title){
    const t = String(title || '').trim();
    if(!t) return 'ПР';
    if(HOL_SHORT[t]) return HOL_SHORT[t];
    if(t.length <= 12) return t;
    return t.slice(0, 10).trim() + '…';
  }
  function startOfWeekMon(d){
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const dow = x.getDay(); // 0=вс
    const back = dow === 0 ? 6 : dow - 1;
    x.setDate(x.getDate() - back);
    return x;
  }
  function addDaysDate(d, n){
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    x.setDate(x.getDate() + n);
    return x;
  }

  /* ── Авторизованный GET (график отпусков / производственный календарь) ── */
  async function apiGet(path){
    try{
      const t=localStorage.getItem('asgard_token')||'';
      const r=await fetch(path,{headers:{'Authorization':'Bearer '+t}});
      if(!r.ok) return null;
      return await r.json();
    }catch(e){
      console.warn('[office_schedule] apiGet failed', path, e);
      return null;
    }
  }

  /* Авторизованный запрос с телом (PUT/POST/DELETE) — импорт, привязка ФИО, правка часов. */
  async function apiSend(path, method, body){
    const t=localStorage.getItem('asgard_token')||'';
    const opt={ method, headers:{'Authorization':'Bearer '+t} };
    if(body instanceof FormData){ opt.body=body; }
    else if(body!==undefined){ opt.headers['Content-Type']='application/json'; opt.body=JSON.stringify(body); }
    const r=await fetch(path, opt);
    let j=null;
    try{ j=await r.json(); }catch(_){}
    if(!r.ok){
      const err=new Error((j&&(j.message||j.error))||('HTTP '+r.status));
      err.code=(j&&j.error)||'http_'+r.status;
      err.payload=j;
      throw err;
    }
    return j;
  }

  /* Часы: 475 → «7:55». */
  function hm(min){
    const m=Math.max(0, Math.round(Number(min)||0));
    return `${Math.floor(m/60)}:${String(m%60).padStart(2,'0')}`;
  }
  /* Часы с десятыми: 475 → 7.9 */
  function hh(min){ return Math.round((Number(min)||0)/6)/10; }

  /* Производственный календарь: iso → {is_working, kind, title}. */
  let calMap = new Map();
  /* Отпуска года: `${employee_id}|${iso}` → {status, date_from, date_to, days, fio}. */
  let vacMap = new Map();
  let loadedYear = null;

  async function loadYearData(year){
    if(loadedYear === year) return;
    const [cal, vac] = await Promise.all([
      apiGet(`/api/vacations/calendar?year=${year}`),
      apiGet(`/api/vacations/office?year=${year}`),
    ]);
    const cm = new Map();
    ((cal && cal.days) || []).forEach(d=>{
      if(!d || !d.date) return;
      cm.set(String(d.date).slice(0,10), {is_working: d.is_working !== false, kind: d.kind || '', title: d.title || ''});
    });
    const vm = new Map();
    ((vac && vac.vacations) || []).forEach(v=>{
      if(!v || !v.date_from || !v.date_to) return;
      const emp = Number(v.employee_id);
      if(!emp) return;
      const from = Date.parse(String(v.date_from).slice(0,10)+'T00:00:00Z');
      const to   = Date.parse(String(v.date_to).slice(0,10)+'T00:00:00Z');
      if(Number.isNaN(from) || Number.isNaN(to)) return;
      for(let t=from; t<=to; t+=86400000){
        const d = new Date(t);
        const iso = `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
        vm.set(`${emp}|${iso}`, {status: v.status, date_from: v.date_from, date_to: v.date_to, days: v.days, fio: v.fio});
      }
    });
    calMap = cm;
    vacMap = vm;
    loadedYear = year;
  }

  /* Нерабочий день: из производственного календаря, с фолбэком на сб/вс. */
  function isNonWorking(dateObj, iso){
    const c = calMap.get(iso);
    if(c) return !c.is_working;
    const gd = dateObj.getDay();
    return (gd === 0 || gd === 6);
  }
  function dayInfo(iso){ return calMap.get(iso) || null; }

  async function getColors(){
    const s = await AsgardDB.get("settings","app");
    let cfg = {};
    try{ cfg = s ? JSON.parse(s.value_json||"{}") : {}; }catch(e){}
    const custom = (cfg.status_colors && cfg.status_colors.office) ? cfg.status_colors.office : {};
    const colors = {};
    STATUS.forEach(st => { colors[st.code] = custom[st.code] || st.color; });
    return colors;
  }

  function isTestLikeName(name){
    const nm = String(name || '').trim().toLowerCase().replace(/ё/g, 'е');
    if(!nm) return false;
    return nm === 'тест' || nm === 'test'
      || nm.startsWith('тест ') || nm.startsWith('test ');
  }

  function isSkippedOfficeUser(u, staffRow){
    if(!u || !u.is_active) return true;
    // role_tag=office — вручную включённые в график (IT/Айти), даже при ADMIN/FIELD_WORKER
    const forceOffice = staffRow && String(staffRow.role_tag || '').toLowerCase() === 'office';
    if(!forceOffice && (u.role === 'BOT' || u.role === 'ADMIN' || u.role === 'FIELD_WORKER')) return true;
    if(u.role === 'BOT') return true;
    const login = String(u.login || '').toLowerCase();
    if(login.startsWith('test_') || login === 'mimir_bot') return true;
    if(isTestLikeName(u.name)) return true;
    return false;
  }

  async function loadDisplayStaff(){
    const staff = await AsgardDB.all("staff") || [];
    const users = await AsgardDB.all("users") || [];
    const userById = new Map(users.map(u => [u.id, u]));
    return staff.filter(s => {
      if(isTestLikeName(s.name)) return false;
      // Битая ссылка staff.user_id → несуществующий users (как «ТЕСТ ТЕСТ»)
      if(s.user_id && !userById.has(s.user_id)) return false;
      if(s.user_id){
        const u = userById.get(s.user_id);
        if(isSkippedOfficeUser(u, s)) return false;
      }
      return true;
    });
  }

  async function ensureStaffSeed(){
    const staff = await AsgardDB.all("staff") || [];
    const users = await AsgardDB.all("users") || [];
    // Получаем user_id уже существующих записей в staff
    const existingUserIds = new Set(staff.map(s => s.user_id));

    // Добавляем всех активных пользователей, которых нет в staff
    for(const u of users){
      if(isSkippedOfficeUser(u)) continue;
      if(existingUserIds.has(u.id)) continue;
      await AsgardDB.add("staff", {
        user_id: u.id,
        name: u.name || u.login,
        role_tag: u.role || "",
        created_at: new Date().toISOString()
      });
    }
  }

  async function loadPlanForMonth(staffIds, startDate, endDate){
    const all = await AsgardDB.all("staff_plan");
    const start=ymd(startDate), end=ymd(endDate);
    const m=new Map();
    (all||[]).forEach(p=>{
      if(!p || !p.date) return;
      if(!staffIds.includes(p.staff_id)) return;
      const d = ymd(p.date); // Нормализуем дату из API
      if(d < start || d > end) return;
      m.set(`${p.staff_id}|${d}`, {code: p.status_code||"", kind: p.kind||null});
    });
    return m;
  }

  function legendHtml(colors){
    const items = STATUS.map(s=>{
      const base = safeBaseColor(colors[s.code] || s.color);
      const vac = s.code===VAC_CODE ? ' sched-legend-item--vac' : '';
      return `<span class="sched-legend-item${vac}">
        <span class="sched-legend-box" style="background:${esc(base)}"></span>
        <span class="sched-legend-l">${esc(s.label)}</span>
      </span>`;
    }).join("");
    const hol = `<span class="sched-legend-item sched-legend-item--hol">
        <span class="sched-legend-box sched-legend-box--hol"></span>
        <span class="sched-legend-l">Праздник РФ</span>
      </span>`;
    const hint = `<span class="sched-legend-hint">«ОТП» — отпуск из графика отпусков; пунктирная рамка — период ждёт согласования директора</span>`;
    return `<div class="sched-legend">${items}${hol}${hint}</div>`;
  }

  /* Архивный год: год РАНЬШЕ планируемого. В окт–деке планируем следующий,
     поэтому в ноябре 2026 года 2026-й уже архивный: отпуска за него
     бухгалтерия учла в остатках на 01.01.2027, и ставим только ФАКТ
     «был в отпуске» — без списания дней.

     Раньше проверка писалась в трёх местах по-разному; ошиблись один раз —
     `2026 < 2026` ложно, и «Отпуск (факт)» не появлялся ни у кого. Теперь
     одна функция на файл, как в vacation-rules.js. */
  function isArchiveYear(planYear) {
    var y = Number(planYear);
    if (!isFinite(y)) return false;
    var now = new Date();
    var planningYear = (now.getMonth() + 1) >= 10 ? now.getFullYear() + 1 : now.getFullYear();
    return y < planningYear;
  }

  async function openPicker({staffId, staffName, dateIso, currentCode, colors}){
    return new Promise(resolve=>{
      // Для прошедших лет разрешён «отп» — как отметка ФАКТА «был в отпуске».
      // Дни при этом не списываются: остаток на 01.01 следующего года уже
      // посчитан бухгалтерией с учётом этих отпусков (07.12.2026).
      const isArchive = isArchiveYear(String(dateIso).slice(0, 4));
      const list = isArchive ? STATUS.filter(s=>s.code!==DISPUTE_CODE) : PICKER_STATUS;
      const schedOpts = list.map(s=>({ value: s.code, label: s.label + (s.code===VAC_CODE && isArchive ? ' (факт, дни не списываются)' : '') }));
      const hint = isArchive
        ? `<div class="muted" style="font-size:11.5px;line-height:1.5">Прошедший год: «Отпуск» ставится как <b>факт</b> — дни из баланса не списываются, остаток на 01.01.${Number(String(dateIso).slice(0,4))+1} уже посчитан бухгалтерией.</div>`
        : '';
      // Отпуск обычно длится 14 дней: ставить его 14 кликами — мучение.
      // Поле «по» заполняет ВЕСЬ диапазон одним сохранением (07.12.2026).
      const rangeHtml = `
          <div>
            <label for="schedTo">По какое число (необязательно)</label>
            <input class="input" type="date" id="schedTo" min="${esc(dateIso)}"
                   value="${esc(dateIso)}" autocomplete="off">
            <div class="muted" style="font-size:11px;margin-top:4px">
              Оставьте как есть — изменится один день. Укажите дату окончания — статус
              встанет на весь период (отпуск, командировка, больничный).
            </div>
          </div>`;
      const html = `
        <div class="stack" style="gap:12px">
          <div class="muted">Сотрудник: <b>${esc(staffName||"")}</b></div>
          <div class="muted">Дата: <b>${AsgardUI.formatDate(dateIso)}</b></div>
          <div>
            <label for="schedPick">Статус</label>
            <div id="crw_schedPick"></div>
            ${hint}
          </div>
          ${rangeHtml}
          <div class="row" style="gap:10px;justify-content:flex-end;margin-top:10px">
            <button class="btn ghost" data-act="clear">Очистить</button>
            <button class="btn ghost" data-act="cancel">Отмена</button>
            <button class="btn primary" data-act="save">Сохранить</button>
          </div>
        </div>`;
      showModal({title:"Статус дня", html, wide:false, onMount:()=>{
        $("#crw_schedPick")?.appendChild(CRSelect.create({
          id:'schedPick', fullWidth:true, value:currentCode||'',
          options: schedOpts, dropdownClass:'z-modal'
        }));
        $$("[data-act]").forEach(b=>b.addEventListener("click", async ()=>{
          const act=b.dataset.act;
          if(act==="cancel"){ closeModal(); resolve(null); return; }
          if(act==="clear"){ closeModal(); resolve(""); return; }
          const code=CRSelect.getValue("schedPick")||"";
          // Дата окончания: если раньше начала — молча берём один день,
          // чтобы не записать пустой/перевёрнутый диапазон.
          const toEl = document.getElementById("schedTo");
          let to = toEl && toEl.value ? String(toEl.value).slice(0, 10) : dateIso;
          if(!/^\d{4}-\d{2}-\d{2}$/.test(to) || to < dateIso) to = dateIso;
          closeModal();
          resolve({ code, from: dateIso, to });
        }));
      }});
    });
  }

  async function upsertPlan(staffId, dateIso, code){
    /* Отпуск в графике офиса руками не ставится — он приходит из графика
       отпусков. ИСКЛЮЧЕНИЕ (решение 07.12.2026): для прошедших лет ставим
       «отп» как ФАКТ («был в отпуске»), без списания дней. Нужно тем, кто
       отгулял 2026 до внедрения графика (Путков, Данилова) — остаток на
       01.01.2027 бухгалтерия уже посчитала с учётом этих отпусков, и
       списать их второй раз нельзя. */
    const planYear = Number(String(dateIso).slice(0, 4));
    const isArchive = isArchiveYear(planYear);
    if(code === VAC_CODE && !isArchive) return;
    const all = await AsgardDB.all("staff_plan");
    // Нормализуем дату: API возвращает "2026-02-11T00:00:00.000Z", а dateIso = "2026-02-11"
    const existing = (all||[]).find(p=>p.staff_id===staffId && ymd(p.date)===dateIso);
    // Ошибки НЕ глотаем: «оф» без прохода СКУД приходит как 409, и вызывающий
    // код должен показать понятное сообщение, а не «Сохранено».
    if(existing){
      if(code){
        await AsgardDB.put("staff_plan", Object.assign({}, existing, {status_code:code, updated_at:new Date().toISOString()}));
        return;
      }
      await AsgardDB.del("staff_plan", existing.id);
      return;
    }
    if(code){
      await AsgardDB.add("staff_plan", {staff_id:staffId, date:dateIso, status_code:code, updated_at:new Date().toISOString()});
    }
  }

  async function render({layout,title}){
    const auth=await AsgardAuth.requireUser();
    if(!auth){ location.hash="#/login"; return; }
    const user=auth.user;
    await ensureStaffSeed();

    let officeStrictOwn = true;
    try{
      const s = await AsgardDB.get("settings","app");
      const cfg = s ? JSON.parse(s.value_json||"{}") : {};
      if(cfg && cfg.schedules && typeof cfg.schedules.office_strict_own === "boolean"){
        officeStrictOwn = cfg.schedules.office_strict_own;
      }
    }catch(_){}

    const now = new Date();
    let viewYear = now.getFullYear();
    let viewMonth = now.getMonth();
    // month | week — на узком окне по умолчанию неделя (без «простыни» 30 колонок).
    let viewMode = (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width:767px)').matches)
      ? 'week' : 'month';
    let weekStart = startOfWeekMon(now);

    const staff = await loadDisplayStaff();
    const staffSorted = (staff||[]).sort((a,b)=>String(a.name||"").localeCompare(String(b.name||""), 'ru'));
    const staffIds = staffSorted.map(s=>s.id);
    const colors = await getColors();

    /* Данные часов за месяц (дашборд + часы в ячейках + метки вопросов). */
    let monthData = null;
    async function loadMonthData(){
      const j = await apiGet(`/api/office-attendance/month?year=${viewYear}&month=${viewMonth+1}`);
      if(!j || !j.ok){ monthData = null; return; }
      // Ключи только Number: IndexedDB иногда отдаёт id строкой («259»),
      // а /month — числом. Без нормализации byStaff.get(s.id) = undefined,
      // табель (об/км) не рисуется, сб/вс падают в «вх» (Трухин, 23.11.2026).
      const byStaff = new Map();
      const byUser = new Map();
      const flagMap = new Map();
      (j.people||[]).forEach(p=>{
        const sid = Number(p.staff_id);
        if(Number.isFinite(sid) && sid > 0) byStaff.set(sid, p);
        const uid = Number(p.user_id);
        if(Number.isFinite(uid) && uid > 0) byUser.set(uid, p);
        if(p.flags && p.flags.open && Number.isFinite(sid) && sid > 0){
          flagMap.set(sid, p.flags.open);
        }
      });
      monthData = { raw: j, byStaff, byUser, flagMap, extras: j.extras || [] };
    }

    function personMonthOf(s){
      if(!monthData || !s) return null;
      const sid = Number(s.id);
      if(Number.isFinite(sid) && sid > 0){
        const byId = monthData.byStaff.get(sid);
        if(byId) return byId;
      }
      const uid = Number(s.user_id);
      if(Number.isFinite(uid) && uid > 0 && monthData.byUser){
        return monthData.byUser.get(uid) || null;
      }
      return null;
    }

    /* ── Кольцо прогресса ───────────────────────────────────────────────
       Светофор: >=90% зелёный, 70-90% жёлтый, <70% красный (решение 17.11.2026).
       Градиент идёт ПО ДУГЕ (gradientUnits=userSpaceOnUse от 12 часов),
       а не по прямоугольнику — иначе на стыке грязный переход.
       Переработка — второй, концентрический виток той же толщины:
       зелёный → синий, начинается тоже от 12 часов.                        */
    function hcTone(pct){
      if(pct >= 90) return 'is-ok';
      if(pct >= 70) return 'is-warn';
      return 'is-bad';
    }
    function hcSigned(v){
      const n = Number(v) || 0;
      return (n >= 0 ? '+' : '−') + Math.abs(n).toFixed(1);
    }
    let _ringSeq = 0;

    /* ── Цвета для SVG-дуг ─────────────────────────────────────────────
       SVG не понимает var(), поэтому читаем вычисленные значения токенов
       темы один раз и интерполируем в RGB. Кэш — чтобы не дёргать
       getComputedStyle на каждое кольцо. */
    let _tokenCache = null;
    function hcColors(){
      if (_tokenCache) return _tokenCache;
      const read = (name, fb) => {
        try {
          const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
          return /^#[0-9a-fA-F]{3,8}$/.test(v) ? v : fb;
        } catch (_) { return fb; }
      };
      // Для кольца берём НАСЫЩЕННУЮ палитру, а не текстовые токены темы:
      // --err-t и --warn-t приглушены под текст и на дуге выглядят блёкло.
      // Это только для SVG-дуг, остальной интерфейс не трогаем.
      _tokenCache = {
        err: '#FF4D4F',      // сочный красный
        warn: '#FFC53D',     // сочный жёлтый (янтарь)
        ok: '#52C41A',       // сочный зелёный
        info: '#3B9EFF',     // сочный синий
        track: read('--bg3', '#1b232f')
      };
      return _tokenCache;
    }
    function hcHex2rgb(h){
      let s = String(h || '').trim();
      if (s.charAt(0) === '#') s = s.slice(1);
      if (s.length === 3) s = s.split('').map((c) => c + c).join('');
      if (s.length !== 6) return null;
      const n = parseInt(s, 16);
      if (!Number.isFinite(n)) return null;
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    function hcMix(a, b, t){
      const A = hcHex2rgb(a), B = hcHex2rgb(b);
      if (!A || !B) return a;
      const k = Math.max(0, Math.min(1, Number(t) || 0));
      const c = A.map((v, i) => Math.round(v + (B[i] - v) * k));
      return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
    }
    /**
     * Цвет кольца — ОДИН на весь виток, зависит от ЗНАЧЕНИЯ, а не от позиции
     * на дуге (ТЗ 17.11.2026).
     *
     * Раньше красил посегментно по углу — из-за этого при 100 % зелёным был
     * только хвост, а всё остальное красным и жёлтым. Теперь весь виток
     * одного цвета, а цвет считается по долям:
     *
     *   до 50 %   100 % красный
     *   50 %      80 % жёлтого + 20 % красного
     *   50–80 %   жёлтый растёт до 100 %, красный уходит в 0
     *   80–100 %  зелёный растёт до 100 %, жёлтого всё меньше, красного почти нет
     *   100 %     100 % зелёный (ни жёлтого, ни красного)
     *   >100 %    виток остаётся зелёным, синий — отдельное внешнее кольцо
     */
    /**
     * Цвет кольца — ОДИН на весь виток, по значению (ТЗ 17.11.2026).
     *
     *   до 50 %    чистый красный
     *   50–80 %    жёлтый с убывающим красным подтоном
     *   80–100 %   зелёный набирает: 80 % → 30 % зелёного, 100 % → чистый
     *   >100 %     кольцо зелёное, синий — отдельная внешняя дуга
     *
     * Важно: цвета считаются на СМЕСИ RGB, поэтому на 80 % нужен заметный
     * старт (30 % зелёного), иначе глаз видит просто жёлтый и «зелёный
     * не появляется» (поймано 17.11.2026 на пиксельном замере: 21 пиксель).
     */
    function hcRingColor(pct){
      const C = hcColors();
      const v = Math.max(0, Number(pct) || 0);

      if (v <= 50) return { arc: C.err, tone: 'bad' };

      // 50–80: жёлтый доминирует, красный тает до нуля.
      if (v < 80) {
        const k = (v - 50) / 30;                    // 0 → 1
        const yellow = 0.80 + 0.20 * k;             // 0.80 → 1.00
        return { arc: hcMix3(C.warn, C.err, yellow, 1 - yellow), tone: 'warn' };
      }

      // 80–100: зелёный появляется на 80 % СРАЗУ и заметно (80 % зелёного),
      // дальше набирает до чистого. Порог 80 — это светофор, поэтому переход
      // тут ступенькой: смесь «30 % зелёного + 70 % жёлтого» даёт оливковый
      // #cbb535, и глаз читает его как жёлтый — «зелёный не появился».
      const k = Math.min(1, (v - 80) / 20);          // 0 → 1 (на 100 = 1)
      const green = 0.80 + 0.20 * k;                 // 0.80 → 1.00
      const rest = 1 - green;                        // 0.20 → 0
      const yellow = rest * 0.82;
      const red = rest * 0.18;
      const sum = green + yellow + red;
      const tint = hcMix(C.warn, C.err, yellow > 0 ? red / (yellow + red) : 0);
      return { arc: hcMix3(C.ok, tint, green / sum, (yellow + red) / sum), tone: 'ok' };
    }
    /** Смешать основной цвет с примесью по весам (оба веса приводятся к 1). */
    function hcMix3(base, tint, wBase, wTint){
      const total = wBase + wTint;
      if (!(total > 0)) return base;
      return hcMix(base, tint, wTint / total);
    }
    /** Рампа переработки: зелёный → синий (после 100 %). */
    function hcRampOver(t){
      const C = hcColors();
      const x = Math.max(0, Math.min(1, Number(t) || 0));
      if (x < 0.30) return hcMix(C.ok, C.info, x / 0.30);
      return C.info;                                    // дальше чистый синий
    }
    /**
     * Дуга окружности как SVG-path.
     * Углы в радианах, 0 = 12 часов, положительное направление — по часовой.
     */
    function hcArc(cx, cy, r, a0, a1){
      const x0 = cx + r * Math.sin(a0), y0 = cy - r * Math.cos(a0);
      const x1 = cx + r * Math.sin(a1), y1 = cy - r * Math.cos(a1);
      const large = (a1 - a0) > Math.PI ? 1 : 0;
      return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
    }

    function hcRing(pct, size, stroke){
      const p = Math.max(0, Number(pct) || 0);
      const sw = stroke || 11;
      const swo = Math.max(5, Math.round(sw * 0.62));
      const gap = 3;
      const rOuter = size / 2 - swo / 2 - 2;
      const r = rOuter - swo / 2 - gap - sw / 2;
      const cx = size / 2, cy = size / 2;
      const C = hcColors();
      const innerPct = Math.min(100, p);
      const overPct = Math.max(0, Math.min(100, p - 100));
      const color = hcRingColor(p);
      const tone = color.tone;

      // Основной виток — ОДНА дуга ОДНОГО цвета. Круглые торцы с обеих сторон.
      // Цвет зависит от ЗНАЧЕНИЯ (кольцо целиком), а не от позиции на дуге:
      // при 100 % всё кольцо зелёное, при 64 % — всё жёлтое с красным подтоном.
      //
      // На 100 % рисуем <circle>, а не path: SVG-арка с совпадающими концами
      // (0 и 2π) НЕ видна — из-за этого при 100 % оставалась одна точка.
      const total = (innerPct / 100) * Math.PI * 2;
      let main = '';
      if (innerPct >= 99.5) {
        main = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${color.arc}"
                 stroke-width="${sw}" stroke-linecap="round"/>`;
      } else if (total > 0.002) {
        main = `<path d="${hcArc(cx, cy, r, 0, total)}" fill="none" stroke="${color.arc}"
                 stroke-width="${sw}" stroke-linecap="round"/>`;
      }

      // Виток переработки: зелёный → синий, начинается от 12 часов.
      const totalOver = (overPct / 100) * Math.PI * 2;
      const MO = 48;
      let over = '';
      if (totalOver > 0.002) {
        for (let i = 0; i < MO; i++) {
          const a0 = (i / MO) * totalOver;
          const a1 = Math.min(totalOver, ((i + 1) / MO) * totalOver + 0.006);
          if (a1 - a0 < 0.0002) continue;
          const tOver = (i + 0.5) / MO;
          const isEnd = (i === 0 || i === MO - 1 || a1 >= totalOver - 0.0001);
          over += `<path d="${hcArc(cx, cy, rOuter, a0, a1)}" fill="none" stroke="${hcRampOver(tOver)}" stroke-width="${swo}" stroke-linecap="${isEnd ? 'round' : 'butt'}"/>`;
        }
      }

      // Цифра масштабируется от размера кольца.
      const fs = Math.max(11, Math.round(size * 0.185));
      const fsSmall = Math.max(7, Math.round(size * 0.085));

      return `<svg class="hc-ring" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${C.track}" stroke-width="${sw}"/>
        ${over ? `<circle cx="${cx}" cy="${cy}" r="${rOuter}" fill="none" stroke="${C.track}" stroke-width="${swo}" opacity="0.5"/>` : ''}
        ${main}
        ${over}
        <foreignObject x="0" y="0" width="${size}" height="${size}">
          <div xmlns="http://www.w3.org/1999/xhtml" class="hc-ring__txt ${tone}">
            <span style="font-size:${fs}px">${Math.round(p)}<small style="font-size:${fsSmall}px">%</small></span>
          </div>
        </foreignObject>
      </svg>`;
    }

    /* Одна карточка часов: кольцо + дельта + разбивка + неделя/норма. */
    function hcCard(cfg){
      const pct = cfg.norm > 0 ? (cfg.credit / cfg.norm) * 100 : 0;
      const tone = hcTone(pct);
      const delta = cfg.credit - cfg.norm;
      const h1 = (m)=> (Math.round((Number(m)||0)/6)/10).toFixed(1);

      const rowsHtml = cfg.showNoSignal && cfg.noSignal > 0
        ? `<div class="hc-row is-dim"><i class="hc-dot hc-dot--other"></i><span>Дней без отметок</span><b>${cfg.noSignal}</b></div>`
        : (cfg.inProgress > 0
          ? `<div class="hc-row is-dim"><i class="hc-dot hc-dot--other"></i><span>Сегодня · идёт</span><b>${h1(cfg.inProgress)} ч</b></div>`
          : '');

      return `<div class="hc-card">
        <div class="hc-head">
          <span class="hc-title">${esc(cfg.title)}</span>
          <span class="hc-sub">${esc(cfg.sub)}</span>
          <span class="hc-badge ${tone}">${esc(cfg.badge)}</span>
        </div>
        <div class="hc-body">
          <div class="hc-ringcell">
            ${hcRing(pct, 148, 13)}
            <div class="hc-ringcap">${h1(cfg.credit)} из ${h1(cfg.norm)} ч</div>
          </div>
          <div class="hc-mid">
            <div class="hc-delta ${tone}">${hcSigned(delta / 60)}<small>ч</small></div>
            <div class="hc-deltacap">${delta >= 0 ? 'переработка' : 'недоработка'} к норме</div>
            <div class="hc-rows">
              <div class="hc-row"><i class="hc-dot hc-dot--office"></i><span>Офис · СКУД</span><b>${h1(cfg.office)} ч</b></div>
              <div class="hc-row"><i class="hc-dot hc-dot--crm"></i><span>СРМ вне офиса</span><b>${h1(cfg.remote)} ч</b></div>
              ${rowsHtml}
            </div>
          </div>
          <div class="hc-side">
            <div class="hc-side__l">${esc(cfg.sideLabel)}</div>
            ${cfg.sideRing
              ? `${hcRing(cfg.sideRing, 76, 8)}<div class="hc-side__v">${esc(cfg.sideText)}</div>`
              : `<div class="hc-side__big">${ext_hoursNum(cfg.sideText)}<small>ч</small></div><div class="hc-side__v">${esc(cfg.sideSub || '')}</div>`}
          </div>
        </div>
        ${cfg.listHtml || ''}
        <div class="hc-foot">${esc(cfg.foot)}</div>
      </div>`;
    }
    function ext_hoursNum(mins){
      return (Math.round((Number(mins)||0)/6)/10).toFixed(1);
    }

    /**
     * Рейтинг: ЛУЧШИЙ СВЕРХУ (решение 17.11.2026). Директор себя не видит —
     * его строка отфильтрована по user.id. Список свёрнут за «Показать всех»,
     * но топ-3 и худший видны сразу: и лидеры, и отстающие.
     */
    function hcRatingHtml(people, myUserId, totals){
      return `<details class="hc-list">
        <summary><span class="hc-arr">▸</span> Показать всех ${people.length}</summary>
        <div class="hc-table">
          <div class="hc-thead">
            <span class="hc-trank">#</span>
            <span class="hc-th-name">Сотрудник</span>
            <span class="hc-th-norm">Норма</span>
            <span>Зачёт</span>
            <span class="hc-th-delta">Δ</span>
            <span>%</span>
          </div>
          ${people.map((p, i) => {
            const pct = p.norm > 0 ? Math.round((p.credit / p.norm) * 100) : 0;
            const tone = hcTone(pct);
            const rankCls = i < 3 ? ` is-top${i + 1}` : '';
            const medal = i === 0 ? '1' : (i === 1 ? '2' : (i === 2 ? '3' : String(i + 1)));
            return `<div class="hc-trow${rankCls}">
              <span class="hc-trank">${medal}</span>
              <span class="hc-tname" title="${esc(p.name)}">${esc(p.name)}</span>
              <span class="hc-tnorm">${ext_hoursNum(p.norm)}</span>
              <span class="hc-tcredit">${ext_hoursNum(p.credit)}</span>
              <span class="hc-tdelta ${tone}">${hcSigned((p.credit - p.norm) / 60)}</span>
              <span class="hc-tpct ${tone}">${pct}%</span>
            </div>`;
          }).join('')}
        </div>
      </details>`;
    }

    /* Дашборд: «Мои часы» + у директора «Вся компания» с рейтингом. */
    function buildDashHtml(md){
      if(!md || !md.raw) {
        return `<div class="sched-dash__empty">Нет данных учёта часов за этот месяц. Загрузите отчёт СКУД или откройте октябрь (там уже есть проходы).</div>`;
      }
      const scope = md.raw.scope || 'company';
      const me = md.raw.me || null;
      const c = md.raw.company || {};
      const w = md.raw.week || {};
      const since = md.raw.settings && md.raw.settings.crm_activity_since;
      const skudTo = md.raw.skud && md.raw.skud.period_to;
      const myUserId = Number(user && user.id) || 0;

      const footBase = skudTo
        ? `СКУД по ${fmtDM(skudTo)} · остальные дни — активность в СРМ`
        : 'Отчёта СКУД за месяц нет — часы считаются по активности в СРМ';

      let out = '';

      // ── Мои часы ──
      if(me && me.month){
        const mm = me.month, mw = me.week || {};
        const pct = mm.norm_hours > 0 ? (mm.credited_hours / mm.norm_hours) * 100 : 0;
        const tone = hcTone(pct);
        const meName = me.name || (user && user.name) || 'я';
        out += hcCard({
          title: 'Мои часы',
          sub: `${meName} · ${MONTHS_RU[viewMonth].toLowerCase()}`,
          badge: tone === 'is-ok' ? 'Норма держится' : (tone === 'is-warn' ? 'Просадка' : 'Отставание'),
          credit: mm.credited_minutes || 0,
          norm: mm.norm_minutes || 0,
          office: mm.office_minutes || 0,
          remote: mm.remote_minutes || 0,
          inProgress: mm.in_progress_minutes || 0,
          noSignal: mm.no_signal_days || 0,
          showNoSignal: true,
          sideLabel: 'Эта неделя',
          sideRing: mw.norm_hours > 0 ? (mw.credited_hours / mw.norm_hours) * 100 : 0,
          sideText: `${ext_hoursNum(mw.credited_minutes || 0)} / ${ext_hoursNum(mw.norm_minutes || 0)} ч`,
          foot: footBase
        });
      }

      // ── Вся компания (только полный доступ) ──
      if(scope === 'company'){
        // Собираем строки рейтинга: себя директор не видит.
        const people = (md.raw.people || [])
          .filter((p) => Number(p.user_id) !== myUserId)
          .map((p) => {
            const mo = p.month || {};
            return {
              name: p.name || ('#' + p.staff_id),
              norm: mo.norm_minutes || 0,
              credit: mo.credited_minutes || 0,
              office: mo.office_minutes || 0,
              remote: mo.remote_minutes || 0
            };
          })
          .filter((p) => p.norm > 0)
          .sort((a, b) => {
            const pa = a.norm > 0 ? a.credit / a.norm : 0;
            const pb = b.norm > 0 ? b.credit / b.norm : 0;
            return pb - pa;                      // лучший сверху
          });

        const totNorm = people.reduce((s, p) => s + p.norm, 0);
        const totCredit = people.reduce((s, p) => s + p.credit, 0);
        const totOffice = people.reduce((s, p) => s + p.office, 0);
        const totRemote = people.reduce((s, p) => s + p.remote, 0);
        const cpct = totNorm > 0 ? (totCredit / totNorm) * 100 : 0;
        const ctone = hcTone(cpct);
        const done = people.filter((p) => p.norm > 0 && (p.credit / p.norm) * 100 >= 90).length;
        const behind = people.length - done;

        out += hcCard({
          title: 'Вся компания',
          sub: `${people.length} сотрудников · ${MONTHS_RU[viewMonth].toLowerCase()}`,
          badge: `${done} держат · ${behind} отстают`,
          credit: totCredit,
          norm: totNorm,
          office: totOffice,
          remote: totRemote,
          inProgress: 0,
          noSignal: 0,
          showNoSignal: false,
          sideLabel: 'Норма',
          sideRing: null,
          sideText: String(totNorm),
          sideSub: 'прошедшие дни',
          listHtml: people.length ? hcRatingHtml(people, myUserId, { norm: totNorm, credit: totCredit }) : '',
          foot: 'Себя в списке не видно · лучший сверху · норма — прошедшие рабочие дни'
        });
      }

      return out;
    }

    function visibleDayDates(){
      if(viewMode === 'week'){
        return Array.from({ length: 7 }, (_, i) => addDaysDate(weekStart, i));
      }
      const numDays = daysInMonth(viewYear, viewMonth);
      return Array.from({ length: numDays }, (_, i) => new Date(viewYear, viewMonth, i + 1));
    }

    function holidaysRibbonHtml(){
      const chips = [];
      const numDays = daysInMonth(viewYear, viewMonth);
      for(let d = 1; d <= numDays; d++){
        const iso = ymd(new Date(viewYear, viewMonth, d));
        const info = dayInfo(iso);
        if(info && info.kind === 'holiday'){
          chips.push(`<span class="sched-holidays__chip" title="${esc(info.title || 'Праздник РФ')}">
            <b>${d} ${MONTHS_RU[viewMonth].slice(0, 3).toLowerCase()}</b>
            ${esc(info.title || 'Праздник РФ')}
          </span>`);
        }
      }
      return chips.join('');
    }

    function periodLabel(){
      if(viewMode === 'week'){
        const a = weekStart;
        const b = addDaysDate(weekStart, 6);
        return `${fmtDM(ymd(a))}–${fmtDM(ymd(b))}`;
      }
      return `${MONTHS_RU[viewMonth]} ${viewYear}`;
    }

    /**
     * Цитаты в викингском стиле. Две группы: «держишь строй» и «поднажми».
     * Выбор детерминированный по дате — при обновлении страницы не прыгает,
     * но каждый день новая (и у разных людей в один день разная).
     *
     * ВАЖНО: объявлены в самом начале модуля, а не рядом с buildBannersHtml.
     * renderGrid вызывает buildBannersHtml на строке ~533, а баннерные функции
     * живут ниже — const в TDZ не виден раньше своей строки, и рендер падал
     * с «Cannot access 'PUSH_QUOTES' before initialization» (17.11.2026).
     */
    const PRAISE_QUOTES = [
      'Держи строй, воин. Щит крепок, пока рука твёрда.',
      'Норна прядет нить ровно — день твой прожит не впустую.',
      'Вальхалла ждёт не уставших, а верных слову. Ты держишь слово.',
      'Один видит всё, но и он уважает того, кто не сходит с места.',
      'Меч тупят о щит, человека — о праздность. Ты не празднуешь.',
      'Тор не спрашивает, тяжело ли. Он спрашивает, донёс ли. Донёс.',
      'Драккар идёт против ветра, когда гребцы в такт. Такт твой.',
      'Хирд силён не вождём, а тем, кто в строю стоит ровно.',
      'Скальды поют о тех, кто сделал, а не о тех, кто собирался.',
      'Берсерк не тот, кто зол, а тот, кто довёл дело до конца.',
      'Твой топор не затупился за неделю — и это уже победа.',
      'Фрейя не считает павших, она считает вставших. Ты встаёшь.',
      'Кремень высекает искру ударом, а не ожиданием.',
      'Вороны Одина смотрят на всех — но запоминают тех, кто шёл.',
    ];
    const PUSH_QUOTES = [
      'Воин, поднажми. Вёсла в воду — драккар ждёт.',
      'Строй проседает. Закрой брешь, пока не пробили щиты.',
      'Норна прядет нить тонко — добавь в неё свою пряжу.',
      'Не тот погиб, кто устал, а тот, кто сел на вёсла.',
      'Щит не держит, если за ним нет плеча. Плечо — твоё.',
      'Вальхалла не для тех, кто «почти дошёл».',
      'Ледник тоже начинается с одной трещины. Не дай ей пойти.',
      'Ты отстал на полдня, а не на полжизни. Догоняй.',
      'Скальд споёт о недоработке только если ты сам о ней скажешь.',
      'Хирд идёт по самому слабому щиту. Укрепи свой.',
      'Молот бьёт, пока рука поднимает. Подними.',
      'Тот, кто сходит с тропы, знает дорогу назад. Знаешь и ты.',
    ];

    async function renderGrid(){
      // Для week-режима подгружаем год/месяц якоря недели (часы — месяц якоря).
      if(viewMode === 'week'){
        viewYear = weekStart.getFullYear();
        viewMonth = weekStart.getMonth();
      }
      await loadYearData(viewYear);
      await loadMonthData();
      const dayDates = visibleDayDates();
      const startDate = dayDates[0];
      const endDate = dayDates[dayDates.length - 1];
      // planMap на весь месяц якоря + соседние дни недели, если неделя пересекает границу.
      const planFrom = new Date(Math.min(
        new Date(viewYear, viewMonth, 1).getTime(),
        startDate.getTime()
      ));
      const planTo = new Date(Math.max(
        new Date(viewYear, viewMonth, daysInMonth(viewYear, viewMonth)).getTime(),
        endDate.getTime()
      ));
      const planMap = await loadPlanForMonth(staffIds, planFrom, planTo);
      const todayIso = ymd(now);
      const DOW = ['вс','пн','вт','ср','чт','пт','сб'];

      // Шапка дней: число + короткая метка праздника (полный title в tooltip)
      const days = dayDates.map((dt) => {
        const iso = ymd(dt);
        const info = dayInfo(iso);
        const nonWorking = isNonWorking(dt, iso);
        const isToday = iso === todayIso;
        const isHoliday = !!(info && info.kind === 'holiday');
        const cls = ['sched-day'];
        if(isHoliday) cls.push('holiday');
        else if(info && info.kind === 'shift') cls.push('shift');
        else if(nonWorking) cls.push('weekend');
        if(isToday) cls.push('today');
        let ttl = `${dt.getDate()} ${MONTHS_RU[dt.getMonth()]} · ${DOW[dt.getDay()]}`;
        if(isHoliday) ttl += ` · Праздник РФ: ${info.title || 'нерабочий день'}`;
        else if(info && info.kind === 'shift') ttl += ` · Перенос выходного: ${info.title || 'нерабочий день'}`;
        else if(nonWorking) ttl += ' · выходной';
        if(isToday) ttl += ' · сегодня';
        const holLabel = isHoliday
          ? `<span class="sched-day__hol">${esc(shortHol(info.title))}</span>`
          : (viewMode === 'week' ? `<span class="sched-day__hol">${DOW[dt.getDay()]}</span>` : '');
        return `<div class="${cls.join(' ')}" title="${esc(ttl)}"><span class="sched-day__n">${dt.getDate()}</span>${holLabel}</div>`;
      });

      // Строки сотрудников
      const bodyRows = staffSorted.map(s=>{
        const editable = (s.user_id===user.id) || user.role==="OFFICE_MANAGER" || (!officeStrictOwn && (user.role==="ADMIN" || isDirRole(user.role)));
        const cells=[];
        const personMonth = personMonthOf(s);
        dayDates.forEach((dt) => {
          const iso = ymd(dt);
          const nonWorking = isNonWorking(dt, iso);
          const info = dayInfo(iso);
          const isHoliday = !!(info && info.kind === 'holiday');
          const isToday = iso === todayIso;
          const key = `${s.id}|${iso}`;
          const rec = planMap.get(key) || null;

          // Отпуск (витрина из графика отпусков) — ячейка только для показа
          const vac = vacMap.get(key) || (rec && rec.code === VAC_CODE
            ? {status: rec.kind === 'vacation_pending' ? 'pending' : 'approved', note:true}
            : null);
          if(vac){
            const pend = vac.status === 'pending';
            const ttl = vac.note
              ? `${s.name||''} · отпуск (из графика офиса)`
              : `${s.name||''} · отпуск ${fmtRange(vac.date_from, vac.date_to)} · ${vac.days} дн.${pend?' · ждёт согласования':''}`;
            cells.push(`<button class="sched-cell vac${pend?' vac-pending':''}"
              type="button"
              data-vac="1"
              data-date="${esc(iso)}"
              data-staff="${s.id}"
              title="${esc(ttl)}"
              aria-label="${esc(ttl)}"><span class="sched-vtag">ОТП</span></button>`);
            return;
          }

          // Зачёт и статус из /month — ДО выбора кода ячейки: бэкенд уже
          // подставил табель в пустые дни (day→об, travel→км). Раньше фронт
          // брал цвет только из staff_plan → у Трухина смены/дорога не светились
          // зелёным, хотя /month отдавал status (находка 23.11.2026).
          const dd = personMonth && Array.isArray(personMonth.days)
            ? personMonth.days.find(x => String(x.date||'').slice(0,10) === iso)
            : null;

          // График (staff_plan) главнее табеля; пустой план → status из /month.
          let code = String((rec && rec.code) || "").trim();
          if(!code && dd && dd.status){
            code = String(dd.status).trim();
          }
          // Праздник РФ без личной отметки — НЕ маскируем под «вх»; обычные сб/вс = «вх».
          let holidayEmpty = false;
          if(!code && isHoliday){
            holidayEmpty = true;
          } else if(!code && nonWorking){
            code = "вх";
          }

          const color = code ? (colors[code] || "var(--t2)") : "";
          const base = code ? safeBaseColor(color) : "";
          const bgStyle = code ? `background:${toRGBA(base, 0.5)};` : "";
          const cellCls = ['sched-cell'];
          if(holidayEmpty) cellCls.push('holiday-empty');
          else if(nonWorking && !isHoliday) cellCls.push('weekend');
          if(isToday) cellCls.push('today');
          if(code) cellCls.push('has-status');

          // В ячейке — ЗАЧЁТ (офис + СРМ вне офиса). Подсказка — разбивка.
          const officeMin = dd ? Number(dd.office_minutes || 0) : 0;
          const crmRemote = dd ? Number(dd.crm_remote_minutes != null ? dd.crm_remote_minutes : dd.crm_minutes || 0) : 0;
          const credited = dd ? Number(dd.credited_minutes || 0) : 0;
          const showMin = credited > 0 ? credited : Math.max(officeMin, crmRemote);
          const hoursTxt = showMin > 0 ? hm(showMin) : '';
          const noCredit = !!(hoursTxt && credited <= 0);
          const isHybrid = dd && String(dd.source || '').startsWith('hybrid');
          const isCrmStyle = !isHybrid && dd && (
            dd.source === 'crm' || dd.source === 'crm_no_status'
            || ['уд','об','км','пг','уч','ск'].includes(String(dd.status||code||''))
          );
          const warnMark = dd && dd.warn === 'no_punches' ? '!'
            : (dd && (dd.warn === 'skud_missing' || dd.source === 'skud_missing') ? '?'
              : (dd && (dd.warn === 'no_crm_data' || dd.source === 'no_crm_data') ? '·' : ''));
          if(dd && dd.source==='unconfirmed') cellCls.push('is-dispute');
          if(dd && (dd.source==='no_crm_data' || dd.source==='skud_missing' || dd.source==='no_data' || dd.warn==='skud_missing')) {
            cellCls.push('is-nodata');
          }
          if(hoursTxt) cellCls.push('has-hours');

          const statusLabel = holidayEmpty
            ? (`Праздник РФ` + (info && info.title ? `: ${info.title}` : ''))
            : ((STATUS.find(x=>x.code===code)||{}).label || (code || 'без статуса'));
          const tip = [fmtDM(iso), statusLabel];
          if(info && info.title && !holidayEmpty) tip.push(info.title);
          if(dd && dd.status_source === 'tabel') tip.push('из общего табеля');
          if(officeMin > 0) tip.push(`офис ${hm(officeMin)}`);
          if(crmRemote > 0) tip.push(`СРМ вне офиса ${hm(crmRemote)}`);
          if(hoursTxt) tip.push(noCredit ? 'не в зачёте' : `зачёт ${hm(credited)}`);
          if(warnMark === '?') tip.push('нет прохода СКУД');
          if(warnMark === '!') tip.push('не закрыт выход');
          if(warnMark === '·') tip.push('нет данных СРМ');

          const hoursCls = [
            'sched-hours',
            isHybrid ? 'is-hybrid' : '',
            isCrmStyle ? 'is-crm' : '',
            noCredit ? 'is-nocredit' : ''
          ].filter(Boolean).join(' ');

          const codeMark = holidayEmpty
            ? `<span class="sched-htag">ПР</span>`
            : (code ? `<span class="sched-cell__code">${esc(code)}</span>` : '');

          cells.push(`<button class="${cellCls.join(' ')}"
            style="${bgStyle}"
            data-date="${esc(iso)}"
            data-staff="${s.id}"
            data-code="${esc(code||"")}"
            ${editable ? '' : "data-locked='1'"}
            title="${esc(tip.join(' · '))}"
            type="button">${codeMark}${
              hoursTxt ? `<span class="${hoursCls}">${esc(hoursTxt)}</span>` : ''
            }${
              warnMark ? `<span class="sched-warn${warnMark==='!' ? ' is-bad' : ''}">${warnMark}</span>` : ''
            }</button>`);
        });
        const badge = (s.user_id===user.id) ? ` <span class="badge blue sched-you">вы</span>` : "";
        const flags = monthData ? (monthData.flagMap.get(Number(s.id)) || 0) : 0;
        const flagMark = flags ? `<span class="sched-flagmark" title="Есть неотвеченные вопросы «где ты был»: ${flags}">${flags}</span>` : "";
        return `<div class="sched-row">
          <div class="sched-name" data-person="${s.id}" title="Открыть отчёт: ${esc(s.name||"")}">
            <span class="sched-name__txt">${esc(s.name||"")}</span>${badge}${flagMark}
          </div>
          <div class="sched-cells">${cells.join("")}</div>
        </div>`;
      }).join("");

      // Прочие: ФИО из СКУД без сотрудника CRM (уборка, айти-подрядчики и т.п.)
      const extras = (monthData && monthData.extras) || [];
      let extrasHtml = '';
      if(extras.length){
        const sep = `<div class="sched-row sched-row--sep">
          <div class="sched-name sched-name--sep">Прочие сотрудники</div>
          <div class="sched-cells"><div class="sched-sep-line" title="Есть в отчётах СКУД, нет в CRM">${extras.length} чел. · метка прихода, без часов</div></div>
        </div>`;
        const extraRows = extras.map(ex=>{
          const byDate = new Map((ex.days||[]).map(d=>[d.date, d]));
          const cells = dayDates.map((dt)=>{
            const iso = ymd(dt);
            const nonWorking = isNonWorking(dt, iso);
            const info = dayInfo(iso);
            const isHoliday = !!(info && info.kind === 'holiday');
            const isToday = iso === todayIso;
            const dd = byDate.get(iso);
            const mins = dd ? Number(dd.office_minutes||0) : 0;
            // Часы у «прочих» в сетке НЕ показываем: цифры на глаз нечитаемы и
            // завышались (72 ч из дыры выходных). В ячейке — только метка прихода,
            // детали (вход/выход/интервалы) — в карточке по клику.
            const cellCls = ['sched-cell','sched-cell--extra'];
            if(isHoliday) cellCls.push('holiday-empty');
            else if(nonWorking) cellCls.push('weekend');
            if(isToday) cellCls.push('today');
            if(mins > 0) cellCls.push('has-entry');
            const tip = [fmtDM(iso), ex.raw_name];
            if(mins>0){
              if(dd && dd.first_in) tip.push(`приход ${String(dd.first_in).slice(11,16)}`);
              if(dd && dd.last_out) tip.push(`уход ${String(dd.last_out).slice(11,16)}`);
              else tip.push('уход не отмечен');
              if(dd && dd.auto_closed) tip.push('закрыто системой через 6 ч');
              tip.push('подробности — правый клик');
            }
            const mark = mins > 0
              ? `<span class="sched-dot${dd && (dd.auto_closed || !dd.last_out) ? ' is-open' : ''}"></span>`
              : '';
            return `<button class="${cellCls.join(' ')}" type="button" data-extra="1"
              data-extra-ctx="1"
              data-extra-name="${esc(ex.raw_name)}" data-date="${esc(iso)}"
              title="${esc(tip.join(' · '))}">${mark}</button>`;
          }).join('');
          const monH = Number(ex.month && ex.month.office_hours || 0);
          return `<div class="sched-row sched-row--extra">
            <div class="sched-name sched-name--extra" title="${esc(ex.raw_name)} · нет в CRM · только проходы (часы в карточке)">
              <span class="sched-name__txt">${esc(ex.raw_name)}</span>
              <span class="sched-extra-tag">прочие</span>
            </div>
            <div class="sched-cells">${cells}</div>
          </div>`;
        }).join('');
        extrasHtml = sep + extraRows;
      }

      return {
        days,
        bodyRows: bodyRows + extrasHtml,
        planMap,
        dash: buildDashHtml(monthData),
        banners: buildBannersHtml(monthData),
        holidays: holidaysRibbonHtml(),
        period: periodLabel()
      };
    }

    const initialGrid = await renderGrid();

    const html = `
      <div class="page-head">
        <h1>${esc(title||"График офиса")}</h1>
        <div class="motto">Порядок в строю — ясность в делах.</div>
      </div>

      <div class="card sched-hero">
        <div class="sched-hero__ic">${IC_CAL}</div>
        <div class="sched-hero__tx">
          <div class="sched-period" id="schedPeriod">${esc(initialGrid.period || (MONTHS_RU[viewMonth]+' '+viewYear))}</div>
          <div class="sched-hero__s">Отпуска — из «Графика отпусков» (ОТП). Праздники РФ — в шапке и ленте ниже, не путать с личным «вх».</div>
        </div>
        <div class="sched-hero__nav">
          <div class="sched-mode" role="group" aria-label="Режим">
            <button class="btn ghost ${viewMode==='month'?'is-on':''}" id="btnModeMonth" type="button">Месяц</button>
            <button class="btn ghost ${viewMode==='week'?'is-on':''}" id="btnModeWeek" type="button">Неделя</button>
          </div>
          <button class="btn ghost" id="btnPrevMonth" type="button">← Назад</button>
          <button class="btn ghost" id="btnNextMonth" type="button">Вперёд →</button>
          <button class="btn gold" id="btnVacSchedule" type="button">${IC_CAL}<span>График отпусков</span></button>
        </div>
      </div>

      <div class="sched-holidays" id="schedHolidays">${initialGrid.holidays || ''}</div>

      <div class="card sched-legend-card">
        ${legendHtml(colors)}
      </div>

      <div class="card sched-hero" style="margin-bottom:10px;display:block">
        <div class="sched-dash-root" id="schedDash">${initialGrid.dash || ''}</div>
      </div>

      <div id="schedBanners">${initialGrid.banners || ''}</div>

      <div class="card sched-wrap ${viewMode==='week'?'is-week':''}" id="schedWrap">
        <div class="sched-grid">
          <div class="sched-head">
            <div class="sched-name head">Сотрудник</div>
            <div class="sched-days" id="schedDays">${initialGrid.days.join("")}</div>
          </div>
          <div class="sched-body" id="schedBody">${initialGrid.bodyRows || `<div class="muted" style="padding:12px">Нет сотрудников</div>`}</div>
        </div>
      </div>
    `;

    await layout(html, {title: title || "График офиса", motto:"Порядок в строю — ясность в делах."});

    let planMap = initialGrid.planMap;

    function syncModeButtons(){
      const m = $("#btnModeMonth"), w = $("#btnModeWeek"), wrap = $("#schedWrap");
      if(m) m.classList.toggle('is-on', viewMode === 'month');
      if(w) w.classList.toggle('is-on', viewMode === 'week');
      if(wrap) wrap.classList.toggle('is-week', viewMode === 'week');
    }

    $("#btnPrevMonth").addEventListener("click", async ()=>{
      if(viewMode === 'week'){
        weekStart = addDaysDate(weekStart, -7);
      } else {
        viewMonth--;
        if(viewMonth < 0){ viewMonth = 11; viewYear--; }
        weekStart = startOfWeekMon(new Date(viewYear, viewMonth, 1));
      }
      await updateGrid();
    });

    $("#btnNextMonth").addEventListener("click", async ()=>{
      if(viewMode === 'week'){
        weekStart = addDaysDate(weekStart, 7);
      } else {
        viewMonth++;
        if(viewMonth > 11){ viewMonth = 0; viewYear++; }
        weekStart = startOfWeekMon(new Date(viewYear, viewMonth, 1));
      }
      await updateGrid();
    });

    const btnModeMonth = $("#btnModeMonth");
    const btnModeWeek = $("#btnModeWeek");
    if(btnModeMonth) btnModeMonth.addEventListener("click", async ()=>{
      viewMode = 'month';
      viewYear = weekStart.getFullYear();
      viewMonth = weekStart.getMonth();
      syncModeButtons();
      await updateGrid();
    });
    if(btnModeWeek) btnModeWeek.addEventListener("click", async ()=>{
      viewMode = 'week';
      weekStart = startOfWeekMon(new Date(viewYear, viewMonth, Math.min(now.getDate(), daysInMonth(viewYear, viewMonth))));
      syncModeButtons();
      await updateGrid();
    });

    // График отпусков открывает родительский роут (полноэкранная модалка)
    const btnVac = $("#btnVacSchedule");
    if(btnVac) btnVac.addEventListener("click", ()=>{ location.hash = '#/vacation-schedule'; });

    async function updateGrid(){
      try {
        const grid = await renderGrid();
        const per = $("#schedPeriod");
        if(per) per.textContent = grid.period || `${MONTHS_RU[viewMonth]} ${viewYear}`;
        $("#schedDays").innerHTML = grid.days.join("");
        $("#schedBody").innerHTML = grid.bodyRows;
        const hol = $("#schedHolidays");
        if(hol) hol.innerHTML = grid.holidays || '';
        const dashEl = $("#schedDash");
        if(dashEl) dashEl.innerHTML = grid.dash || '';
        const banEl = $("#schedBanners");
        if(banEl) banEl.innerHTML = grid.banners || '';
        planMap = grid.planMap;
        syncModeButtons();
        bindCellClicks();
        bindPersonClicks();
        bindDashClicks();
      } catch(e) { console.error('[office_schedule] updateGrid error:', e); }
    }

    /* Клик по карточке дашборда «Снято оф» → список флагов за месяц. */
    function bindDashClicks(){
      $$("[data-dash-act]").forEach(el=>{
        el.addEventListener("click", async ()=>{
          if(el.dataset.dashAct === 'flags') await openFlagsModal();
        });
      });
    }

    function bindCellClicks(){
      $$(".sched-cell").forEach(btn=>{
        btn.addEventListener("click", async (ev)=>{
          if(btn.dataset.vac==="1"){
            toast("Отпуск","День в отпуске — ставится только в «Графике отпусков»","warn");
            return;
          }
          if(btn.dataset.extra==="1"){
            // Левый клик по «прочему» — тоже карточка дня (раньше был только тост).
            await openExtraDayModal(btn.dataset.extraName||"Прочий", btn.dataset.date);
            return;
          }
          const staffId = Number(btn.dataset.staff||0);
          const dateIso = btn.dataset.date;
          const staffObj = staffSorted.find(s=>s.id===staffId);
          const currentCode = btn.dataset.code||"";

          // Смена статуса — только там, где это разрешено. Карточка дня
          // (часы, проходы, сессии СРМ) доступна всем: сотрудник должен видеть
          // свой день целиком.
          // Shift+клик или клик по чужой строке → карточка дня без смены статуса.
          // window.event НЕ используем: в современных браузерах он undefined,
          // и Shift-клик молча не срабатывал (поймано Playwright-прогоном).
          const shift = !!(ev && ev.shiftKey);
          if(btn.dataset.locked==="1" || shift){
            await openDayModal(staffId, dateIso, staffObj?.name||"");
            return;
          }

          const picked = await openPicker({staffId, staffName: staffObj?.name||"", dateIso, currentCode, colors});
          if(picked===null) return;
          // Пикер возвращает либо строку-код (старый путь), либо {code, from, to}.
          const code = (picked && typeof picked === 'object') ? picked.code : picked;
          const from = (picked && typeof picked === 'object') ? picked.from : dateIso;
          const to   = (picked && typeof picked === 'object') ? picked.to : dateIso;

          // Диапазон: отпуск на 14 дней — одно сохранение, а не 14 кликов.
          // Собираем дни периода и пишем по очереди; ошибку СКУД (409) на
          // отдельном дне не роняем — показываем, сколько прошло.
          const days = [];
          for (let t = Date.parse(from + 'T00:00:00Z');
               t <= Date.parse(to + 'T00:00:00Z');
               t += 86400000) {
            days.push(new Date(t).toISOString().slice(0, 10));
          }

          let saved = 0, failed = 0;
          /* D-566 (13.12.2026, линт `no-useless-catch`): здесь стояла внешняя
             обёртка `try{...}catch(e){ throw e; }` — она ничего не делала, кроме
             повторного проброса той же ошибки. Внутренний try нужен и остался:
             он отличает «СКУД не подтвердил день» (409, считаем и идём дальше)
             от настоящей ошибки (пробрасываем). */
          for (const d of days) {
            try {
              await upsertPlan(staffId, d, code || "");
              saved++;
            } catch (e) {
              if (e && e.code === 'office_not_confirmed') { failed++; continue; }
              throw e;
            }
          }

          if (failed && !saved) {
            toast("Не подтверждено",
              "СКУД не зафиксировал вход — «в офисе» поставить нельзя. Выберите другой статус.",
              "err");
            return;
          }

          if (days.length === 1) {
            const nonWorking = btn.classList.contains("weekend");
            const finalCode = code || (nonWorking ? "вх" : "");
            if(finalCode){
              const def = (STATUS.find(s=>s.code===finalCode)||{}).color || "var(--t2)";
              const raw = (colors && colors[finalCode]) ? colors[finalCode] : def;
              const base = safeBaseColor(raw);
              btn.style.background = toRGBA(base, 0.5);
              btn.dataset.code = finalCode;
              btn.classList.add('has-status');
            } else {
              btn.style.background = "";
              btn.dataset.code = "";
              btn.classList.remove('has-status');
            }
            toast("Сохранено", `${dateIso}: ${(STATUS.find(s=>s.code===finalCode)||{}).label || "—"}`, "ok");
          } else {
            const label = (STATUS.find(s=>s.code===code)||{}).label || "—";
            toast("Сохранено", `${days.length} дн. · ${esc(label)}${failed ? ' · пропущено ' + failed : ''}`, "ok");
          }
          // Пересчитываем сетку: диапазон затронул много ячеек сразу.
          await updateGrid();
        });
        btn.addEventListener('contextmenu', async (e)=>{
          e.preventDefault();
          // «Прочие» без staff_id — раньше уходили в /day?staff_id=0 → 404 «Не удалось загрузить день».
          if(btn.dataset.extra==="1"){
            const tip = btn.getAttribute('title') || btn.dataset.extraName || 'Прочие';
            toast("Прочие · СКУД", tip + " · привяжите ФИО в CRM, чтобы открыть день", "warn");
            return;
          }
          if(btn.dataset.extraCtx==="1"){
            await openExtraDayModal(btn.dataset.extraName||"Прочий", btn.dataset.date);
            return;
          }
          const staffId = Number(btn.dataset.staff||0);
          if(!staffId){
            toast("Нет сотрудника", "Строка без staff_id — день не открыть", "warn");
            return;
          }
          const staffObj = staffSorted.find(s=>s.id===staffId);
          await openDayModal(staffId, btn.dataset.date, staffObj?.name||"");
        });
      });
    }

    /* Клик по имени сотрудника → отчёт по человеку за месяц. */
    function bindPersonClicks(){
      $$("[data-person]").forEach(el=>{
        el.addEventListener("click", async ()=>{
          const staffId = Number(el.dataset.person||0);
          if(!staffId) return;
          const staffObj = staffSorted.find(s=>s.id===staffId);
          await openPersonModal(staffId, staffObj?.name||"");
        });
      });
    }

    /**
     * Отчёт по сотруднику за просматриваемый месяц: по дням часы офиса,
     * часы СРМ, норма и зачёт; итоги месяца. Источник — GET /me?staff_id.
     */
    async function openPersonModal(staffId, staffName){
      const fromIso = ymd(new Date(viewYear, viewMonth, 1));
      const toIso = ymd(new Date(viewYear, viewMonth, daysInMonth(viewYear, viewMonth)));
      showModal({title:`Отчёт · ${staffName}`, html:`<div class="muted">Загружаем…</div>`, wide:true, onMount: async (ctx)=>{
        const host = (ctx && ctx.body) || null;
        if(!host) return;
        const j = await apiGet(`/api/office-attendance/me?from=${fromIso}&to=${toIso}&staff_id=${staffId}`);
        if(!j || !j.ok){ host.innerHTML = '<div class="oh-empty">Не удалось загрузить отчёт</div>'; return; }

        const mon = j.month || j.summary || {};
        const dH = Math.floor(Math.abs(mon.delta_minutes||0)/60);
        const dM = Math.abs(mon.delta_minutes||0)%60;
        const deltaOk = (mon.delta_minutes||0) >= 0;
        const deltaTxt = deltaOk
          ? 'Норма выполнена'
          : `Недоработка ${dH} ч${dM? ' ' + dM + ' мин':''}`;

        const rows = (j.days||[]).map(d=>{
          const label = STATUS.find(s=>s.code===d.status)?.label || (d.status || '—');
          const tone = d.source === 'unconfirmed' ? 'warn'
            : (d.source === 'no_data' || d.source === 'skud_missing' ? 'mute' : '');
          return `<div class="oh-row ${tone}">
            <span class="oh-row__date">${fmtDM(d.date)}</span>
            <span class="oh-row__st">${esc(label)}</span>
            <span class="oh-row__n" title="СКУД">${esc(d.office_text)}</span>
            <span class="oh-row__n" title="СРМ">${esc(d.crm_text)}</span>
            <span class="oh-row__n oh-row__n--em" title="Зачёт">${esc(d.credited_text)}</span>
          </div>`;
        }).join('') || '<div class="oh-empty">Нет дней</div>';

        host.innerHTML = `
          <div class="oh-modal">
            <div class="oh-kpis">
              <div class="oh-kpi"><div class="oh-kpi__l">В офисе</div><div class="oh-kpi__v">${Number(mon.office_hours||0).toFixed(1)}<small>ч</small></div></div>
              <div class="oh-kpi"><div class="oh-kpi__l">В СРМ</div><div class="oh-kpi__v">${Number(mon.crm_hours||0).toFixed(1)}<small>ч</small></div></div>
              <div class="oh-kpi ${deltaOk?'is-ok':'is-bad'}">
                <div class="oh-kpi__l">Зачёт / норма</div>
                <div class="oh-kpi__v">${Number(mon.credited_hours||0).toFixed(1)}<small>из ${Number(mon.norm_hours||0).toFixed(0)}</small></div>
              </div>
            </div>
            <div class="oh-banner ${deltaOk?'is-ok':'is-bad'}">${esc(deltaTxt)}</div>
            <div class="oh-table">
              <div class="oh-row oh-row--head">
                <span>Дата</span><span>Статус</span><span>Офис</span><span>СРМ</span><span>Зачёт</span>
              </div>
              <div class="oh-table__body">${rows}</div>
            </div>
          </div>`;
      }});
    }

    /**
     * День «прочего» (ФИО из СКУД без сотрудника CRM).
     * Сетка не показывает часы — только факт прихода; детали здесь.
     */
    async function openExtraDayModal(rawName, dateIso){
      showModal({
        title:`День ${fmtDM(dateIso)} · прочий`,
        html:`<div class="muted">Загружаем…</div>`,
        wide:true,
        onMount: async (ctx)=>{
          const host = (ctx && ctx.body) || null;
          if(!host) return;
          const j = await apiGet(`/api/office-attendance/extra-day?raw_name=${encodeURIComponent(rawName)}&date=${dateIso}`);
          if(!j || !j.ok){
            host.innerHTML = '<div class="oh-empty">Не удалось загрузить день</div>';
            return;
          }
          const punch = (p)=>{
            const dir = p.direction === 'вход' ? 'in' : 'out';
            return '<div class="oh-punch">'
              + '<span class="oh-punch__time">' + esc(p.time) + '</span>'
              + '<span class="oh-punch__dir is-' + dir + '">' + esc(p.direction) + '</span>'
              + '<span class="oh-punch__dev">' + esc(p.device || '') + '</span>'
              + '</div>';
          };
          const punches = (j.punches || []).map(punch).join('')
            || '<div class="oh-empty">Сырых событий СКУД нет</div>';
          const segs = (j.segments || []).map((sg)=>{
            const f = new Date(sg.from), t = new Date(sg.to);
            const fmt = (d)=>String(d.getUTCHours()).padStart(2,'0') + ':' + String(d.getUTCMinutes()).padStart(2,'0');
            return '<div class="oh-line"><span class="oh-line__t">' + fmt(f) + '–' + fmt(t)
              + '</span><span class="oh-line__m">' + hm(sg.minutes) + '</span></div>';
          }).join('') || '<div class="oh-empty">Интервалов присутствия нет</div>';
          const hint = j.auto_closed
            ? '<div class="oh-banner is-warn">Выход не отмечен — система закрыла смену через '
              + Number(j.auto_close_hours || 6) + ' ч после последнего входа. Это не фактический уход.</div>'
            : '';
          const exitTxt = j.last_out
            ? esc(j.last_out) + (j.auto_closed ? ' <small>(системой)</small>' : '')
            : '—';
          host.innerHTML = ''
            + '<div class="oh-modal">'
            +   '<div class="oh-head">'
            +     '<div class="oh-head__name">' + esc(j.raw_name) + '</div>'
            +     '<div class="oh-head__meta"><span class="oh-pill">нет в CRM · только проходы</span></div>'
            +   '</div>'
            +   hint
            +   '<div class="oh-kpis">'
            +     '<div class="oh-kpi"><div class="oh-kpi__l">Приход</div><div class="oh-kpi__v">' + (j.first_in ? esc(j.first_in) : '—') + '</div></div>'
            +     '<div class="oh-kpi"><div class="oh-kpi__l">Выход</div><div class="oh-kpi__v">' + exitTxt + '</div></div>'
            +     '<div class="oh-kpi is-em"><div class="oh-kpi__l">В офисе</div><div class="oh-kpi__v">' + esc(hm(j.office_minutes || 0)) + '</div></div>'
            +   '</div>'
            +   '<div class="oh-grid">'
            +     '<section class="oh-card"><div class="oh-card__t">Интервалы</div><div class="oh-card__b">' + segs + '</div></section>'
            +   '</div>'
            +   '<section class="oh-card oh-card--wide">'
            +     '<div class="oh-card__t">Проходы СКУД</div>'
            +     '<div class="oh-card__b oh-punches">' + punches + '</div>'
            +   '</section>'
            + '</div>';
        }
      });
    }

    async function openDayModal(staffId, dateIso, staffName){
      showModal({title:`День ${fmtDM(dateIso)}`, html:`<div class="muted">Загружаем…</div>`, wide:true, onMount: async (ctx)=>{
        const host = (ctx && ctx.body) || null;
        if(!host) return;
        const j = await apiGet(`/api/office-attendance/day?staff_id=${staffId}&date=${dateIso}`);
        if(!j || !j.ok){
          host.innerHTML = `<div class="oh-empty">Не удалось загрузить день</div>`;
          return;
        }
        const segs = (j.segments||[]).map(sg=>{
          const f = new Date(sg.from), t = new Date(sg.to);
          const fmt = (d)=>`${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`;
          return `<div class="oh-line"><span class="oh-line__t">${fmt(f)}–${fmt(t)}</span><span class="oh-line__m">${hm(sg.minutes)}</span></div>`;
        }).join('') || '<div class="oh-empty">Проходов СКУД нет — отчёт за день ещё не загружен или человек не отмечался</div>';

        const punches = (j.punches||[]).map(p=>{
          const dir = p.direction==='вход' ? 'in' : 'out';
          return `<div class="oh-punch">
            <span class="oh-punch__time">${esc(p.time)}</span>
            <span class="oh-punch__dir is-${dir}">${esc(p.direction)}</span>
            <span class="oh-punch__dev">${esc(p.device||'')}</span>
          </div>`;
        }).join('') || '<div class="oh-empty">Сырых событий СКУД нет</div>';

        const sessions = (j.crm && j.crm.sessions || []).map(s=>
          `<div class="oh-line"><span class="oh-line__t">${esc(s.from)}–${esc(s.to)}</span><span class="oh-line__m">${hm(s.minutes)}</span></div>`
        ).join('') || '<div class="oh-empty">Активности в СРМ нет</div>';

        const flag = (j.flags||[])[0];
        // Старые флаги skud_no_punch после привязки ФИО закрыты, часы уже есть —
        // красный баннер «не зафиксировал» только путает (Андросов 27–30.10).
        const officeMin = Number(j.office_minutes || 0);
        const flagOpen = flag && !flag.resolved_at;
        const flagHtml = flagOpen
          ? `<div class="oh-alert">
               <div class="oh-alert__t">Отметка «в офисе» снята</div>
               <div class="oh-alert__b">СКУД не зафиксировал присутствие. Сотрудник ещё не ответил.</div>
             </div>`
          : (flag && flag.resolved_at && officeMin <= 0
            ? `<div class="oh-alert">
                 <div class="oh-alert__t">Ранее спор по СКУД</div>
                 <div class="oh-alert__b">Ответ: ${esc(flag.resolved_status||'—')}. Часов по СКУД за день нет.</div>
               </div>`
            : '');

        const statusLabel = (STATUS.find(x=>x.code===j.status)||{}).label || (j.status || 'без статуса');
        const creditLabel = {
          skud: 'по СКУД', crm: 'по СРМ', hybrid: 'офис + СРМ вне офиса',
          crm_skud_pending: 'СРМ (ждём отчёт СКУД)',
          excluded: 'не в норме', dayoff: 'нерабочий', unconfirmed: 'ждёт ответа',
          no_crm_data: 'нет данных СРМ', skud_no_status: 'СКУД без статуса',
          hybrid_no_status: 'офис + СРМ', none: '—', unknown_status: 'неизвестный статус',
          no_status: 'нет статуса', no_data: 'нет данных', skud_missing: 'нет отчёта СКУД'
        }[j.credit && j.credit.source] || (j.credit && j.credit.source) || '—';
        const credited = hm((j.credit && j.credit.credited_minutes) || 0);
        const skudHint = j.skud_missing
          ? 'Отчёта СКУД за этот день ещё нет — в зачёт идёт СРМ, пока не приедет выгрузка'
          : '';

        host.innerHTML = `
          <div class="oh-modal">
            ${flagHtml}
            <div class="oh-head">
              <div class="oh-head__name">${esc(j.staff.name)}</div>
              <div class="oh-head__meta"><span class="oh-pill">${esc(statusLabel)}</span></div>
            </div>
            <div class="oh-kpis">
              <div class="oh-kpi"><div class="oh-kpi__l">Норма</div><div class="oh-kpi__v">${esc(j.norm_text)}</div></div>
              <div class="oh-kpi"><div class="oh-kpi__l">Офис · СКУД</div><div class="oh-kpi__v">${esc(j.office_text)}${j.open_ended?'<small>открыт</small>':''}</div></div>
              <div class="oh-kpi"><div class="oh-kpi__l">СРМ</div><div class="oh-kpi__v">${esc(j.crm.text)}</div></div>
              <div class="oh-kpi is-em"><div class="oh-kpi__l">Зачёт</div><div class="oh-kpi__v">${esc(credited)}<small>${esc(creditLabel)}</small></div></div>
            </div>
            ${skudHint?`<div class="oh-banner is-warn">${esc(skudHint)}</div>`:''}
            <div class="oh-grid">
              <section class="oh-card">
                <div class="oh-card__t">Интервалы в офисе</div>
                <div class="oh-card__b">${segs}</div>
              </section>
              <section class="oh-card">
                <div class="oh-card__t">Сессии в СРМ</div>
                <div class="oh-card__b">${sessions}</div>
              </section>
            </div>
            <section class="oh-card oh-card--wide">
              <div class="oh-card__t">Проходы СКУД <span class="oh-card__hint">основной офис / тендерный / бухгалтерия · лишние «вход/выход» с двух считывателей в часы не входят</span></div>
              <div class="oh-card__b oh-punches">${punches}</div>
            </section>
          </div>`;
      }});
    }

    /* ── Баннеры: состояние СКУД + воинский настрой по норме ── */
    /** Стабильный выбор цитаты: дата + соль → индекс. Не Math.random, чтобы не прыгало. */
    function pickQuote(list, salt){
      const s = ymd(new Date()) + '|' + String(salt || viewMonth);
      let h = 0;
      for(let i = 0; i < s.length; i++){ h = (h * 31 + s.charCodeAt(i)) >>> 0; }
      return list[h % list.length];
    }

    /**
     * Баннер «по какое число есть СКУД» + мотивация по норме.
     * Данные СКУД берём из monthData.live_imports (последний живой импорт) —
     * иначе директор видит «33.5 ч в офисе» и решает, что человек не был.
     */
    function buildBannersHtml(md){
      const blocks = [];
      const imp = md && md.raw && md.raw.skud ? md.raw.skud : null;
      const impTo = imp && imp.period_to ? String(imp.period_to).slice(0,10) : '';
      const impAt = imp && imp.imported_at ? String(imp.imported_at).slice(0,10) : '';
      if(impTo){
        const stale = impTo < ymd(new Date());
        blocks.push(`<div class="card skud-status ${stale?'is-stale':''}">
          <span class="skud-status__ic">${IC_CAL}</span>
          <span class="skud-status__tx"><b>СКУД по ${fmtDM(impTo)}</b>${impAt?` · отчёт загружен ${fmtDM(impAt)}`:''}${stale?' · дальше в зачёт идёт СРМ, пока не придёт выгрузка':''}</span>
        </div>`);
      } else {
        blocks.push(`<div class="card skud-status is-stale">
          <span class="skud-status__ic">${IC_CAL}</span>
          <span class="skud-status__tx">Отчёта СКУД за этот месяц нет — часы считаются по СРМ</span>
        </div>`);
      }

      // Воинский баннер: только про ЛИЧНЫЕ часы, чужие нормы не судим.
      const me = md && md.raw && md.raw.me;
      const month = me && me.month;
      // Без нормы судить нечего (отпуск, новый сотрудник) — баннер молчит.
      const monNorm = month ? Number(month.norm_hours || 0) : 0;
      const monDelta = month ? Number(month.delta_credited_hours != null
        ? month.delta_credited_hours : month.delta_hours || 0) : 0;
      const overtime = month ? Number(month.overtime_hours || 0) : 0;
      const isWeek = String(viewMode) === 'week';
      const scopeName = isWeek ? 'за неделю' : 'за месяц';
      if(monNorm > 0){
        const onTrack = monDelta >= 0;
        const tone = onTrack ? 'ok' : (monDelta >= -0.15 * monNorm ? 'warn' : 'bad');
        const quote = onTrack ? pickQuote(PRAISE_QUOTES, 'p') : pickQuote(PUSH_QUOTES, 'u');
        const dTxt = onTrack
          ? `строишь норму с запасом: +${monDelta.toFixed(1)} ч`
          : `отстаём на ${Math.abs(monDelta).toFixed(1)} ч`;
        const extra = overtime > 0 && onTrack
          ? ` · ${overtime.toFixed(1)} ч переработки`
          : '';
        blocks.push(`<div class="skud-warrior is-${tone}">
          <span class="skud-warrior__rune">${onTrack?'ᛟ':'ᛏ'}</span>
          <span class="skud-warrior__tx">
            <b>${esc(quote)}</b>
            <span class="skud-warrior__sub">${esc(scopeName)} ${dTxt}${esc(extra)}</span>
          </span>
        </div>`);
      }
      return blocks.join('');
    }

    /* ── Список снятых «оф» за месяц ── */
    async function openFlagsModal(){
      showModal({title:`Снятые отметки «в офисе» · ${MONTHS_RU[viewMonth]} ${viewYear}`, html:`<div class="muted">Загружаем…</div>`, wide:true, onMount: async (ctx)=>{
        const host = (ctx && ctx.body) || null;
        if(!host) return;
        const j = await apiGet(`/api/office-attendance/flags?year=${viewYear}&month=${viewMonth+1}`);
        if(!j || !j.ok){ host.innerHTML = '<div class="muted">Не удалось загрузить список отметок. Обновите страницу (Ctrl+F5).</div>'; return; }
        if(!j.count){
          host.innerHTML = j.scope === 'self'
            ? '<div class="muted">У вас в этом месяце нет снятых отметок «в офисе».</div>'
            : '<div class="muted">В этом месяце ложных отметок нет.</div>';
          return;
        }
        const rows = j.flags.map(f=>`
          <div class="sched-seg" style="align-items:flex-start;flex-direction:column;gap:2px">
            <div style="display:flex;justify-content:space-between;width:100%">
              <b>${esc(f.name||('#'+f.staff_id))}</b>
              <span class="sched-seg__m">${fmtDM(f.date)}</span>
            </div>
            <div class="muted" style="font-size:11px">
              ${f.resolved_at
                ? `Ответ: ${esc(f.resolved_status||'—')} · ${esc(String(f.resolved_at).slice(0,16).replace('T',' '))}`
                : 'Ответа нет — сотруднику задаётся вопрос при входе'}
            </div>
          </div>`).join('');
        host.innerHTML = `
          <div id="asgDayModalBody">
            <div class="muted" style="margin-bottom:8px">Всего ${j.count}, без ответа ${j.open_count}</div>
            <div class="sched-seg-list">${rows}</div>
          </div>`;
      }});
    }

    bindCellClicks();
    bindPersonClicks();
    bindDashClicks();
  }

  return { render };
})();
