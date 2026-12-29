  const WORK_STATUS_TRANSITIONS = {
    'Новая':            ['Подготовка'],
    'Подготовка':       ['Мобилизация', 'Новая'],
    'Мобилизация':      ['В работе', 'Подготовка'],
    'В работе':         ['Подписание акта', 'На паузе'],
    'На паузе':         ['В работе'],
    'Подписание акта':  ['Работы сдали'],
    'Работы сдали':     ['Закрыт'],
    'Закрыт':           [],
    // Legacy terminal → allow return to closeout trigger
    'Завершена':        ['Подписание акта'],
    'Завершено':        ['Подписание акта'],
    'Завершен':         ['Подписание акта'],
    'Завершён':         ['Подписание акта'],
    'Закрыта':          ['Подписание акта'],
    'Сдана':            ['Подписание акта'],
    'Сдан':             ['Подписание акта']
  };

  const LEGACY_DONE_STATUSES = ['Завершена', 'Завершено', 'Завершен', 'Завершён', 'Закрыта', 'Сдана', 'Сдан'];
  const TERMINAL_RATE_STATUSES = ['Работы сдали', 'Закрыт'].concat(LEGACY_DONE_STATUSES);

  const CANONICAL_WORK_STATUSES = ['Новая', 'Подготовка', 'Мобилизация', 'В работе', 'На паузе', 'Подписание акта', 'Работы сдали', 'Закрыт'];

  function isLegacyDoneStatus(st) {
    return LEGACY_DONE_STATUSES.includes(String(st || ''));
  }

  function canRunCloseout(work, triggerStatus) {
    const st = String(work && work.work_status || '');
    const trig = String(triggerStatus || 'Подписание акта');
    if (st === trig) return true;
    if (isLegacyDoneStatus(st) && !work.closeout_submitted_at) return true;
    return false;
  }

  function normalizeStatusList(raw) {
    if (!raw) return [];
    const arr = Array.isArray(raw) ? raw : (typeof raw === 'string' ? String(raw).split(/\n/) : []);
    const out = [];
    for (const item of arr) {
      if (item == null) continue;
      const s = (typeof item === 'string') ? item.trim() : String(item.label || item.value || item).trim();
      if (s && !out.includes(s)) out.push(s);
    }
    return out;
  }

  function workStatusSelectOptions(refs, current, role) {
    const fromRefs = normalizeStatusList(refs && refs.work_statuses);
    const isAdmin = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'].includes(role);
    let list;
    if (isAdmin) {
      list = fromRefs.length ? fromRefs.slice() : CANONICAL_WORK_STATUSES.slice();
      for (const s of CANONICAL_WORK_STATUSES) {
        if (!list.includes(s)) list.push(s);
      }
    } else {
      list = [...new Set((WORK_STATUS_TRANSITIONS[current] || []).concat(current ? [current] : []).filter(Boolean))];
      if (!list.length) list = fromRefs.length ? fromRefs.slice() : CANONICAL_WORK_STATUSES.slice();
    }
    if (current && !list.includes(current)) list = [current].concat(list);
    return list.filter(Boolean);
  }

  function normalizeLinkValue(value){
    const raw = String(value || '').trim();
    if(!raw) return '';
    const lower = raw.toLowerCase();
    if(lower === 'undefined' || lower === 'null' || raw === '#') return '';
    return raw;
  }

  function buildDocumentLink(doc){
    if(!doc || typeof doc !== 'object') return '';
    const direct = normalizeLinkValue(doc.download_url) || normalizeLinkValue(doc.file_url);
    if(direct) return direct;
    const attachmentPath = normalizeLinkValue(doc.attachment_path || doc.file_path || doc.path);
    if(attachmentPath){
      if(/^(https?:|data:|blob:|\/)/i.test(attachmentPath)) return attachmentPath;
      const uploadsIndex = attachmentPath.indexOf('uploads/');
      if(uploadsIndex >= 0) return '/' + attachmentPath.slice(uploadsIndex);
      const fileName = attachmentPath.split('/').pop();
      return fileName ? `/api/files/download/${encodeURIComponent(fileName)}` : '';
    }
    const filename = normalizeLinkValue(doc.filename);
    return filename ? `/api/files/download/${encodeURIComponent(filename)}` : '';
  }

  function renderDocumentLine(doc){
    const typeLabel = AsgardUI.esc(doc?.type || 'Документ');
    const label = AsgardUI.esc(doc?.name || doc?.original_name || doc?.filename || 'Файл');
    const url = buildDocumentLink(doc);
    if(!url){
      return `<div class="pill" style="gap:10px; flex-wrap:wrap"><div class="who"><b>${typeLabel}</b> ? <span class="help">${label}</span></div><button class="btn ghost" data-del-doc="${doc.id}">Удалить</button></div>`;
    }
    const attrs = /^(\/api\/|\/uploads\/|data:)/i.test(url)
      ? `href="${AsgardUI.esc(url)}" download`
      : `href="${AsgardUI.esc(url)}" target="_blank" rel="noopener"`;
    return `<div class="pill" style="gap:10px; flex-wrap:wrap"><div class="who"><b>${typeLabel}</b> ? <a ${attrs}>${label}</a></div><button class="btn ghost" data-del-doc="${doc.id}">Удалить</button></div>`;
  }

  function pmAuthHeaders(json){
    const token = localStorage.getItem('asgard_token') || localStorage.getItem('auth_token');
    const h = { Authorization: 'Bearer ' + token };
    if(json) h['Content-Type'] = 'application/json';
    return h;
  }

  async function staffFetchReviews(employeeId){
    try {
      const r = await fetch('/api/staff/employees/' + employeeId, { headers: pmAuthHeaders() });
      if(!r.ok) return [];
      const d = await r.json();
      return (d && d.reviews) || [];
    } catch(_) { return []; }
  }

  async function staffUpsertEmployeeReview(employeeId, { work_id, score, comment, pm_id }){
    const r = await fetch('/api/staff/employees/' + employeeId + '/review', {
      method: 'POST',
      headers: pmAuthHeaders(true),
      body: JSON.stringify({ work_id, score, comment, rating: score, pm_id })
    });
    const d = await r.json().catch(() => ({}));
    if(!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
    return d.review;
  }

  async function worksFetchCustomerReviews(workId){
    try {
      const r = await fetch('/api/works/' + workId + '/customer-reviews', { headers: pmAuthHeaders() });
      if(!r.ok) return [];
      const d = await r.json();
      return d.reviews || [];
    } catch(_) { return []; }
  }

  async function openDocsPack({tender_id, work_id, purchase_url}){
    const auth = await AsgardAuth.requireUser();
    const user = auth?auth.user:null;
    const tender = tender_id ? await AsgardDB.get("tenders", tender_id) : null;
    const estList = tender_id ? await AsgardDB.byIndex("estimates","tender_id", tender_id) : [];
    const est = (estList||[]).sort((a,b)=>(Number(b.version_no||0)-Number(a.version_no||0)) || Number(b.id||0)-Number(a.id||0))[0] || null;

    await AsgardDocsPack.ensurePack({tender_id, work_id});
    const docs = await AsgardDocsPack.docsFor({tender_id, work_id});
    const links = (docs||[]).map(d=>{ const url = buildDocumentLink(d); return url ? `${d.type||"Документ"}: ${url}` : ""; }).filter(Boolean).join("\n");

    const html = `
      <div class="help">Единый комплект документов на тендер/работу (ссылки или сгенерированные HTML). </div>
      <div class="row" style="gap:8px; flex-wrap:wrap; margin-top:10px">
        <button class="btn" id="copyAll">Скопировать все ссылки</button>
        <button class="btn ghost" id="packExport">Экспорт (JSON)</button>
        <button class="btn ghost" id="packImport">Импорт</button>
        <button class="btn ghost" id="packAddLink">+ Ссылка</button>
        ${purchase_url?`<a class="btn ghost" target="_blank" href="${AsgardUI.esc(purchase_url)}">Открыть площадку</a>`:"<span class=\"help\">Площадки нет</span>"}
      </div>
      <div class="row" style="gap:8px; flex-wrap:wrap; margin:10px 0">
        <button class="btn ghost" id="dReq">Скачать запрос</button>
        <button class="btn ghost" id="dTKP">Скачать ТКП</button>
        <button class="btn ghost" id="dCov">Скачать сопроводительное</button>
        <button class="btn" id="aReq">Добавить запрос</button>
        <button class="btn" id="aTKP">Добавить ТКП</button>
        <button class="btn" id="aCov">Добавить сопроводительное</button>
      </div>
      <div style="margin-top:12px">
        ${docs.length ? docs.map(renderDocumentLine).join("") : `<div class="help">Документов пока нет.</div>`}
      </div>`;

    AsgardUI.showModal("Комплект документов", html);

    const b=document.getElementById("copyAll");
    if(b) b.addEventListener("click", ()=>AsgardUI.copyToClipboard(links||""));

    const exp=document.getElementById("packExport");
    if(exp) exp.addEventListener("click", ()=>AsgardDocsPack.downloadPackJson({tender_id, work_id}));

    const imp=document.getElementById("packImport");
    if(imp) imp.addEventListener("click", ()=>{
      const inp=document.createElement("input"); inp.type="file"; inp.accept="application/json";
      inp.onchange=async()=>{
        const f=inp.files&&inp.files[0]; if(!f) return;
        try{ await AsgardDocsPack.importPackJson(f,{tender_id, work_id, user_id:user?.id}); openDocsPack({tender_id, work_id, purchase_url}); }
        catch(e){ AsgardUI.toast("Импорт", e.message||"Ошибка", "err"); }
      };
      inp.click();
    });

    const addLink=document.getElementById("packAddLink");
    if(addLink) addLink.addEventListener("click", async ()=>{
      const html2=`
        <div class="formrow">
          <div><label>Тип</label><input id="pl_type" placeholder="ТЗ / Письмо / Фото"/></div>
          <div><label>Название</label><input id="pl_name" placeholder="например: Комплект"/></div>
          <div style="grid-column:1/-1"><label>Ссылка</label><input id="pl_url" placeholder="https://..."/></div>
        </div>
        <div style="margin-top:12px"><button class="btn" id="pl_save">Сохранить</button></div>`;
      AsgardUI.showModal("Добавить ссылку", html2);
      document.getElementById("pl_save").addEventListener("click", async ()=>{
        const url = document.getElementById("pl_url").value.trim();
        if(!url){ AsgardUI.toast("Документ","Укажите ссылку","err"); return; }
        try{
          await AsgardDocsPack.addLink({tender_id, work_id, type:(document.getElementById("pl_type").value||"Документ").trim(), name:(document.getElementById("pl_name").value||url).trim(), url, user_id:user?.id});
          AsgardUI.toast("Документ","Добавлено");
          openDocsPack({tender_id, work_id, purchase_url});
        }catch(e){ AsgardUI.toast("Документ", e.message||"Ошибка", "err"); }
      });
    });

    document.querySelectorAll("[data-del-doc]").forEach(btn=>{
      btn.addEventListener("click", async ()=>{
        const id = Number(btn.getAttribute("data-del-doc"));
        await AsgardDB.del("documents", id);
        AsgardUI.toast("Документ","Удалено");
        openDocsPack({tender_id, work_id, purchase_url});
      });
    });

    const addGen = async (kind)=>{
      if(!tender_id){ AsgardUI.toast("Шаблон","Нет связанного тендера","err"); return; }
      let html="", type="Документ", name="";
      if(kind==="req"){ html = await AsgardTemplates.buildClientRequest({tender, estimate:est}); type="Запрос"; name=`Запрос_${tender_id}.html`; }
      if(kind==="tkp"){ html = await AsgardTemplates.buildTKP({tender, estimate:est}); type="ТКП"; name=`ТКП_${tender_id}_v${est?.version_no||1}.html`; }
      if(kind==="cov"){ html = await AsgardTemplates.buildCoverLetter({tender, estimate:est}); type="Сопроводительное"; name=`Сопроводительное_${tender_id}.html`; }
      /* buildTKP больше не строит HTML: он либо открывает серверный PDF, либо
         открывает модалку «ТКП через ИИ» и возвращает true/false. В комплект
         кладём только настоящий HTML — иначе addGeneratedHtml сохранял
         документ из четырёх символов («true»). */
      if(kind==="tkp" && typeof html !== "string"){ return; }
      await AsgardDocsPack.addGeneratedHtml({tender_id, work_id, type, name, html, user_id:user?.id});
      AsgardUI.toast("Комплект","Добавлено");
      openDocsPack({tender_id, work_id, purchase_url});
    };

    const dReq=document.getElementById("dReq"); if(dReq) dReq.addEventListener("click", ()=>AsgardTemplates.downloadRequest(tender, est));
    const dTKP=document.getElementById("dTKP"); if(dTKP) dTKP.addEventListener("click", ()=>AsgardTemplates.downloadTKP(tender, est));
    const dCov=document.getElementById("dCov"); if(dCov) dCov.addEventListener("click", ()=>AsgardTemplates.downloadCover(tender, est));
    const aReq=document.getElementById("aReq"); if(aReq) aReq.addEventListener("click", ()=>addGen("req"));
    const aTKP=document.getElementById("aTKP"); if(aTKP) aTKP.addEventListener("click", ()=>addGen("tkp"));
    const aCov=document.getElementById("aCov"); if(aCov) aCov.addEventListener("click", ()=>addGen("cov"));
  }

window.AsgardPmWorksPage=(function(){
  const { $, $$, esc, toast, showModal, formatDate, moneyRub: money } = AsgardUI;
  const { dial, scoreRing } = AsgardCharts;

  // Статусы, при которых работа ещё в подготовке (показываем индикатор готовности)
  const PREP_STATUSES_SET = new Set(['Новая', 'Подготовка', 'Мобилизация']);
  // Признак «в подготовке» — ТОЛЬКО статус (start_in_work_date на проде почти не заполняется).
  function isPrepWork(w){
    return PREP_STATUSES_SET.has(w.work_status || '');
  }

  // Однократная инъекция стилей индикатора готовности
  (function injectReadinessCSS(){
    if(document.getElementById('pmw-readiness-css')) return;
    const st = document.createElement('style');
    st.id = 'pmw-readiness-css';
    st.textContent = `
      .pmw-ready{ display:inline-flex; align-items:center; gap:7px; margin-top:6px; }
      .pmw-ready-ring{ display:inline-flex; line-height:0; }
      .pmw-ready-meta{ display:inline-flex; flex-direction:column; line-height:1.15; font-size:11px; }
      .pmw-ready-meta b{ font-size:12px; }
      .pmw-ready-stages{ color:var(--t3,#8a97b0); }
      .pmw-ready-blk{ color:var(--err-t,#e0524d); font-size:10px; font-weight:600; }
      .pmw-ready-skel{ color:var(--t3,#8a97b0); font-size:11px; }
      .m-wc-readiness{ display:flex; align-items:center; gap:8px; margin:8px 0; padding:8px 10px;
        background:var(--bg3,rgba(120,140,180,.08)); border-radius:10px; }
    `;
    document.head.appendChild(st);
  })();
  const { isoNow, ymNow, num, safeJson, toDate, diffDays, daysBetween, sortBy, audit, notify, notifyDirectors, calcProfit } = window.AsgardWorksShared || {};

  function workDate(value){ return value ? formatDate(value) : "\u2014"; }
  const V = AsgardValidate;


  async function rosterEmployeeIds(work){
    // UNION: staff_ids_json + employee_plan + crew-all (assignments ∪ checkins).
    // Нельзя брать только текущий staff_ids — после снятия бригады closeout видел пустой список.
    const set = new Set();
    const wid = Number(work && work.id || 0);
    try{
      const raw = work && work.staff_ids_json;
      if(raw){
        const a = safeJson(raw, []);
        if(Array.isArray(a)) a.map(Number).filter(n=>isFinite(n) && n>0).forEach(n=>set.add(n));
      }
    }catch(_){ /* ignore */ }

    try{
      const plan = await AsgardDB.all("employee_plan");
      for(const p of (plan||[])){
        if(!p) continue;
        if(String(p.kind||"")!=="work") continue;
        if(Number(p.work_id||0)!==wid) continue;
        const eid = Number(p.employee_id||0);
        if(eid) set.add(eid);
      }
    }catch(_){ /* ignore */ }

    if(wid){
      try{
        const r = await fetch('/api/worker-payments/project/' + wid + '/crew-all', { headers: pmAuthHeaders() });
        if(r.ok){
          const d = await r.json().catch(()=>({}));
          // Только on_site = кто был на объекте (не весь справочник others)
          for(const row of (d.on_site||[])){
            const eid = Number(row.employee_id||row.id||0);
            if(eid) set.add(eid);
          }
        }
      }catch(_){ /* ignore */ }
      // Fallback: assignments из data API (включая уехавших)
      if(!set.size){
        try{
          const where = encodeURIComponent(JSON.stringify({ work_id: wid }));
          const r2 = await fetch('/api/data/employee_assignments?where=' + where + '&limit=500', { headers: pmAuthHeaders() });
          if(r2.ok){
            const d2 = await r2.json().catch(()=>({}));
            const arr = Array.isArray(d2) ? d2
              : (d2.employee_assignments || d2.items || []);
            for(const a of arr){
              if(Number(a.work_id||0)!==wid) continue;
              const eid = Number(a.employee_id||0);
              if(eid) set.add(eid);
            }
          }
        }catch(_){ /* ignore */ }
      }
    }
    return Array.from(set);
  }

  async function recomputeEmployeeRating(employee_id){
    const eid = Number(employee_id||0);
    if(!eid) return;
    const emp = await AsgardDB.get("employees", eid);
    if(!emp) return;
    const reviews = await staffFetchReviews(eid);
    let sum=0, cnt=0;
    for(const r of (reviews||[])){
      const s=Number(r.score||0);
      if(isFinite(s) && s>0){ sum+=s; cnt++; }
    }
    emp.rating_avg = cnt ? Math.round((sum/cnt)*10)/10 : null;
    emp.rating_count = cnt;
    await AsgardDB.put("employees", emp);
  }

  async function ensureRatingsForWork({work, pmUser}){
    // Enforce PM ratings when work is completed.
    if(!work || !pmUser) return true;
    if(String(work.work_status||"") !== "Работы сдали") return true;

    const ids = await rosterEmployeeIds(work);
    if(!ids.length) return true;

    const emps = await AsgardDB.all("employees");
    const empById = new Map((emps||[]).map(e=>[Number(e.id), e]));

    const missing=[];
    for(const eid of ids){
      const revs = await staffFetchReviews(eid);
      const has = (revs||[]).some(r=>Number(r.work_id||0)===Number(work.id||0) && Number(r.pm_id||0)===Number(pmUser.id||0));
      if(!has) missing.push(eid);
    }
    if(!missing.length) return true;

    return await new Promise((resolve)=>{
      const rows = missing.map(eid=>{
        const e = empById.get(Number(eid));
        const name = e ? (e.fio||"") : `ID ${eid}`;
        return `
          <div class="pill" style="gap:10px; flex-wrap:wrap">
            <div class="who"><b>${esc(name)}</b></div>
            <div class="role">Оценка: <input class="input" data-score="${eid}" type="number" min="1" max="10" value="8" style="width:90px"/></div>
            <div style="flex:1 1 380px; min-width:280px"><input class="input" data-comment="${eid}" placeholder="Комментарий (обязательно)"/></div>
          </div>
        `;
      }).join("");

      showModal({
        title: "Оценка сотрудников (обязательно)",
        html: `
          <div class="help">Работа переведена в статус <b>«Работы сдали»</b>. Перед сохранением необходимо оценить каждого сотрудника (1–10) и добавить комментарий. </div>
          <div style="margin-top:10px">${rows}</div>
          <div class="row" style="justify-content:flex-end; gap:8px; margin-top:12px">
            <button class="btn ghost" id="rateCancel">Назад</button>
            <button class="btn" id="rateSave">Сохранить оценки</button>
          </div>
        `,
        onMount: ({back})=>{
          const cancel = $("#rateCancel", back);
          const save = $("#rateSave", back);
          cancel.onclick=()=>{ AsgardUI.hideModal(); resolve(false); };
          save.onclick=async ()=>{
            try{
              for(const eid of missing){
                const sc = Number($(`[data-score='${eid}']`, back).value||0);
                const cm = String($(`[data-comment='${eid}']`, back).value||"").trim();
                if(!isFinite(sc) || sc<1 || sc>10) throw new Error("Оценка должна быть 1–10");
                if(!cm) throw new Error("Комментарий обязателен");
              }

              for(const eid of missing){
                const sc = Number($(`[data-score='${eid}']`, back).value||0);
                const cm = String($(`[data-comment='${eid}']`, back).value||"").trim();
                await staffUpsertEmployeeReview(Number(eid), {
                  work_id: Number(work.id),
                  pm_id: Number(pmUser.id),
                  score: sc,
                  comment: cm,
                });
                await recomputeEmployeeRating(eid);
              }
              await audit(pmUser.id, "work", work.id, "rate_staff", {employees: missing});
              AsgardUI.hideModal();
              toast("Рейтинг", "Оценки сохранены");
              resolve(true);
            }catch(e){
              toast("Оценка", e.message||"Ошибка", "err");
            }
          };
        }
      });
    });
  }

  async function upsertCustomerReview({work_id, pm_id, score, comment}){
    const wid = Number(work_id||0);
    if(!wid) throw new Error('Некорректные параметры оценки заказчика');
    const r = await fetch('/api/works/' + wid + '/customer-review', {
      method: 'POST',
      headers: pmAuthHeaders(true),
      body: JSON.stringify({ score: Number(score||0), comment: String(comment||'').trim() })
    });
    const d = await r.json().catch(() => ({}));
    if(!r.ok) throw new Error(d.error || 'HTTP ' + r.status);
    return d.review && d.review.id;
  }

  async function closeoutWizard({work, pmUser, triggerStatus, onDone}={}){
    if(!work || !pmUser) return;
    const trig = String(triggerStatus||'Подписание акта');
    if(!canRunCloseout(work, trig)){
      toast('Закрытие',`Кнопка доступна на статусе «${trig}» или незакрытом легаси «Завершена»`,'err');
      return;
    }
    if(String(work.work_status||'') === 'Работы сдали' && work.closeout_submitted_at){
      toast('Закрытие','Работа уже завершена','err');
      return;
    }

    const w = Object.assign({}, work);

    // Проверка незакрытых закупок и ведомостей
    const _token = localStorage.getItem('asgard_token') || localStorage.getItem('auth_token');
    const _hdrs = { 'Authorization': 'Bearer ' + _token, 'Content-Type': 'application/json' };
    let warnings = [];
    try {
      const procResp = await fetch(`/api/procurement?work_id=${w.id}&limit=100`, { headers: _hdrs });
      const procData = await procResp.json();
      const activeProc = (procData.items || []).filter(p => !['delivered', 'closed', 'dir_rejected'].includes(p.status));
      if (activeProc.length > 0) warnings.push(`⚠️ ${activeProc.length} незакрытых заявок на закупку`);
    } catch(e) {}
    try {
      const asmResp = await fetch(`/api/assembly?work_id=${w.id}`, { headers: _hdrs });
      const asmData = await asmResp.json();
      const activeAsm = (asmData.items || []).filter(a => !['returned', 'closed'].includes(a.status));
      if (activeAsm.length > 0) warnings.push(`⚠️ ${activeAsm.length} незакрытых ведомостей сборки`);
    } catch(e) {}
    const warningHtml = warnings.length ? `<div style="background:var(--warn-bg);color:var(--warn-t);padding:12px;border-radius:var(--r-sm);margin-bottom:12px">${warnings.join('<br>')}</div>` : '';

    const html = `
      ${warningHtml}
      <div class="help">Фиксируем <b>фактические данные</b>. После подтверждения директору уйдёт уведомление с актуальными значениями. Затем потребуется оценить сотрудников и заказчика.</div>
      <div class="formrow" style="margin-top:10px">
        <div><label>Старт работ (факт/вход в работу)</label><input id="c_start" type="date" value="${esc((w.start_in_work_date||'').slice(0,10))}"/></div>
        <div><label>Окончание работ (факт)</label><input id="c_end" type="date" value="${esc((w.end_fact||'').slice(0,10))}"/></div>
        <div><label>Себестоимость (факт)</label><input id="c_cost" placeholder="руб." value="${esc(w.cost_fact!=null?String(w.cost_fact):'')}"/></div>
        <div><label>Актуальная цена контракта</label><input id="c_value" placeholder="руб." value="${esc(w.contract_value!=null?String(w.contract_value):'')}"/></div>
        <div><label>Аванс получено (факт)</label><input id="c_adv" placeholder="руб." value="${esc(w.advance_received!=null?String(w.advance_received):'0')}"/></div>
        <div><label>Дата аванса (факт)</label><input id="c_adv_date" type="date" value="${esc((w.advance_date_fact||'').slice(0,10))}"/></div>
        <div><label>Остаток получено (факт)</label><input id="c_bal" placeholder="руб." value="${esc(w.balance_received!=null?String(w.balance_received):'0')}"/></div>
        <div><label>Дата оплаты остатка</label><input id="c_pay_date" type="date" value="${esc((w.payment_date_fact||'').slice(0,10))}"/></div>
        <div><label>Дата акта (факт)</label><input id="c_act" type="date" value="${esc((w.act_signed_date_fact||'').slice(0,10))}"/></div>
      </div>
      <div class="row" style="justify-content:flex-end; gap:8px; margin-top:12px">
        <button class="btn ghost" id="c_cancel">Отмена</button>
        <button class="btn danger" id="c_submit">Отправить на закрытие</button>
      </div>
    `;

    showModal({
      title: 'Закрытие контракта (факт)',
      html,
      onMount: ({back})=>{
        $('#c_cancel', back).onclick = ()=>AsgardUI.hideModal();
        $('#c_submit', back).onclick = async ()=>{
          try{
            const start = String($('#c_start', back).value||'').trim()||null;
            const end = String($('#c_end', back).value||'').trim()||null;
            const cost = num($('#c_cost', back).value);
            const value = num($('#c_value', back).value);
            const adv = num($('#c_adv', back).value) ?? 0;
            const bal = num($('#c_bal', back).value) ?? 0;
            const advDate = String($('#c_adv_date', back).value||'').trim()||null;
            const payDate = String($('#c_pay_date', back).value||'').trim()||null;
            const actDate = String($('#c_act', back).value||'').trim()||null;

            if(!end) throw new Error('Укажите дату окончания работ (факт)');
            if(value==null || !isFinite(value) || value<=0) throw new Error('Укажите актуальную цену контракта');
            if(cost==null || !isFinite(cost) || cost<=0) throw new Error('Укажите себестоимость (факт)');
            if((adv+bal) > value*1.5) throw new Error('Сумма оплат выглядит некорректно');

            w.start_in_work_date = start || w.start_in_work_date || null;
            w.end_fact = end;
            w.cost_fact = cost;
            w.contract_value = value;
            w.advance_received = adv;
            w.balance_received = bal;
            w.advance_date_fact = advDate;
            w.payment_date_fact = payDate;
            w.act_signed_date_fact = actDate || w.act_signed_date_fact || null;

            // Save fact data WITHOUT closeout_submitted_at (F7 fix: avoid hang if ratings cancelled)
            await AsgardDB.put('works', w);

            const paid = (Number(w.advance_received||0)+Number(w.balance_received||0));
            const left = (Number(w.contract_value||0)-paid);
            const profit = (Number(w.contract_value||0) - Number(w.cost_fact||w.cost_plan||0));
            const msg = `${w.customer_name||''} — ${w.work_title||''}\nФакт: конец ${w.end_fact ? formatDate(w.end_fact) : '—'}\nЦена: ${money(w.contract_value)}\nСебест(факт): ${money(w.cost_fact)}\nПрибыль(упр): ${money(Math.round(profit))}\nОплачено: ${money(paid)} • Осталось: ${money(left)}\nPM: ${pmUser.name||pmUser.login}`;

            await notifyDirectors('Закрытие контракта (факт)', msg, '#/pm-works');

            AsgardUI.hideModal();

            // Mandatory ratings: employees + customer
            const okRatings = await collectCloseoutRatings({work:w, pmUser});
            if(!okRatings) return;   // user cancelled — no closeout_submitted_at, work stays editable

            // Finalize: set closeout timestamp + status ONLY after successful ratings
            w.closeout_submitted_at = isoNow();
            w.closeout_submitted_by = pmUser.id;
            w.work_status = 'Работы сдали';
            w.closed_at = isoNow();
            await AsgardDB.put('works', w);
            await audit(pmUser.id, 'work', w.id, 'closeout_submit', {
              work_id:w.id,
              end_fact:w.end_fact,
              cost_fact:w.cost_fact,
              contract_value:w.contract_value,
              paid:paid,
              left:left,
            });
            await audit(pmUser.id, 'work', w.id, 'close', {work_status:w.work_status});

            // Автоматический фин. отчёт в Huginn чат
            try {
              const finSummary = await fetch('/api/works/' + w.id + '/financial-summary', {
                headers: {'Authorization': 'Bearer ' + (localStorage.getItem('asgard_token') || '')}
              }).then(r => r.ok ? r.json() : null);
              if (finSummary && w.estimate_id) {
                // Find chat by estimate
                const chatResp = await fetch('/api/chat-groups/by-entity?type=estimate&id=' + w.estimate_id, {
                  headers: {'Authorization': 'Bearer ' + (localStorage.getItem('asgard_token') || '')}
                }).then(r => r.ok ? r.json() : null);
                const chatId = chatResp?.chat?.id;
                if (chatId) {
                  const profitEmoji = finSummary.profit.net >= 0 ? '\uD83D\uDCC8' : '\uD83D\uDCC9';
                  const msg = `${profitEmoji} **Работы завершены — Финансовый итог**\n\n` +
                    `Выручка: ${money(finSummary.revenue.ex_vat)} \u20BD\n` +
                    `Расходы + налоги: ${money(finSummary.expenses.total_with_tax)} \u20BD\n` +
                    `Чистая прибыль: **${money(finSummary.profit.net)} \u20BD** (маржа ${finSummary.profit.margin}%)\n\n` +
                    `[Открыть полный отчёт](#/work-report?id=${w.id})`;
                  await fetch('/api/chat-groups/' + chatId + '/messages', {
                    method: 'POST',
                    headers: {'Authorization': 'Bearer ' + (localStorage.getItem('asgard_token') || ''), 'Content-Type': 'application/json'},
                    body: JSON.stringify({ message: msg })
                  });
                }
              }
            } catch (_) { /* non-critical */ }

            toast('Закрытие','Контракт завершён');
            if(typeof onDone==='function') onDone();
          }catch(e){
            toast('Закрытие', e.message||'Ошибка', 'err', 7000);
          }
        };
      }
    });
  }

  async function collectCloseoutRatings({work, pmUser}){
    const ids = await rosterEmployeeIds(work);
    const emps = await AsgardDB.all('employees');
    const empById = new Map((emps||[]).map(e=>[Number(e.id), e]));

    // Prepare existing employee reviews
    const existingByEmp = new Map();
    for(const eid of ids){
      const revs = await staffFetchReviews(Number(eid));
      const cur = (revs||[]).find(r=>Number(r.work_id||0)===Number(work.id||0) && Number(r.pm_id||0)===Number(pmUser.id||0));
      if(cur) existingByEmp.set(Number(eid), cur);
    }

    // Existing customer review
    let custCur=null;
    try{
      const custList = await worksFetchCustomerReviews(Number(work.id||0));
      custCur = (custList||[]).find(r=>Number(r.pm_id||0)===Number(pmUser.id||0)) || null;
    }catch(_){ custCur=null; }

    const empRows = (ids||[]).map(eid=>{
      const e = empById.get(Number(eid));
      const name = e ? (e.fio||'') : `ID ${eid}`;
      const cur = existingByEmp.get(Number(eid));
      const sc = cur ? Number(cur.score||8) : 8;
      const cm = cur ? String(cur.comment||'') : '';
      return `
        <div class="pill" style="gap:10px; flex-wrap:wrap">
          <div class="who"><b>${esc(name)}</b></div>
          <div class="role">Оценка: <input class="input" data-score="${eid}" type="number" min="1" max="10" value="${esc(String(sc))}" style="width:90px"/></div>
          <div style="flex:1 1 380px; min-width:280px"><input class="input" data-comment="${eid}" placeholder="Комментарий (обязательно)" value="${esc(cm)}"/></div>
        </div>
      `;
    }).join('') || `<div class="help">Нет закреплённых сотрудников. Оценка сотрудников пропущена.</div>`;

    return await new Promise((resolve)=>{
      showModal({
        title: 'Оценка после завершения (обязательно)',
        html: `
          <div class="help">Для завершения контракта нужно оценить <b>сотрудников</b> и <b>заказчика</b>. Оценка 1–10, комментарий обязателен.</div>
          <div style="margin-top:10px">
            <div class="help"><b>Сотрудники</b></div>
            ${empRows}
          </div>
          <hr class="hr"/>
          <div class="help"><b>Заказчик</b></div>
          <div class="formrow" style="margin-top:10px">
            <div><label>Оценка заказчика (1–10)</label><input id="cust_score" type="number" min="1" max="10" value="${esc(String(custCur?Number(custCur.score||8):8))}"/></div>
            <div style="grid-column:1/-1"><label>Комментарий (обязательно)</label><input id="cust_comment" placeholder="Качество взаимодействия, допуски, оперативность" value="${esc(String(custCur?.comment||''))}"/></div>
          </div>
          <div class="row" style="justify-content:flex-end; gap:8px; margin-top:12px">
            <button class="btn ghost" id="rateCancel">Назад</button>
            <button class="btn" id="rateSave">Сохранить оценки</button>
          </div>
        `,
        onMount: ({back})=>{
          $('#rateCancel', back).onclick = ()=>{ AsgardUI.hideModal(); resolve(false); };
          $('#rateSave', back).onclick = async ()=>{
            try{
              // validate employees
              for(const eid of ids){
                const sc = Number($(`[data-score='${eid}']`, back).value||0);
                const cm = String($(`[data-comment='${eid}']`, back).value||'').trim();
                if(!isFinite(sc) || sc<1 || sc>10) throw new Error('Оценка сотрудника должна быть 1–10');
                if(!cm) throw new Error('Комментарий к сотруднику обязателен');
              }
              // validate customer
              const csc = Number($('#cust_score', back).value||0);
              const ccm = String($('#cust_comment', back).value||'').trim();
              if(!isFinite(csc) || csc<1 || csc>10) throw new Error('Оценка заказчика должна быть 1–10');
              if(!ccm) throw new Error('Комментарий к заказчику обязателен');

              // save employee reviews (upsert)
              for(const eid of ids){
                const sc = Number($(`[data-score='${eid}']`, back).value||0);
                const cm = String($(`[data-comment='${eid}']`, back).value||'').trim();
                await staffUpsertEmployeeReview(Number(eid), {
                  work_id: Number(work.id),
                  pm_id: Number(pmUser.id),
                  score: sc,
                  comment: cm,
                });
                await recomputeEmployeeRating(Number(eid));
              }

              await upsertCustomerReview({work_id:work.id, pm_id:pmUser.id, score:csc, comment:ccm});

              await audit(pmUser.id, 'work', Number(work.id), 'ratings', { employees: ids.length, customer_score:csc });

              AsgardUI.hideModal();
              resolve(true);
            }catch(e){
              toast('Оценки', e.message||'Ошибка', 'err', 7000);
            }
          };
        }
      });
    });
  }


  async function upsertStaffRequest({work, pmUser, requestObj, comment}){
    const reqs = await AsgardDB.all("staff_requests");
    let cur = reqs.find(r=>r.work_id===work.id);
    const payload = {
      work_id: work.id,
      pm_id: work.pm_id,
      status: "sent",
      is_vachta: !!work.is_vachta,
      rotation_days: Number(work.rotation_days||0) || 0,
      request_json: JSON.stringify(requestObj||{}),
      pm_comment: String(comment||""),
      hr_comment: "",
      proposed_staff_ids_json: JSON.stringify([]),
      proposed_staff_ids_a_json: JSON.stringify([]),
      proposed_staff_ids_b_json: JSON.stringify([]),
      created_at: cur?cur.created_at: isoNow(),
      updated_at: isoNow(),
    };
    if(cur){
      payload.id = cur.id;
      await AsgardDB.put("staff_requests", Object.assign(cur, payload));
      return cur.id;
    }else{
      return await AsgardDB.add("staff_requests", payload);
    }
  }

  async function getRefs(){
    const tok = (window.AsgardAuth && AsgardAuth.token) || localStorage.getItem('asgard_token') || localStorage.getItem('auth_token');
    try {
      const r = await fetch('/api/settings/refs/all', { headers: { Authorization: 'Bearer ' + tok }, cache: 'no-store' });
      if (r.ok) {
        const j = await r.json();
        if (j && j.refs) return j.refs;
      }
    } catch (_) { /* fallback IDB */ }
    const refs = await AsgardDB.get("settings","refs");
    return refs ? JSON.parse(refs.value_json||"{}") : { work_statuses:[], tender_statuses:[], reject_reasons:[] };
  }
  async function getSettings(){
    const s = await AsgardDB.get("settings","app");
    return s ? JSON.parse(s.value_json||"{}") : { vat_pct:22, gantt_start_iso:"2026-01-01T00:00:00.000Z", status_colors:{work:{},tender:{}} };
  }
  // openWork объявлен внутри render (замыкание на settings/layout).
  // Раньше return { openWork } на уровне IIFE давал ReferenceError и
  // AsgardPmWorksPage вообще не создавался (client-error «openWork is not defined»
  // с doc-hub при v20.28.1070 — D-578).
  let _openWork = null;
  async function openWorkExported(id) {
    try {
      if (typeof _openWork === 'function') return await _openWork(id);
      // Ещё не заходили на /pm-works — откроем страницу, потом карточку.
      if (window.AsgardRouter && typeof AsgardRouter.go === 'function') {
        AsgardRouter.go('/pm-works');
      } else {
        location.hash = '#/pm-works';
      }
      const started = Date.now();
      while (typeof _openWork !== 'function' && Date.now() - started < 4000) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (typeof _openWork === 'function') return await _openWork(id);
    } catch (e) {
      console.warn('[pm_works] openWorkExported:', e && e.message);
    }
    if (typeof toast === 'function') {
      toast('Работы', 'Не удалось открыть карточку — зайдите в «Мои работы»', 'err');
    }
  }

  async function render({layout,title}){
    let currentPage = 1, pageSize = window.AsgardPagination ? AsgardPagination.getPageSize() : 20;
    const auth=await AsgardAuth.requireUser();
    if(!auth){ location.hash="#/login"; return; }
    const user=auth.user;

    const refs=await getRefs();
    const settings=await getSettings();

    // Реестр работ — прямой fetch (IDB-кэш не отражает soft-delete/RBAC).
    const _tok = (window.AsgardAuth && window.AsgardAuth.token) || localStorage.getItem('asgard_token');
    const _hdr = { Authorization: 'Bearer ' + _tok };
    async function _fetchList(url, key, fallbackTable){
      try {
        const r = await fetch(url, { headers: _hdr, cache: 'no-store' });
        if (!r.ok) throw new Error('GET ' + url + ' ' + r.status);
        const j = await r.json();
        return j[key] || j.items || j.data || [];
      } catch (e) {
        console.warn('[pm_works] fetch ' + url + ' failed, fallback to IDB:', e.message);
        return await AsgardDB.all(fallbackTable) || [];
      }
    }
    const [allWorks, allTenders] = await Promise.all([
      _fetchList('/api/works?limit=1000', 'works', 'works'),
      _fetchList('/api/tenders?limit=1000', 'tenders', 'tenders')
    ]);

    // PM sees own, DIRECTOR sees all, ADMIN sees all
    // Backend /api/works уже фильтрует PM по pm_id; клиентский фильтр оставлен
    // как safety net на случай fallback'а на IDB.
    const works = (user.role==="PM") ? allWorks.filter(w=>w.pm_id===user.id) : allWorks;

    let sortKey="id", sortDir=-1;

    const body = `
      ${window.__ASG_SHARED_TABLE_CSS__||""}
      <div class="panel">
        <div class="help">
          Раздел «Работы» — это контрактная стадия. Здесь фиксируются статусы выполнения, финансы, план/факт и сроки.
          Девиз: "Клятва дана — доведи дело до конца."
        </div>
        <hr class="hr"/>
        <div class="chart">
          <h3>KPI: план vs факт (себестоимость / срок)</h3>
          <div class="help">Считается по работам, где заполнены план и факт. Отрицательное значение = факт лучше плана (зелёная зона справа). Положительное = перерасход/пересрок (красная зона слева).</div>
          <div style="display:flex; gap:14px; flex-wrap:wrap">
            <div style="min-width:240px; flex:1">
              <div class="help"><b>Себестоимость</b> (Σфакт vs Σплан)</div>
              <canvas id="kpi_cost" class="asgcanvas" height="140"></canvas>
            </div>
            <div style="min-width:240px; flex:1">
              <div class="help"><b>Срок</b> (Σфакт vs Σплан)</div>
              <canvas id="kpi_time" class="asgcanvas" height="140"></canvas>
            </div>
          </div>
        </div>

        <hr class="hr"/>
        <div class="tools">
          <div class="field">
            <label>Период</label>
            <div id="f_period_w"></div>
          </div>
          <div class="field">
            <label>Поиск</label>
            <input id="f_q" placeholder="заказчик / работа" />
          </div>
          <div class="field">
            <label>Статус работ</label>
            <div id="f_status_w"></div>
          </div>
          <div style="display:flex; gap:10px; flex-wrap:wrap">
            <button class="btn ghost" id="btnGantt">Гантт по работам</button>
          </div>
        </div>
        <hr class="hr"/>
        <div class="tbl-wrap" style="overflow:auto">
          <table class="asg">
            <thead>
              <tr>
                <th><button class="btn ghost" style="padding:6px 10px" data-sort="customer_name">Заказчик / Работа</button></th>
                <th><button class="btn ghost" style="padding:6px 10px" data-sort="work_status">Статус</button></th>
                <th><button class="btn ghost" style="padding:6px 10px" data-sort="start_in_work_date">Сроки</button></th>
                <th><button class="btn ghost" style="padding:6px 10px" data-sort="contract_value">Деньги</button></th>
                <th></th>
              </tr>
            </thead>
            <tbody id="tb"></tbody>
          </table>
        </div>
        <div class="help" id="cnt"></div>
      </div>
    `;

    await layout(body,{title:title||"Карта Похода • Работы"});

    const tb=$("#tb"), cnt=$("#cnt");
    const cCost = $("#kpi_cost");
    const cTime = $("#kpi_time");

    function pctDelta(fact, plan){
      const p=Number(plan||0); const f=Number(fact||0);
      if(!isFinite(p) || p<=0) return null;
      return ((f-p)/p)*100;
    }

    function drawKpi(){
      // Works with plan+fact only
      const base = works;
      let planCost=0, factCost=0, planDays=0, factDays=0;
      for(const w of base){
        if(w.cost_plan!=null && w.cost_fact!=null){ planCost += Number(w.cost_plan||0); factCost += Number(w.cost_fact||0); }
        const dp = diffDays(w.start_in_work_date||w.start_plan, w.end_plan);
        const df = diffDays(w.start_in_work_date||w.start_plan, w.end_fact);
        if(dp!=null && df!=null && dp>0 && df>0){ planDays += dp; factDays += df; }
      }
      const costPct = pctDelta(factCost, planCost);
      const timePct = pctDelta(factDays, planDays);
      try{ if(cCost) dial(cCost, costPct, { title:'Δ себестоимость', valueFmt:(v)=>{if(v==null)return '—'; const r=Math.round(Math.abs(v)*10)/10; return v<0?r+'%':'+'+ r+'%';}, subFmt:(v)=>v==null?'':'факт '+(v<=0?'лучше':'хуже')+' плана' }); }catch(e){}
      try{ if(cTime) dial(cTime, timePct, { title:'Δ срок', valueFmt:(v)=>{if(v==null)return '—'; const r=Math.round(Math.abs(v)*10)/10; return v<0?r+'%':'+'+r+'%';}, subFmt:(v)=>v==null?'':'факт '+(v<=0?'лучше':'хуже')+' плана' }); }catch(e){}
    }


    function norm(s){ return String(s||"").toLowerCase().trim(); }

    function row(w){
      const st=w.work_status||"";
      const color = (settings.status_colors?.work||{})[st] || "#2a6cf1";
      const tender = allTenders.find(t=>t.id===w.tender_id);
      const start = workDate(w.start_in_work_date || w.start_plan || tender?.work_start_plan || "");
      const end = workDate(w.end_fact || w.end_plan || tender?.work_end_plan || "");
      const got = (Number(w.advance_received||0)+Number(w.balance_received||0))||0;
      const left = (w.contract_value||0) ? Math.max(0, Number(w.contract_value||0)-got) : 0;
      const prepCell = isPrepWork(w)
        ? `<div class="pmw-ready" data-readiness="${w.id}" title="Готовность к старту"><span class="pmw-ready-skel">…</span></div>`
        : '';
      return `<tr data-id="${w.id}">
        <td><b>${esc(w.customer_name||tender?.customer_name||"")}</b><div class="help">${esc(w.work_title||tender?.tender_title||"")}</div></td>
        <td><span class="pill" style="border-color:${esc(color)}">${esc(st)}</span>${prepCell}</td>
        <td><div>${esc(start)} → ${esc(end)}</div><div class="help">tender #${w.tender_id}</div></td>
        <td>
          <div><b>${money(w.contract_value)}</b> ₽</div>
          <div class="help">получено: ${money(got)} • должны: ${money(left)}</div>
        </td>
        <td style="white-space:nowrap">
          <button class="btn" style="padding:6px 10px;margin-right:6px" data-act="ask_mimir" title="Спросить Мимира по этой работе">✦ Мимир</button>
          <button class="btn" style="padding:6px 10px" data-act="open">Открыть</button>
        </td>
      </tr>`;
    }

    // ═══ MOBILE_WORK_CARDS ═══
    const _isMob = () => document.body.classList.contains('is-mobile') || window.innerWidth <= 768;

    function workCard(w) {
      const st = w.work_status || '';
      const color = (settings.status_colors?.work||{})[st] || '#2a6cf1';
      const tender = allTenders.find(t => t.id === w.tender_id);
      const start = workDate(w.start_in_work_date || w.start_plan || tender?.work_start_plan || '');
      const end = workDate(w.end_fact || w.end_plan || tender?.work_end_plan || '');
      const got = (Number(w.advance_received||0) + Number(w.balance_received||0)) || 0;
      const contractVal = Number(w.contract_value||0);
      const left = contractVal ? Math.max(0, contractVal - got) : 0;

      // Progress bar
      const pct = contractVal > 0 ? Math.min(100, Math.round((got / contractVal) * 100)) : 0;

      const prepLine = isPrepWork(w)
        ? '<div class="m-wc-readiness" data-readiness="' + w.id + '"><span class="pmw-ready-skel">Готовность…</span></div>'
        : '';
      return '<div class="m-work-card" data-id="' + w.id + '">' +
        '<div class="m-wc-header">' +
          '<div class="m-wc-customer">' + esc(w.customer_name || tender?.customer_name || '—') + '</div>' +
          '<span class="m-wc-status" style="border-color:' + esc(color) + ';color:' + esc(color) + '">' + esc(st) + '</span>' +
        '</div>' +
        prepLine +
        '<div class="m-wc-title">' + esc(w.work_title || tender?.tender_title || '') + '</div>' +
        '<div class="m-wc-dates">' +
          '<span>📅 ' + esc(start) + ' → ' + esc(end) + '</span>' +
        '</div>' +
        '<div class="m-wc-money">' +
          '<div class="m-wc-contract">' +
            '<span class="m-wc-label">Контракт</span>' +
            '<span class="m-wc-val">' + money(contractVal) + '</span>' +
          '</div>' +
          '<div class="m-wc-received">' +
            '<span class="m-wc-label">Получено</span>' +
            '<span class="m-wc-val" style="color:var(--ok-t)">' + money(got) + '</span>' +
          '</div>' +
          '<div class="m-wc-progress-bar">' +
            '<div class="m-wc-progress-fill" style="width:' + pct + '%;background:' + esc(color) + '"></div>' +
          '</div>' +
        '</div>' +
        '<div class="m-wc-footer">' +
          '<span class="m-wc-left">Осталось: ' + money(left) + '</span>' +
          '<button class="btn mini" data-act="ask_mimir" style="border-radius:8px;margin-right:6px">✦ Мимир</button>' +
        '<button class="btn mini" data-act="open">Открыть</button>' +
        '</div>' +
      '</div>';
    }

    function apply(){
      const per = norm(CRSelect.getValue('f_period') || '');
      const q = norm($("#f_q").value);
      const st = CRSelect.getValue('f_status') || '';

      let list = works.filter(w=>{
        const t = allTenders.find(x=>x.id===w.tender_id);
        const period = (t?.period)||"";
        if(per && norm(period)!==per) return false;
        if(st && w.work_status!==st) return false;
        if(q){
          const hay = `${w.customer_name||""} ${w.work_title||""} ${(t?.customer_name||"")} ${(t?.tender_title||"")}`.toLowerCase();
          if(!hay.includes(q)) return false;
        }
        return true;
      });

      list.sort(sortBy(sortKey, sortDir));
      const paged_pmworks = window.AsgardPagination ? AsgardPagination.paginate(list, currentPage, pageSize) : list;
      if (_isMob()) {
        const _tableEl = tb.closest('table');
        if (_tableEl) {
          _tableEl.style.display = 'none';
          let _wc = document.getElementById('m-work-cards');
          if (!_wc) {
            _wc = document.createElement('div');
            _wc.id = 'm-work-cards';
            _wc.className = 'm-work-cards';
            _tableEl.parentNode.insertBefore(_wc, _tableEl);
          }
          _wc.innerHTML = paged_pmworks.map(workCard).join('');
          _wc.querySelectorAll('.m-work-card').forEach(card => {
            card.addEventListener('click', (e) => {
              if (e.target.tagName === 'BUTTON') return;
              openWork(card.dataset.id);
            });
            var _ob = card.querySelector('[data-act="open"]');
            if (_ob) _ob.addEventListener('click', () => openWork(card.dataset.id));
            // «✦ Мимир» вместо модалки разбора (01.12.2026): работа открывает
            // чат с подставленным объектом.
            var _mm = card.querySelector('[data-act="ask_mimir"]');
            if (_mm) _mm.addEventListener('click', (ev) => {
              ev.stopPropagation();
              if (window.AsgardMimirChat && typeof window.AsgardMimirChat.open === 'function') {
                window.AsgardMimirChat.open({ work_id: Number(card.dataset.id) });
              } else {
                toast('Мимир', 'Чат Мимира не загружен — обновите страницу', 'err');
              }
            });
          });
        }
      } else {
        const _tableEl = tb.closest('table');
        if (_tableEl) _tableEl.style.display = '';
        const _wc = document.getElementById('m-work-cards');
        if (_wc) _wc.remove();
        tb.innerHTML = paged_pmworks.map(row).join("");
      }
      if (window.AsgardPagination) {
        let pgEl = document.getElementById("pmworks_pagination");
        if (!pgEl) { pgEl = document.createElement("div"); pgEl.id = "pmworks_pagination"; tb.closest("table").after(pgEl); }
        pgEl.innerHTML = AsgardPagination.renderControls(list.length, currentPage, pageSize);
        AsgardPagination.attachHandlers("pmworks_pagination",
          (p) => { currentPage = p; apply(); },
          (s) => { pageSize = s; currentPage = 1; apply(); }
        );
      }
      cnt.textContent = `Показано: ${list.length} из ${works.length}.`;
      loadReadiness();
    }

    // ─── Индикатор готовности к старту (только для работ в подготовке) ─────────
    let _readinessReq = 0;
    async function loadReadiness(){
      const slots = Array.from(document.querySelectorAll('[data-readiness]'));
      if(!slots.length) return;
      const ids = [...new Set(slots.map(s => s.getAttribute('data-readiness')))];
      const myReq = ++_readinessReq;
      let data = {};
      try{
        const tok = localStorage.getItem('asgard_token') || localStorage.getItem('auth_token');
        const resp = await fetch('/api/work-readiness/summary?ids=' + ids.join(','),
          { headers: { 'Authorization': 'Bearer ' + tok } });
        if(resp.ok) data = await resp.json();
      }catch(e){ /* тихо — индикатор необязателен */ }
      if(myReq !== _readinessReq) return; // устаревший ответ (фильтр сменился)
      for(const slot of slots){
        const id = slot.getAttribute('data-readiness');
        const r = data[id];
        if(!r || !r.in_prep || r.stages_total === 0){ slot.innerHTML = ''; continue; }
        const pct = Math.max(0, Math.min(100, r.overall_percent || 0));
        const col = pct >= 80 ? 'var(--ok-t)' : (pct >= 50 ? 'var(--amber,#e0a500)' : 'var(--err-t)');
        const blk = r.blocker_label ? ('<span class="pmw-ready-blk" title="Тормозит старт">⚠ ' + esc(r.blocker_label) + '</span>') : '';
        slot.innerHTML =
          '<span class="pmw-ready-ring"><canvas width="40" height="40"></canvas></span>' +
          '<span class="pmw-ready-meta">' +
            '<b style="color:' + col + '">' + pct + '%</b>' +
            '<span class="pmw-ready-stages">' + (r.stages_done||0) + '/' + r.stages_total + ' этапов</span>' +
            blk +
          '</span>';
        const cv = slot.querySelector('canvas');
        try{ drawMiniRing(cv, pct); }catch(e){}
      }
    }

    // Маленькое кольцо готовности (40px) — собственная отрисовка, без подписей внутри
    function drawMiniRing(canvas, pct){
      if(!canvas) return;
      const dpr = window.devicePixelRatio || 1;
      const size = 40;
      canvas.width = size * dpr; canvas.height = size * dpr;
      canvas.style.width = size + 'px'; canvas.style.height = size + 'px';
      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr,0,0,dpr,0,0);
      const cx = size/2, cy = size/2, r = 15, lw = 5;
      const s = Math.max(0, Math.min(100, Number(pct)||0));
      ctx.clearRect(0,0,size,size);
      ctx.lineWidth = lw; ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(120,140,180,.25)';
      ctx.beginPath(); ctx.arc(cx,cy,r,0,Math.PI*2); ctx.stroke();
      const color = s >= 80 ? 'rgba(34,197,94,.95)' : s >= 50 ? 'rgba(224,165,0,.95)' : 'rgba(220,38,38,.95)';
      ctx.strokeStyle = color;
      ctx.beginPath(); ctx.arc(cx,cy,r,-Math.PI/2,-Math.PI/2 + (s/100)*Math.PI*2, false); ctx.stroke();
      ctx.fillStyle = color; ctx.font = 'bold 11px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(Math.round(s), cx, cy+1);
    }

    drawKpi();

    // CRSelect init — filters
    const _pOpts = [{ value: '', label: 'Все' }];
    { const _now = new Date(); for(let i=0;i<24;i++){ const d=new Date(_now.getFullYear(),_now.getMonth()-i,1); const val=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`; _pOpts.push({ value: val, label: d.toLocaleDateString('ru-RU',{month:'long',year:'numeric'}) }); } }
    $('#f_period_w')?.appendChild(CRSelect.create({ id: 'f_period', options: _pOpts, value: '', onChange: apply }));
    const _statusFilter = (() => {
      const fromRefs = normalizeStatusList(refs.work_statuses);
      const list = fromRefs.length ? fromRefs.slice() : CANONICAL_WORK_STATUSES.slice();
      for (const s of CANONICAL_WORK_STATUSES) { if (!list.includes(s)) list.push(s); }
      return list;
    })();
    $('#f_status_w')?.appendChild(CRSelect.create({ id: 'f_status', options: [{ value: '', label: 'Все' }, ..._statusFilter.map(s=>({ value: s, label: s }))], onChange: apply }));

    apply();
    let _fqTimer = null;
    $("#f_q").addEventListener("input", () => { clearTimeout(_fqTimer); _fqTimer = setTimeout(apply, 250); });

    $$("[data-sort]").forEach(b=>{
      b.addEventListener("click", ()=>{
        const k=b.getAttribute("data-sort");
        if(sortKey===k) sortDir*=-1; else { sortKey=k; sortDir=1; }
        apply();
      });
    });

    tb.addEventListener("click",(e)=>{
      const tr=e.target.closest("tr[data-id]");
      if(!tr) return;
      const act = e.target.getAttribute("data-act");
      if(act==="open") openWork(Number(tr.getAttribute("data-id")));
      // Ветка auto_estimate удалена (03.12.2026, этап 26): разбор ведётся в
      // чате Мимира, отдельных входов в снятую модалку не осталось.
    });

    $("#btnGantt").addEventListener("click", ()=>openGantt());

    async function openGantt(){
      const defaultStart = (settings.gantt_start_iso||"2026-01-01T00:00:00.000Z").slice(0,10);
      const rows = works.map(w=>{
        const t = allTenders.find(x=>x.id===w.tender_id);
        // FIX (23.06.2026): canonical fallback — start_plan приоритет, не end_plan.
        const start = w.start_plan || w.start_in_work_date || t?.work_start_plan || w.start_fact || w.created_at || "2026-01-01";
        const end = w.end_plan || w.end_date || w.end_fact || t?.work_end_plan || start;
        const label = `${w.customer_name||t?.customer_name||""}`;
        const sub = `${w.work_title||t?.tender_title||""}`;
        return { id:w.id, start, end, label, sub, barText:w.work_status||"" , status:w.work_status||"" };
      });
      const colors = settings.status_colors?.work||{};
      showModal("Гантт • Работы", `${AsgardGantt.navHtml()}<input id="g-from" type="hidden"/><input id="g-to" type="hidden"/><div id="gModal" class="cr-gantt-modal-body"></div>`);
      setTimeout(()=>{
        const fi=document.getElementById('g-from'), ti=document.getElementById('g-to');
        if(!fi) return;
        function render(){
          const f=fi.value, t=ti.value;
          let startIso=f||defaultStart, weeks=60;
          if(f&&t){ const ms=7*864e5; weeks=Math.max(4,Math.ceil((new Date(t)-new Date(f))/ms)+1); }
          document.getElementById('gModal').innerHTML=AsgardGantt.renderBoard({startIso,weeks,rows,getColor:r=>colors[r.status]||"#2a6cf1"});
        }
        AsgardGantt.initNav(fi,ti,render);
      },0);
    }

    async function openWork(id){
      // Авто-восстановление Мимира: если в этой работе идёт/готов просчёт —
      // открыть модалку автоматически (например после перезагрузки страницы).
      if (id && window.mimirRecoverIfRunning) {
        try { window.mimirRecoverIfRunning({ workId: Number(id) }).catch(function(){}); } catch(_){}
      }
      const token = localStorage.getItem('asgard_token') || localStorage.getItem('auth_token') || '';
      const [wLocal, finData] = await Promise.all([
        AsgardDB.get("works", id).catch(() => null),
        fetch('/api/works/' + id + '/financial-summary', {headers: {'Authorization': 'Bearer ' + token}}).then(r => r.ok ? r.json() : null).catch(() => null)
      ]);
      let w = wLocal;
      // Всегда подтягиваем сервер (договор / linked_*), IDB — запасной кэш.
      try {
        const resp = await fetch('/api/works/' + id, { headers: { Authorization: 'Bearer ' + token } });
        const data = await resp.json().catch(() => ({}));
        if (resp.ok) {
          const remote = data.work || data;
          w = w && w.id ? Object.assign({}, w, remote) : remote;
        } else if (!w || !w.id) {
          throw new Error(data.error || data.message || 'HTTP ' + resp.status);
        }
      } catch (e) {
        if (!w || !w.id) {
          toast('Работа', String(e.message || e), 'err');
          return;
        }
      }
      if (!w || !w.id) { toast('Работа', 'Не найдена', 'err'); return; }
      const triggerStatus = String((settings&&settings.work_close_trigger_status)||"Подписание акта");
      const t = w.tender_id ? (await AsgardDB.get("tenders", w.tender_id).catch(() => null)) : null;
      const got = (Number(w.advance_received||0)+Number(w.balance_received||0))||0;
      const left = (w.contract_value||0) ? Math.max(0, Number(w.contract_value||0)-got) : 0;
      // Чистая прибыль из financial-summary (единый источник), fallback на валовую
      const profit = finData?.profit?.net != null ? Math.round(finData.profit.net) : ((w.contract_value!=null && w.cost_fact!=null) ? (Number(w.contract_value)-Number(w.cost_fact)) : null);
      const margin = finData?.profit?.margin;
      // 23.06.2026 BUG-FIX (🟡 R9/S2): мини-Гантт в openWork() использовал старую
      // цепочку без start_plan — у работ из тендера полоса «съезжала» к началу шкалы
      // или скрывалась (start_in_work_date пуст). Канон совпадает с openGantt
      // выше (pm_works.js:984) и AsgardGantt.workStartIso.
      const start = w.start_plan || w.start_in_work_date || w.start_date || w.start_fact || t?.work_start_plan;
      const end = w.end_fact || w.end_plan || t?.work_end_plan || start;
      const duration = (start && end) ? daysBetween(start,end) : null;
      const crew = (finData?.crew?.length) || Number(w.crew_size||0) || 0;
      const profitPerDay = (profit!=null && duration) ? profit/Math.max(1,duration) : null;
      const profitPerManDay = (profit!=null && duration) ? profit/Math.max(1,(crew||1)*duration) : null;

      const stColor = (settings.status_colors?.work||{})[w.work_status] || "#2a6cf1";
      const ganttMini = AsgardGantt.renderMini({
        startIso:(settings.gantt_start_iso||"2026-01-01T00:00:00.000Z").slice(0,10),
        weeks:24,
        barStart:start||"2026-01-01",
        barEnd:end||"2026-01-08",
        barLabel:`${w.work_status||""}`,
        barColor:stColor
      });

      const orphanBanner = (!w.site_id) ? `
        <div id="pmw-orphan-banner" style="background:linear-gradient(90deg,#3a1a1a,#1f1318);border:1px solid #e23a3a55;border-radius:10px;padding:11px 14px;margin:8px 0 12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <span style="font-size:18px">📍</span>
          <div style="flex:1;min-width:200px;font-size:13px">
            <b style="color:#ffb36a">Работа не привязана к месту</b>
            <div style="font-size:11.5px;opacity:.8;margin-top:2px">Без места работа не отображается в командном экране директора. Введите населённый пункт — координаты подтянутся автоматически.</div>
          </div>
          <input id="pmw-attach-place" placeholder="Напр.: Усинск" value="${esc(w.object_name||w.city||t?.tender_region||'')}" style="padding:6px 10px;border:1px solid #3a4f7a;background:#0e1626;color:#e6eef8;border-radius:6px;min-width:160px"/>
          <button id="pmw-attach-btn" style="background:linear-gradient(135deg,#1f6fff,#7a3aff);border:0;color:#fff;border-radius:6px;padding:7px 14px;font-weight:700;cursor:pointer">📍 Привязать</button>
        </div>` : '';
      const html = `
        <div class="cr-f-section"><span class="cr-f-section__icon" style="color:var(--gold)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg></span><span>${esc(w.customer_name||t?.customer_name||"")} · ${esc(w.work_title||t?.tender_title||"")}</span></div>
        ${orphanBanner}
        ${ganttMini}
        <hr class="hr"/>

        <div class="cr-f-section"><span class="cr-f-section__icon" style="color:var(--blue-l)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg></span><span>Статус и сроки</span></div>
        <div class="formrow">
          <div><label>Статус работ</label><div id="w_status_w"></div></div>
          <div><label>Начало работ</label><input type="date" id="w_start" value="${esc(String(w.start_in_work_date||w.start_plan||t?.work_start_plan||"").slice(0,10))}"/></div><!-- 23.06.2026 BUG-FIX (🟡 R4): добавлен fallback на start_plan, иначе у работ из тендера поле было пустым, и РП «по умолчанию» сохранял пустоту, теряя плановую дату -->
          <div><label>Окончание план</label><input type="date" id="w_end_plan" value="${esc(String(w.end_plan||t?.work_end_plan||"").slice(0,10))}"/></div>
          <div><label>Окончание факт</label><input type="date" id="w_end_fact" value="${esc(String(w.end_fact||"").slice(0,10))}"/></div>
          <div style="grid-column:1/-1">
            <label>📍 Объект / населённый пункт <span style="color:#e23a3a">*</span></label>
            <input id="w_place" required value="${esc(w.object_name||w.city||t?.tender_region||"")}" placeholder="Напр.: Усинск / Астрахань, АГПЗ — координаты для карты подтянутся сами" style="${(!w.site_id && !(w.object_name||w.city||t?.tender_region))?'border-color:#e23a3a;background:#2a1414':''}"/>
            <div style="font-size:11px;opacity:.7;margin-top:4px;color:${(!w.site_id)?'#e0a000':'#9fb0c4'}">${(!w.site_id)?'⚠ Работа не привязана к карте — заполните место, чтобы она появилась в командном экране директора':'Без места работа не появится на карте директора — обязательное поле'}</div>
          </div>
        </div>

        <div class="cr-f-section"><span class="cr-f-section__icon" style="color:var(--gold)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 1v22M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg></span><span>Финансы</span></div>
        <div class="formrow">
          <div style="grid-column:1/-1">
            <label>Договор из реестра</label>
            <div id="w_contract_box" style="display:flex;flex-direction:column;gap:6px">
              <div id="w_contract_current" style="font-size:13px;line-height:1.4;color:var(--t2)">Загрузка…</div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                <input id="w_contract_q" placeholder="Поиск: № договора или контрагент" style="flex:1;min-width:180px"/>
                <button type="button" class="btn ghost mini" id="w_contract_search">Найти</button>
                <button type="button" class="btn ghost mini" id="w_contract_clear" title="Отвязать">Отвязать</button>
              </div>
              <div id="w_contract_results" style="display:none;max-height:160px;overflow:auto;border:1px solid var(--line,rgba(255,255,255,.12));border-radius:8px;padding:4px"></div>
              <input type="hidden" id="w_contract_id" value="${esc(w.contract_id!=null?String(w.contract_id):'')}"/>
            </div>
            <div style="font-size:11px;opacity:.75;margin-top:4px">Рамочный договор можно привязать к нескольким работам. Отсрочка для графика — из договора.</div>
          </div>
          <div><label>Стоимость договора (с НДС)</label><input id="w_value" value="${esc(w.contract_value!=null?String(w.contract_value):"")}" placeholder="руб."/><div id="w_value_hint" style="font-size:11px;opacity:.7;margin-top:3px"></div></div>
          <div><label>НДС договора, %</label><input id="w_vat_pct" type="number" min="0" max="99" step="1" value="${esc(String(w.vat_pct!=null?w.vat_pct:20))}" placeholder="20"/></div>
          <div><label>Аванс %</label><input id="w_adv_pct" value="${esc(w.advance_pct!=null?String(w.advance_pct):"30")}" placeholder="30"/></div>
          <div><label>Аванс получено</label><input id="w_adv_got" value="${esc(w.advance_received!=null?String(w.advance_received):"0")}" placeholder="руб."/></div>
          <div><label>Дата аванса факт</label><input type="date" id="w_adv_date" value="${esc(String(w.advance_date_fact||"").slice(0,10))}"/></div>
          <div><label>Остаток получено</label><input id="w_bal_got" value="${esc(w.balance_received!=null?String(w.balance_received):"0")}" placeholder="руб."/></div>
          <div><label>Дата оплаты остатка</label><input type="date" id="w_pay_date" value="${esc(String(w.payment_date_fact||"").slice(0,10))}"/></div>
          <div><label>Дата акта факт</label><input type="date" id="w_act_date" value="${esc(String(w.act_signed_date_fact||"").slice(0,10))}"/></div>
          <div><label>Отсрочка, раб.дни <span style="opacity:.6;font-weight:400">(если нет в договоре)</span></label><input id="w_delay" value="${esc(w.delay_workdays!=null?String(w.delay_workdays):"5")}" placeholder="5"/></div>
          <div style="grid-column:1/-1"><button type="button" class="btn ghost mini" id="w_sync_inflow">Обновить из счетов/актов</button></div>
        </div>

        <!-- V587: доп. соглашения к работе (цены, НДС) -->
        <div class="cr-f-section" id="w_addenda_section"><span class="cr-f-section__icon" style="color:var(--blue-l)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></span><span>Доп. соглашения</span></div>
        <div id="w_addenda_box" style="margin-bottom:12px">
          <div id="w_addenda_summary" style="display:grid;grid-template-columns:repeat(3,minmax(120px,1fr));gap:8px;margin:0 0 10px"></div>
          <div id="w_addenda_list" style="font-size:12px;color:var(--t2)">Загрузка…</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;align-items:center">
            <button type="button" class="btn ghost mini" id="w_addendum_add">＋ Создать ДС</button>
            <span style="font-size:11px;opacity:.7">ДС — отдельная работа-аддендум со своей суммой и НДС; цена работы в КП/актах — с НДС.</span>
          </div>
        </div>

        <div class="cr-f-section" id="w_receipt_plans_section"><span class="cr-f-section__icon" style="color:var(--amber,#c90)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19V5"/><path d="M4 19h16"/><path d="M8 15l3-6 3 3 4-7"/></svg></span><span>План поступлений</span></div>
        <div id="w_receipt_plans_box" style="margin-bottom:12px">
          <div id="w_receipt_summary" style="display:grid;grid-template-columns:repeat(4,minmax(120px,1fr));gap:8px;margin:0 0 10px"></div>
          <div style="font-size:12px;color:var(--t2);margin:0 0 8px;line-height:1.4">
            Суммы этапов — <b>С НДС</b> (деньги, которые придут на счёт). НДС этапа по умолчанию = НДС работы, можно задать свой (0 = без НДС). Этапы уходят на график директора как <b>плановые</b>; отметьте оплату этапа — сумма попадёт в «Получено».
          </div>
          <div id="w_receipt_plans_warn" style="display:none;font-size:12px;color:var(--amber,#c90);margin:0 0 8px"></div>
          <table class="tbl" id="w_receipt_plans_tbl" style="width:100%;font-size:12px">
            <thead><tr>
              <th style="width:34px">№</th>
              <th>Название</th>
              <th style="width:120px">Сумма, ₽ (с НДС)</th>
              <th style="width:74px">НДС, %</th>
              <th style="width:130px">Срок оплаты</th>
              <th style="width:110px">Получено, ₽</th>
              <th style="width:96px">Статус</th>
              <th style="width:100px"></th>
            </tr></thead>
            <tbody id="w_receipt_plans_body"></tbody>
          </table>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;align-items:center">
            <button type="button" class="btn ghost mini" id="w_receipt_plan_add">+ Этап</button>
            <button type="button" class="btn primary mini" id="w_receipt_plan_save">Сохранить план</button>
            <span id="w_receipt_plans_sum" style="font-size:12px;color:var(--t2)"></span>
          </div>
        </div>

        <div class="cr-f-section" id="w_cost_section"><span class="cr-f-section__icon" style="color:var(--ok-t)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg></span><span>Себестоимость</span></div>
        <div class="formrow" id="w_cost_formrow">
          <div><label>План себестоимость</label><input id="w_cost_plan" value="${esc(w.cost_plan!=null?String(w.cost_plan):"")}" placeholder="руб."/></div>
          <div><label>Факт себестоимость</label><div style="display:flex;gap:4px"><input id="w_cost_fact" value="${esc(w.cost_fact!=null?String(w.cost_fact):"")}" placeholder="руб." style="flex:1"/><button type="button" class="btn ghost" id="btnAutoCalcCost" title="Авторасчёт: расходы + налоги" style="font-size:11px;padding:4px 8px;white-space:nowrap">⚡ Авто</button></div></div>
          <div><label>Численность (чел-дни)</label><input id="w_crew" value="${esc(w.crew_size!=null?String(w.crew_size):"")}" placeholder="10"/></div>
          <div style="grid-column:1/-1"><label>Комментарий</label><input id="w_comment" value="${esc(w.comment||"")}" placeholder="важные заметки"/></div>
        </div>

        <hr class="hr"/>
        <div style="display:flex; gap:8px; align-items:center; margin-bottom:16px">
          <button class="btn primary" id="btnNewStaffRequest">📨 Запросить рабочих</button>
          <button class="btn ghost" id="btnViewStaffRequests">📋 Мои заявки</button>
        </div>

        <hr class="hr"/>
        <div class="kpi" style="grid-template-columns:repeat(5,minmax(130px,1fr))">
          <div class="k"><div class="t">Получено</div><div class="v">${money(got)}</div><div class="s">Аванс + остаток</div></div>
          <div class="k"><div class="t">Должны</div><div class="v">${money(left)}</div><div class="s">Остаток к оплате</div></div>
          <div class="k"><div class="t">Прибыль</div><div class="v" style="color:${profit!=null?(profit>=0?'var(--ok-t)':'var(--err-t)'):''}">${profit==null?"—":money(Math.round(profit))}</div><div class="s">${margin!=null?'чистая · маржа '+margin+'%':'чистая прибыль'}</div></div>
          <div class="k"><div class="t">₽/день</div><div class="v">${profitPerDay==null?"—":money(Math.round(profitPerDay))}</div><div class="s">по длительности</div></div>
          <div class="k"><div class="t">₽/чел‑день</div><div class="v">${profitPerManDay==null?"—":money(Math.round(profitPerManDay))}</div><div class="s">по людям×дни</div></div>
        </div>

        <hr class="hr"/>
        <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center">
          ${(user.role==="PM" && canRunCloseout(w, triggerStatus)) ? `<button class="btn danger" id="btnCloseout">Работы завершены</button>` : ``}
          ${(user.role==="PM" && TERMINAL_RATE_STATUSES.includes(String(w.work_status||''))) ? `<button class="btn ghost" id="btnRateCrew">Оценить бригаду</button>` : ``}
          <button class="btn primary" id="btnSaveWork">Сохранить</button>
          <button class="btn ghost" id="btnActions">⚡ Действия</button>
          ${(['Подписание акта','Завершена','Закрыта','Сдана','Работы сдали','Закрыт'].includes(String(w.work_status||'')) || isLegacyDoneStatus(w.work_status)) ? `<button class="btn" id="btnSaveActuals" style="background:linear-gradient(135deg,#1f6fff,#7a3aff);color:#fff;border:0">📊 Внести факт для обучения Мимира</button>` : ``}
        </div>
      `;

      showModal({ title: `Работа #${w.id}`, html, icon: '🏗', subtitle: `${w.customer_name||''} · ${w.work_status||''}` });

      // ─── Привязка работы-сироты к месту (баннер сверху, только если w.site_id IS NULL) ───
      const _attachBtn = document.getElementById('pmw-attach-btn');
      if (_attachBtn) {
        _attachBtn.addEventListener('click', async ()=>{
          const inp = document.getElementById('pmw-attach-place');
          const place = String((inp&&inp.value)||'').trim();
          if (!place) { toast('Привязка','Введите название места','err'); inp&&inp.focus(); return; }
          _attachBtn.disabled = true; _attachBtn.textContent = '…';
          try {
            const resp = await fetch('/api/works/'+w.id+'/attach-place', {
              method:'POST',
              headers:{ 'Content-Type':'application/json', 'Authorization':'Bearer '+(localStorage.getItem('asgard_token')||localStorage.getItem('auth_token')) },
              body: JSON.stringify({ place })
            });
            const data = await resp.json().catch(()=>({}));
            if (!resp.ok) throw new Error(data.error || ('HTTP '+resp.status));
            toast('Привязка','✅ '+(data.message||'Готово'),'ok');
            // обновим локально, скроем баннер, синхронизируем поле формы
            w.site_id = data.site_id;
            const banner = document.getElementById('pmw-orphan-banner');
            if (banner) banner.remove();
            const pl = document.getElementById('w_place');
            if (pl) { pl.value = place; pl.style.borderColor = ''; pl.style.background = ''; }
          } catch (err) {
            toast('Привязка', String(err.message||err), 'err');
            _attachBtn.disabled = false; _attachBtn.textContent = '📍 Привязать';
          }
        });
      }

      const _curWorkStatus = w.work_status || '';
      const _workStatusOpts = workStatusSelectOptions(refs, _curWorkStatus, user.role);
      CRSelect.destroy('w_status');
      $('#w_status_w')?.appendChild(CRSelect.create({ id: 'w_status', options: _workStatusOpts.map(s=>({ value: s, label: s })), value: _curWorkStatus, dropdownClass: 'z-modal' }));

      // Авторасчёт себестоимости из financial-summary
      const _btnAutoCalc = document.getElementById('btnAutoCalcCost');
      if (_btnAutoCalc && finData?.expenses) {
        _btnAutoCalc.addEventListener('click', () => {
          const val = Math.round(finData.expenses.total_with_tax);
          document.getElementById('w_cost_fact').value = val;
          toast('Себестоимость', 'Расходы ' + money(finData.expenses.total) + ' + налоги ' + money(finData.taxes.burden) + ' = ' + money(val), 'ok');
        });
      } else if (_btnAutoCalc) {
        _btnAutoCalc.disabled = true;
        _btnAutoCalc.title = 'Нет данных расходов';
      }

      // вахта (UI)
      try{
        const cb = document.getElementById("sr_is_vachta");
        const rd = document.getElementById("sr_rotation_days");
        if(cb) cb.checked = !!w.is_vachta;
        if(rd) rd.value = w.rotation_days ? String(w.rotation_days) : "";
      }catch(_){ }

      const btnCloseout = $("#btnCloseout");
      if(btnCloseout){
        btnCloseout.addEventListener("click", ()=>closeoutWizard({
          work: w,
          pmUser: user,
          triggerStatus,
          onDone: async ()=>{
            await render({layout,title});
            openWork(id);
          }
        }));
      }
      const btnRateCrew = $("#btnRateCrew");
      if(btnRateCrew){
        btnRateCrew.addEventListener("click", async ()=>{
          const ok = await collectCloseoutRatings({work:w, pmUser:user});
          if(ok) toast('Оценки', 'Сохранено', 'ok');
        });
      }

      // btnFullGantt moved to popup-grid menu

      // ===== «📊 Внести факт для обучения Мимира» — feedback-loop в базу эталонов =====
      const btnSaveActuals = $("#btnSaveActuals");
      if (btnSaveActuals) {
        btnSaveActuals.addEventListener("click", () => openSaveActualsModal(w, user));
      }

      // ===== Popup-grid menu: "Действия" =====
      const btnActions = $("#btnActions");
      if(btnActions){
        btnActions.addEventListener("click", ()=>{
          const actions = [];

          // ─── Осмотр объекта ───
          if(window.AsgardSiteInspection){
            const siBtn = AsgardSiteInspection.getInspectionButtonState(w, user);
            actions.push({
              icon: '🔍', label: siBtn.label || 'Осмотр объекта',
              desc: siBtn.desc || 'Заявка на осмотр объекта',
              onClick: () => siBtn.onClick ? siBtn.onClick() : AsgardSiteInspection.openInspectionModal(w, user)
            });
          }

          // ─── Финансы ───
          actions.push({ section: 'Финансы' });
          actions.push({
            icon: '📈', label: 'Фин. отчёт',
            desc: 'Полная финансовая картина: НДС, налоги, прибыль',
            onClick: () => { location.hash = '#/work-report?id=' + w.id; }
          });
          actions.push({
            icon: '💰', label: 'Расходы',
            desc: 'Управление расходами по работе',
            onClick: () => {
              if(window.AsgardWorkExpenses && AsgardWorkExpenses.openExpensesModal){
                AsgardWorkExpenses.openExpensesModal(w, user);
              } else {
                toast("Расходы", "Модуль расходов не загружен", "err");
              }
            }
          });
          if (window.openExpenseChat && (user.role === 'PM' || user.role === 'HEAD_PM')) {
            actions.push({
              icon: '🧾', label: 'Кошелёк проекта',
              desc: 'Чеки, фото, AI-распознавание → расходы',
              onClick: () => { AsgardUI.hideModal(); window.openExpenseChat(w.id); }
            });
          }
          actions.push({
            icon: '📊', label: 'Ведомость',
            desc: 'Расчётная ведомость работников',
            onClick: () => {
              hideModal();
              location.hash = '#/payroll-sheet?work_id=' + w.id;
            }
          });
          actions.push({
            icon: '💰', label: 'Выставить счёт',
            desc: 'Счёт на оплату по работе',
            onClick: () => {
              if(window.AsgardWorkDocuments && AsgardWorkDocuments.openInvoiceModal){
                AsgardWorkDocuments.openInvoiceModal(w, user);
              } else {
                toast("Счёт", "Модуль документов не загружен", "err");
              }
            }
          });
          actions.push({
            icon: '📋', label: 'Оформить акт',
            desc: 'Акт выполненных работ',
            onClick: () => {
              if(window.AsgardWorkDocuments && AsgardWorkDocuments.openActModal){
                AsgardWorkDocuments.openActModal(w, user);
              } else {
                toast("Акт", "Модуль документов не загружен", "err");
              }
            }
          });

          // ─── Планирование ───
          actions.push({ section: 'Планирование' });
          actions.push({
            icon: '📅', label: 'Гантт',
            desc: 'Диаграмма Гантта по работе',
            onClick: () => openGantt()
          });
          actions.push({
            icon: '📋', label: 'История',
            desc: 'Аудит-лог изменений',
            onClick: async () => {
              const logs = (await AsgardDB.all("audit_log"))
                .filter(l=>l.entity_type==="work" && l.entity_id===w.id)
                .sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
              const rows = logs.map(l=>`
                <div class="pill"><div class="who"><b>${esc(l.action)}</b> — ${esc(AsgardUI.formatDateTime(l.created_at))}</div><div class="role">${esc(l.actor_user_id)}</div></div>
                <div class="help" style="margin:6px 0 10px">${esc(l.payload_json||"")}</div>
              `).join("");
              showModal("История (work)", rows || `<div class="help">Пусто.</div>`);
            }
          });


          // ─── Полевой модуль ───
          actions.push({ section: 'Полевой модуль' });
          actions.push({
            icon: '⚔️', label: 'Полевой модуль',
            desc: 'Бригада, логистика, дашборд, табель',
            onClick: () => {
              if(window.AsgardFieldTab && AsgardFieldTab.openFieldModal){
                AsgardFieldTab.openFieldModal(w, user);
              } else {
                toast("Field", "Модуль не загружен", "err");
              }
            }
          });

          // ─── Оборудование (FaceKit Premium) ───
          actions.push({ section: 'Оборудование' });
          actions.push({
            icon: '🧰', label: 'Оборудование на работу',
            desc: 'Назначить/просмотреть оборудование',
            onClick: () => {
              if(window.WH2Equipment && WH2Equipment.openWorkEquipmentModal){
                WH2Equipment.openWorkEquipmentModal(w, user);
              } else if(window.AsgardEquipment && AsgardEquipment.openWorkEquipmentModal){
                AsgardEquipment.openWorkEquipmentModal(w, user);
              } else {
                toast("Оборудование", "Модуль склада не загружен", "err");
              }
            }
          });

          // ─── Закупки (доступно весь срок работы, не только при закрытии) ───
          if(user.role==="PM" || user.role==="HEAD_PM"){
            actions.push({ section: 'Закупки' });
            actions.push({ icon: '🛒', label: 'Закупки', desc: 'Заявки на закупку по работе', onClick: () => openProcurementForWork(w, user) });
          }

          // ─── Переписка ───
          actions.push({ section: 'Переписка' });
          actions.push({
            icon: '📜',
            label: 'Официальная переписка',
            desc: 'Письма по работе/контрагенту',
            badge: 'NEW',
            badgeType: 'new',
            onClick: () => {
              location.hash = `#/correspondence?parent_entity_type=work&parent_entity_id=${w.id}`;
            }
          });

          // ─── Завершение ───
          if(user.role==="PM" && canRunCloseout(w, triggerStatus)){
            actions.push('---');
            actions.push({ icon: '📦', label: 'Склад', desc: 'Бронирование оборудования', onClick: () => openEquipmentForWork(w, user) });
            actions.push({ icon: '🏗️', label: 'Сбор', desc: 'Мобилизация / демобилизация', onClick: () => openAssemblyForWork(w, user) });
            actions.push({
              icon: '✅', label: 'Работы завершены',
              desc: 'Завершить и закрыть работу',
              variant: 'danger',
              onClick: () => closeoutWizard({
                work: w,
                pmUser: user,
                triggerStatus,
                onDone: async ()=>{
                  await render({layout,title});
                  openWork(w.id);
                }
              })
            });
          }
          if(user.role==="PM" && TERMINAL_RATE_STATUSES.includes(String(w.work_status||''))){
            actions.push({
              icon: '⭐', label: 'Оценить бригаду',
              desc: 'Оценки сотрудников и заказчика без смены статуса',
              onClick: async () => {
                const ok = await collectCloseoutRatings({work:w, pmUser:user});
                if(ok) toast('Оценки', 'Сохранено', 'ok');
              }
            });
          }

          if(window.AsgardActionMenu){
            AsgardActionMenu.show({
              title: `Действия: ${esc(w.work_title || 'Работа #' + w.id)}`,
              actions
            });
          } else {
            toast("Действия", "Модуль меню не загружен", "err");
          }
        });
      }

      // Кнопка "Расходы" — открывает модуль расходов Stage 13
      // btnExpenses moved to popup-grid menu

      // Кнопка "Ведомость" — переход в модуль расчётов
      // btnPayroll moved to popup-grid menu

      // btnHistory moved to popup-grid menu

      // ===== Staff request flow (Stage 6) =====
      async function getStaffReq(){
        const reqs = await AsgardDB.all("staff_requests");
        return (reqs||[]).find(r=>Number(r.work_id||0)===Number(w.id));
      }
      async function openStaffReqModal(){
        const req = await getStaffReq();
        if(!req){ toast("Персонал","Заявка не найдена","err"); return; }
        const emps = await AsgardDB.all("employees");
        const byId = new Map((emps||[]).map(e=>[e.id,e]));
        const isVachta = !!req.is_vachta;
        let idsA = safeJson(req.proposed_staff_ids_a_json, []);
        let idsB = safeJson(req.proposed_staff_ids_b_json, []);
        let ids = safeJson(req.proposed_staff_ids_json, []);
        if (!Array.isArray(idsA)) idsA = [];
        if (!Array.isArray(idsB)) idsB = [];
        if (!Array.isArray(ids)) ids = [];
        const listA = idsA.map(id=>byId.get(id)).filter(Boolean);
        const listB = idsB.map(id=>byId.get(id)).filter(Boolean);
        const list = ids.map(id=>byId.get(id)).filter(Boolean);

        // replacements
        let reps = [];
        try{ reps = await AsgardDB.byIndex("staff_replacements","staff_request_id", req.id); }catch(_){ reps = []; }
        reps = (reps||[]).sort((a,b)=>String(b.created_at||"").localeCompare(String(a.created_at||"")));
        const repHtml = reps.length ? `
          <div class="help" style="margin-top:10px"><b>Замены</b></div>
          ${reps.map(rp=>{
            const oldE = byId.get(Number(rp.old_employee_id));
            const newE = byId.get(Number(rp.new_employee_id));
            const crew = rp.crew ? ` (вахта ${esc(String(rp.crew))})` : "";
            const st = esc(String(rp.status||"sent"));
            const btn = (String(rp.status||"")==="sent") ? `<button class="btn" style="padding:6px 10px" data-act="repAccept" data-id="${rp.id}">Принять замену</button>` : ``;
            return `<div class="pill" style="justify-content:space-between; gap:10px">
              <div><div class="who"><b>${esc(oldE?oldE.fio:"—")}</b> → <b>${esc(newE?newE.fio:"—")}</b>${crew}</div>
              <div class="role">статус: ${st}${rp.comment?" • "+esc(rp.comment):""}</div></div>
              ${btn}
            </div>`;
          }).join("")}
        ` : ``;
        const html2 = `
          <div class="pill"><div class="who"><b>Статус</b></div><div class="role">${esc(req.status||"sent")}</div></div>
          <div class="help" style="margin-top:10px"><b>Комментарий HR</b>: ${esc(req.hr_comment||"—")}</div>
          ${isVachta ? `
            <div class="help" style="margin-top:10px"><b>Вахта</b>: срок ротации ${esc(String(req.rotation_days||""))} дн.</div>
            <div class="help" style="margin-top:10px"><b>Бригада А</b> (${listA.length}):</div>
            <div style="margin-top:8px">${listA.length ? listA.map(e=>`<div class="pill"><div class="who"><b>${esc(e.fio||"")}</b></div><div class="role">${esc(e.role_tag||"")}${e.city?" • "+esc(e.city):""}</div></div>`).join("") : `<div class="help">Пока не выбрано.</div>`}</div>
            <div class="help" style="margin-top:10px"><b>Бригада Б</b> (${listB.length}):</div>
            <div style="margin-top:8px">${listB.length ? listB.map(e=>`<div class="pill"><div class="who"><b>${esc(e.fio||"")}</b></div><div class="role">${esc(e.role_tag||"")}${e.city?" • "+esc(e.city):""}</div></div>`).join("") : `<div class="help">Пока не выбрано.</div>`}</div>
          ` : `
            <div class="help" style="margin-top:10px"><b>Выбранные рабочие</b> (${list.length}):</div>
            <div style="margin-top:8px">${list.length ? list.map(e=>`<div class="pill"><div class="who"><b>${esc(e.fio||"")}</b></div><div class="role">${esc(e.role_tag||"")}${e.city?" • "+esc(e.city):""}</div></div>`).join("") : `<div class="help">Пока не выбрано.</div>`}</div>
          `}

          ${repHtml}
          
          <hr class="hr"/>
          <div class="help"><b>Вопрос/чат с HR</b></div>
          <div id="sr_chat" style="margin-top:8px"></div>
          <div class="row" style="gap:10px; align-items:flex-end; margin-top:10px">
            <div style="flex:1">
              <label>Сообщение</label>
              <textarea id="sr_msg" rows="3" placeholder="Задайте вопрос HR (отказ невозможен)"></textarea>
            </div>
            <button class="btn" id="btnSendSrMsg" style="padding:8px 12px">Отправить</button>
          </div>

          <div class="help" style="margin-top:12px">Автобронь попадёт в «График Дружины • Рабочие» после согласования.</div>
        `;
        showModal("Заявка HR (персонал)", `<div style="max-height:78vh; overflow:auto">${html2}</div>`);

        // accept replacement
        async function acceptReplacement(repId){
          const rp = await AsgardDB.get("staff_replacements", Number(repId));
          if(!rp || String(rp.status||"")!=="sent"){ toast("Замена","Нет актуального запроса","err"); return; }
          const dates = safeJson(rp.dates_json, []);
          if(!Array.isArray(dates) || !dates.length){ toast("Замена","Период не задан","err"); return; }
          const oldId = Number(rp.old_employee_id);
          const newId = Number(rp.new_employee_id);
          // снять бронь старого
          const plans = await AsgardDB.byIndex("employee_plan","employee_id", oldId);
          for(const p of (plans||[])){
            if(Number(p.work_id||0)===Number(w.id) && dates.includes(String(p.date||"")) && String(p.kind||"")==="work"){
              await AsgardDB.del("employee_plan", p.id);
            }
          }
          // поставить бронь новому
          for(const dt of dates){
            await AsgardDB.add("employee_plan", { employee_id:newId, date:dt, kind:"work", work_id:w.id, staff_request_id:req.id, created_by:user.id, created_at: isoNow(), note: rp.crew ? ("вахта "+rp.crew) : ("замена") });
          }
          // обновить списки в staff_request
          let a = safeJson(req.approved_staff_ids_a_json, []);
          let b = safeJson(req.approved_staff_ids_b_json, []);
          let all = safeJson(req.approved_staff_ids_json, []);
          if (!Array.isArray(a)) a = [];
          if (!Array.isArray(b)) b = [];
          if (!Array.isArray(all)) all = [];
          function repl(arr){
            return arr.map(x=>Number(x)).filter(x=>x!==oldId);
          }
          let a2=repl(a), b2=repl(b), all2=repl(all);
          if(req.is_vachta){
            if(rp.crew==="A") a2.push(newId);
            else if(rp.crew==="B") b2.push(newId);
            // union
            all2 = Array.from(new Set([...(a2||[]),...(b2||[])]));
            req.approved_staff_ids_a_json = JSON.stringify(a2);
            req.approved_staff_ids_b_json = JSON.stringify(b2);
            req.approved_staff_ids_json = JSON.stringify(all2);
          }else{
            all2.push(newId);
            req.approved_staff_ids_json = JSON.stringify(Array.from(new Set(all2)));
          }
          req.updated_at = isoNow();
          await AsgardDB.put("staff_requests", req);

          rp.status = "approved";
          rp.approved_by = user.id;
          rp.approved_at = isoNow();
          await AsgardDB.put("staff_replacements", rp);
          await audit(user.id, "staff_replacement", rp.id, "approve", { old:oldId, nw:newId, work_id:w.id });
          // notify HR
          const usersAll = await AsgardDB.all("users");
          const hrs = (usersAll||[]).filter(u=>u.role==="HR" || (Array.isArray(u.roles)&&u.roles.includes("HR")));
          for(const h of hrs){ await notify(h.id, "Замена согласована", `${w.customer_name||""} — ${w.work_title||""}`, "#/hr-requests"); }
          toast("Замена","Согласовано");
          openStaffReqModal();
        }

        $$('[data-act="repAccept"]').forEach(b=>{
          b.addEventListener('click', ()=>acceptReplacement(Number(b.getAttribute('data-id'))));
        });

        // render chat
        async function renderChat(){
          let msgs = [];
          try{ msgs = await AsgardDB.byIndex("staff_request_messages","staff_request_id", req.id); }catch(e){ msgs=[]; }
          msgs = (msgs||[]).sort((a,b)=>String(a.created_at||"").localeCompare(String(b.created_at||"")));
          const usersAll = await AsgardDB.all("users");
          const uById = new Map((usersAll||[]).map(u=>[u.id,u]));
          const box = document.getElementById("sr_chat");
          if(!box) return;
          if(!msgs.length){ box.innerHTML = `<div class="help">Сообщений нет.</div>`; return; }
          box.innerHTML = msgs.map(m=>{
            const u = uById.get(m.author_user_id)||{};
            const who = esc(u.name||("user#"+m.author_user_id));
            const dt = m.created_at ? AsgardUI.formatDateTime(m.created_at) : "";
            return `<div class="pill"><div class="who"><b>${who}</b> • ${esc(dt)}</div><div class="role">${esc(m.text||"")}</div></div>`;
          }).join("");
        }
        await renderChat();

        const btnSend = document.getElementById("btnSendSrMsg");
        if(btnSend){
          btnSend.addEventListener("click", async ()=>{
            const ta = document.getElementById("sr_msg");
            const text = String(ta && ta.value || "").trim();
            if(!text){ toast("Чат","Введите сообщение","err"); return; }
            const msg = { staff_request_id:req.id, author_user_id:user.id, text, created_at: isoNow() };
            const mid = await AsgardDB.add("staff_request_messages", msg);
            await audit(user.id, "staff_request_message", mid, "create", { staff_request_id:req.id });
            // notify HR (all HR roles)
            const usersAll = await AsgardDB.all("users");
            const hrs = (usersAll||[]).filter(u=>u.role==="HR" || (Array.isArray(u.roles)&&u.roles.includes("HR")));
            for(const h of hrs){
              await notify(h.id, "Вопрос по персоналу", `${w.customer_name||""} — ${w.work_title||""}`, "#/hr-requests");
            }
            try{ ta.value=""; }catch(_){}
            await renderChat();
            toast("Чат","Отправлено");
          });
        }
      }

      // Новые кнопки персонала — переход на страницу заявок HR v2
      const btnNewStaffRequest = document.getElementById("btnNewStaffRequest");
      const btnViewStaffRequests = document.getElementById("btnViewStaffRequests");
      if(btnNewStaffRequest) btnNewStaffRequest.addEventListener("click", ()=>{
        location.hash = `#/hr-requests?create=1&work_id=${w.id}`;
      });
      if(btnViewStaffRequests) btnViewStaffRequests.addEventListener("click", ()=>{
        location.hash = `#/hr-requests?work_id=${w.id}`;
      });

      // V559: привязка договора (1 договор → N работ, в т.ч. рамочный)
      (function bindWorkContractPicker() {
        const curEl = document.getElementById('w_contract_current');
        const hid = document.getElementById('w_contract_id');
        const qEl = document.getElementById('w_contract_q');
        const resEl = document.getElementById('w_contract_results');
        if (!curEl || !hid) return;

        function dayTypeLabel(t) {
          if (t === 'work') return 'р.д.';
          if (t === 'banking') return 'банк.д.';
          return 'к.д.';
        }
        function renderCurrent(meta) {
          if (!meta || !meta.id) {
            curEl.innerHTML = '<span style="color:var(--t3)">Не привязан — срок в графике из «Отсрочка, раб.дни» или 30 к.д.</span>';
            return;
          }
          const fw = meta.is_framework ? ' · <b>рамочный</b>' : '';
          const pp = meta.postpay_days != null
            ? (' · отсрочка <b>' + esc(String(meta.postpay_days)) + ' ' + dayTypeLabel(meta.postpay_day_type) + '</b>')
            : ' · <span style="color:var(--amber,#c90)">отсрочка в договоре не задана</span>';
          const vat = meta.vat_pct != null ? (' · НДС <b>' + esc(String(meta.vat_pct)) + '%</b>') : '';
          curEl.innerHTML = '№ <b>' + esc(meta.number || ('#' + meta.id)) + '</b>'
            + fw + pp + vat
            + (meta.customer_name ? (' · ' + esc(meta.customer_name)) : '')
            + ' <a href="#/contracts?id=' + encodeURIComponent(meta.id) + '" style="margin-left:6px">открыть</a>';
        }
        function setContract(meta) {
          w.contract_id = meta && meta.id ? Number(meta.id) : null;
          w.linked_contract_id = w.contract_id;
          w.linked_contract_number = meta && meta.number || null;
          w.linked_contract_postpay_days = meta && meta.postpay_days != null ? meta.postpay_days : null;
          w.linked_contract_postpay_day_type = meta && meta.postpay_day_type || null;
          w.linked_contract_is_framework = !!(meta && meta.is_framework);
          w.linked_contract_customer_name = meta && (meta.customer_name || meta.counterparty_name) || null;
          w.linked_contract_vat_pct = meta && meta.vat_pct != null ? meta.vat_pct : null;
          hid.value = w.contract_id != null ? String(w.contract_id) : '';
          renderCurrent(meta && meta.id ? {
            id: w.contract_id,
            number: w.linked_contract_number,
            postpay_days: w.linked_contract_postpay_days,
            postpay_day_type: w.linked_contract_postpay_day_type,
            is_framework: w.linked_contract_is_framework,
            customer_name: w.linked_contract_customer_name,
            vat_pct: w.linked_contract_vat_pct
          } : null);
          if (resEl) { resEl.style.display = 'none'; resEl.innerHTML = ''; }
        }

        // Старт: поля с GET /api/works/:id
        if (w.contract_id || w.linked_contract_id) {
          setContract({
            id: w.contract_id || w.linked_contract_id,
            number: w.linked_contract_number,
            postpay_days: w.linked_contract_postpay_days,
            postpay_day_type: w.linked_contract_postpay_day_type,
            is_framework: w.linked_contract_is_framework,
            customer_name: w.linked_contract_customer_name,
            vat_pct: w.linked_contract_vat_pct
          });
        } else {
          renderCurrent(null);
        }

        async function searchContracts() {
          const q = (qEl && qEl.value || '').trim();
          if (!q) { toast('Договор', 'Введите номер или название', 'err'); return; }
          resEl.style.display = 'block';
          resEl.innerHTML = '<div style="padding:8px;font-size:12px;color:var(--t3)">Ищем…</div>';
          try {
            const r = await fetch('/api/contracts?search=' + encodeURIComponent(q) + '&kind=contract', {
              headers: { Authorization: 'Bearer ' + token }
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
            const items = (data.items || data.contracts || data.rows || []).filter((x) => x.kind !== 'obs');
            if (!items.length) {
              resEl.innerHTML = '<div style="padding:8px;font-size:12px;color:var(--t3)">Ничего не найдено — создайте договор в реестре</div>';
              return;
            }
            resEl.innerHTML = items.slice(0, 20).map((c) => {
              const pp = c.postpay_days != null
                ? (c.postpay_days + ' ' + dayTypeLabel(c.postpay_day_type))
                : 'без отсрочки';
              const fw = c.is_framework ? ' · рамочный' : '';
              const wc = c.works_count != null ? (' · работ: ' + c.works_count) : '';
              const vp = c.vat_pct != null ? (' · НДС ' + c.vat_pct + '%') : '';
              return '<button type="button" class="btn ghost" data-cid="' + esc(String(c.id)) + '" style="display:block;width:100%;text-align:left;margin:2px 0;font-size:12px">'
                + '<b>' + esc(c.number || ('#' + c.id)) + '</b>'
                + ' — ' + esc(c.customer_name || c.counterparty_name || '—')
                + ' · ' + esc(pp) + esc(fw) + esc(wc) + esc(vp)
                + '</button>';
            }).join('');
            resEl.querySelectorAll('[data-cid]').forEach((btn) => {
              btn.addEventListener('click', () => {
                const cid = Number(btn.getAttribute('data-cid'));
                const c = items.find((x) => Number(x.id) === cid);
                if (c) setContract(c);
              });
            });
          } catch (e) {
            resEl.innerHTML = '<div style="padding:8px;font-size:12px;color:var(--err-t)">' + esc(String(e.message || e)) + '</div>';
          }
        }
        document.getElementById('w_contract_search')?.addEventListener('click', searchContracts);
        qEl?.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') { ev.preventDefault(); searchContracts(); }
        });
        document.getElementById('w_contract_clear')?.addEventListener('click', () => setContract(null));
      })();

      const btnSyncInflow = document.getElementById('w_sync_inflow');
      if (btnSyncInflow) {
        btnSyncInflow.addEventListener('click', async () => {
          try {
            const auth = AsgardAuth.getAuth();
            const resp = await fetch('/api/billing/works/' + w.id + '/sync-finance', {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + (auth && auth.token || ''), 'Content-Type': 'application/json' }
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) throw new Error(data.message || data.error || 'HTTP ' + resp.status);
            const s = data.work_sync || {};
            if (s.advance_received != null) {
              w.advance_received = s.advance_received;
              const el = document.getElementById('w_adv_got');
              if (el) el.value = s.advance_received;
            }
            if (s.advance_date_fact) {
              w.advance_date_fact = s.advance_date_fact;
              const el = document.getElementById('w_adv_date');
              if (el) el.value = String(s.advance_date_fact).slice(0, 10);
            }
            if (s.balance_received != null) {
              w.balance_received = s.balance_received;
              const el = document.getElementById('w_bal_got');
              if (el) el.value = s.balance_received;
              receiptBalance = Number(s.balance_received) || 0;
              if (Number(s.balance_received) > 0) receiptPaid = Number(s.balance_received) || 0;
            }
            if (s.payment_date_fact) {
              w.payment_date_fact = s.payment_date_fact;
              const el = document.getElementById('w_pay_date');
              if (el) el.value = String(s.payment_date_fact).slice(0, 10);
            }
            if (s.act_signed_date_fact) {
              w.act_signed_date_fact = s.act_signed_date_fact;
              const el = document.getElementById('w_act_date');
              if (el) el.value = String(s.act_signed_date_fact).slice(0, 10);
            }
            toast('Финансы', 'Поля подтянуты из счетов и актов', 'ok');
          } catch (e) {
            toast('Ошибка', String(e.message || e), 'err');
          }
        });
      }

      // V558: план поступлений
      const isHeadTo = user.role === 'HEAD_TO';
      let receiptPlans = [];
      let receiptContractValue = w.contract_value != null ? Number(w.contract_value) : null;
      const authHdr = () => ({
        Authorization: 'Bearer ' + (localStorage.getItem('asgard_token') || localStorage.getItem('auth_token') || ''),
        'Content-Type': 'application/json'
      });
      // V587: агрегаты «получено / осталось» из плана этапов.
      let receiptPaid = receiptPlans.reduce((s, p) => s + (Number(p.paid_amount) || 0), 0);
      let receiptAdvance = Number(w.advance_received || 0) || 0;
      let receiptBalance = Number(w.balance_received || 0) || 0;
      let receiptMeta = { addenda_value: 0, addenda_count: 0 };
      function receiptStatusInfo(p) {
        const amount = Number(p.amount || 0);
        const paid = Number(p.paid_amount || 0);
        if (amount > 0 && paid >= amount - 0.009) return { label: '✅ Оплачен', color: 'var(--ok-t)' };
        // V588: просрочка важнее «частично» — как в бэкенде (остаток просрочен).
        if (p.due_date && String(p.due_date).slice(0, 10) < new Date().toISOString().slice(0, 10)) {
          return { label: '⚠ Просрочен', color: 'var(--err-t)' };
        }
        if (paid > 0.009) return { label: '◐ Частично', color: 'var(--amber,#c90)' };
        return { label: '⏳ Ждём', color: 'var(--t2)' };
      }
      function paintReceiptSummary() {
        const box = document.getElementById('w_receipt_summary');
        if (!box) return;
        const workVat = w.vat_pct != null && w.vat_pct !== '' ? Number(w.vat_pct) : null;
        const sum = receiptPlans.reduce((s, p) => s + (Number(p.amount) || 0), 0);
        const paid = receiptPaid;
        const left = Math.max(0, sum - paid);
        const receivedTotal = receiptAdvance + paid;
        const totalContract = (receiptContractValue || 0) + (receiptMeta.addenda_value || 0);
        const contractLeft = Math.max(0, totalContract - receivedTotal);
        const unplanned = Math.max(0, contractLeft - left);
        const overdue = receiptPlans
          .filter((p) => {
            const st = receiptStatusInfo(p);
            return st.label === '⚠ Просрочен';
          })
          .reduce((s, p) => s + Math.max(0, (Number(p.amount) || 0) - (Number(p.paid_amount) || 0)), 0);
        // НДС внутри остатка этапов (ставка этапа или работы)
        let leftVat = 0;
        for (const p of receiptPlans) {
          const amtLeft = Math.max(0, (Number(p.amount) || 0) - (Number(p.paid_amount) || 0));
          const pct = p.vat_pct != null && p.vat_pct !== '' ? Number(p.vat_pct) : workVat;
          if (amtLeft > 0 && pct != null && Number(pct) > 0) {
            leftVat += amtLeft - amtLeft * 100 / (100 + Number(pct));
          }
        }
        leftVat = Math.round(leftVat * 100) / 100;
        const vatLabel = workVat != null && workVat > 0 ? `в т.ч. НДС ${workVat}%` : 'без НДС';
        box.innerHTML = `
          <div style="background:var(--bg3);border-radius:8px;padding:8px 10px">
            <div style="font-size:11px;color:var(--t2)">Договор${(receiptMeta.addenda_count || 0) > 0 ? ' + ДС (' + receiptMeta.addenda_count + ')' : ''} · с НДС</div>
            <div style="font-size:14px;font-weight:700">${money(totalContract)}</div>
            ${(receiptMeta.addenda_value || 0) > 0 ? `<div style="font-size:11px;color:var(--t2)">договор ${money(receiptContractValue || 0)} · ДС ${money(receiptMeta.addenda_value)}</div>` : ''}
          </div>
          <div style="background:var(--bg3);border-radius:8px;padding:8px 10px">
            <div style="font-size:11px;color:var(--t2)">Получено (аванс + этапы)</div>
            <div style="font-size:14px;font-weight:700;color:var(--ok-t)">${money(receivedTotal)}</div>
            <div style="font-size:11px;color:var(--t2)">аванс ${money(receiptAdvance)} · этапы ${money(paid)}</div>
          </div>
          <div style="background:var(--bg3);border-radius:8px;padding:8px 10px">
            <div style="font-size:11px;color:var(--t2)">Осталось получить · ${vatLabel}</div>
            <div style="font-size:14px;font-weight:700;color:var(--amber,#c90)">${money(contractLeft)}</div>
            <div style="font-size:11px;color:var(--t2)">по плану этапов ${money(left)}${leftVat > 0 ? ' (НДС ' + money(leftVat) + ')' : ''}${unplanned > 0.009 ? ' · не разложено ' + money(unplanned) : ''}</div>
          </div>
          <div style="background:var(--bg3);border-radius:8px;padding:8px 10px">
            <div style="font-size:11px;color:var(--t2)">Просрочено</div>
            <div style="font-size:14px;font-weight:700;color:${overdue > 0.009 ? 'var(--err-t)' : 'var(--ok-t)'}">${money(overdue)}</div>
            <div style="font-size:11px;color:var(--t2)">${overdue > 0.009 ? 'срок оплаты этапа прошёл' : 'просрочки нет'}</div>
          </div>`;
      }
      function paintReceiptPlans() {
        const body = document.getElementById('w_receipt_plans_body');
        const sumEl = document.getElementById('w_receipt_plans_sum');
        const warnEl = document.getElementById('w_receipt_plans_warn');
        if (!body) return;
        const workVat = w.vat_pct != null && w.vat_pct !== '' ? Number(w.vat_pct) : null;
        if (!receiptPlans.length) {
          body.innerHTML = '<tr><td colspan="8" style="opacity:.6;padding:10px">Нет этапов — добавьте, например: «1-й акт» через месяц после старта</td></tr>';
        } else {
          body.innerHTML = receiptPlans.map((p, i) => {
            const st = receiptStatusInfo(p);
            const paid = Number(p.paid_amount || 0) || 0;
            const amount = Number(p.amount || 0) || 0;
            const left = Math.max(0, amount - paid);
            const canPay = p.id != null && left > 0.009;
            const planVatRaw = p.vat_pct;
            const ownVat = planVatRaw != null && planVatRaw !== '' && String(planVatRaw) !== String(workVat);
            const effVat = planVatRaw != null && planVatRaw !== '' ? Number(planVatRaw) : workVat;
            let vatHint = '';
            if (effVat != null && Number(effVat) > 0 && amount > 0) {
              const vatSum = Math.round(amount - amount * 100 / (100 + Number(effVat))) * 1;
              vatHint = `в т.ч. НДС ${Number(effVat)}%: ${money(Math.round((amount - amount * 100 / (100 + Number(effVat))) * 100) / 100)}`;
            } else if (effVat != null && Number(effVat) === 0 && amount > 0) {
              vatHint = 'без НДС';
            }
            return `
            <tr data-idx="${i}">
              <td>${i + 1}</td>
              <td><input class="inp wrp-title" value="${esc(p.title || '')}" placeholder="1-й акт"/></td>
              <td><input class="inp wrp-amount" type="number" step="0.01" min="0" value="${p.amount != null ? esc(String(p.amount)) : ''}"/>${vatHint ? `<div style="font-size:10px;color:var(--t2);margin-top:2px">${esc(vatHint)}</div>` : ''}</td>
              <td><input class="inp wrp-vat" type="number" step="1" min="0" max="99" value="${ownVat ? esc(String(planVatRaw)) : ''}" placeholder="${workVat != null ? 'как работа · ' + workVat + '%' : 'как работа'}"/></td>
              <td><input class="inp wrp-due" type="date" value="${esc((p.due_date || '').slice(0, 10))}"/></td>
              <td>
                <input class="inp wrp-paid" type="number" step="0.01" min="0" max="${amount}" value="${paid > 0 ? esc(String(paid)) : ''}" placeholder="0" ${p.id == null ? 'disabled' : ''}/>
                ${paid > 0 && p.paid_date ? `<div style="font-size:10px;color:var(--t2);margin-top:2px">${esc(String(p.paid_date).slice(0, 10))}</div>` : ''}
              </td>
              <td><span style="color:${st.color};font-size:11px;font-weight:600">${st.label}</span></td>
              <td style="white-space:nowrap">
                ${canPay ? `<button type="button" class="btn ghost mini wrp-pay" title="Отметить оплату остатка этапа">Оплачен</button>` : ''}
                <button type="button" class="btn ghost mini wrp-del" title="Удалить">✕</button>
              </td>
            </tr>`;
          }).join('');
        }
        const sum = receiptPlans.reduce((s, p) => s + (Number(p.amount) || 0), 0);
        if (sumEl) {
          const paidSum = receiptPaid;
          sumEl.textContent = 'Итого план (с НДС): ' + money(sum)
            + ' · получено: ' + money(paidSum)
            + ' · осталось: ' + money(Math.max(0, sum - paidSum))
            + (receiptContractValue != null ? ' · договор (с НДС) ' + money(receiptContractValue) : '');
        }
        if (warnEl) {
          const over = receiptContractValue != null && sum > receiptContractValue + 0.009;
          warnEl.style.display = over ? '' : 'none';
          warnEl.textContent = over
            ? 'Сумма этапов больше стоимости договора (с НДС) — проверьте цифры (сохранить всё равно можно).'
            : '';
        }
        paintReceiptSummary();
      }
      function readReceiptPlansFromDom() {
        const rows = [...document.querySelectorAll('#w_receipt_plans_body tr[data-idx]')];
        return rows.map((tr, i) => {
          const amount = Number(tr.querySelector('.wrp-amount')?.value || 0) || 0;
          const paidRaw = tr.querySelector('.wrp-paid')?.value;
          let paid = paidRaw != null && paidRaw !== '' ? Number(paidRaw) : (Number(receiptPlans[i]?.paid_amount) || 0);
          if (!Number.isFinite(paid) || paid < 0) paid = 0;
          if (paid > amount) paid = amount;
          const vatRaw = tr.querySelector('.wrp-vat')?.value;
          let vatPct = null;
          if (vatRaw != null && vatRaw !== '') {
            const n = Number(vatRaw);
            if (Number.isFinite(n) && n >= 0 && n <= 99) vatPct = Math.round(n);
          }
          return {
            id: receiptPlans[i]?.id ?? null,
            seq: i + 1,
            title: (tr.querySelector('.wrp-title')?.value || '').trim() || ('Этап ' + (i + 1)),
            amount,
            vat_pct: vatPct,
            due_date: (tr.querySelector('.wrp-due')?.value || '').trim() || null,
            paid_amount: paid,
            paid_date: receiptPlans[i]?.paid_date || null,
            linked_act_id: receiptPlans[i]?.linked_act_id || null,
            anchor_note: receiptPlans[i]?.anchor_note || null
          };
        });
      }
      function applyReceiptMeta(data) {
        if (data && data.contract_value != null) receiptContractValue = Number(data.contract_value);
        if (data && data.plans_paid != null) receiptPaid = Number(data.plans_paid) || 0;
        else receiptPaid = receiptPlans.reduce((s, p) => s + (Number(p.paid_amount) || 0), 0);
        if (data && data.addenda_value != null) {
          receiptMeta = {
            addenda_value: Number(data.addenda_value) || 0,
            addenda_count: Number(data.addenda_count) || 0
          };
        }
      }
      async function loadReceiptPlans() {
        try {
          const resp = await fetch('/api/works/' + w.id + '/receipt-plans', { headers: authHdr() });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok) throw new Error(data.error || data.message || 'HTTP ' + resp.status);
          receiptPlans = Array.isArray(data.plans) ? data.plans : [];
          if (data.advance_received != null) receiptAdvance = Number(data.advance_received) || 0;
          if (data.received_total != null) {
            receiptBalance = Math.max(0, Number(data.received_total) - receiptAdvance);
          }
          applyReceiptMeta(data);
          paintReceiptPlans();
        } catch (e) {
          const body = document.getElementById('w_receipt_plans_body');
          if (body) body.innerHTML = '<tr><td colspan="8" style="color:var(--err,#c44)">Не удалось загрузить план: '
            + esc(String(e.message || e)) + '</td></tr>';
        }
      }
      document.getElementById('w_receipt_plan_add')?.addEventListener('click', () => {
        receiptPlans = readReceiptPlansFromDom();
        receiptPlans.push({
          id: null,
          title: 'Этап ' + (receiptPlans.length + 1),
          amount: 0,
          vat_pct: null,
          due_date: null,
          paid_amount: 0,
          paid_date: null
        });
        paintReceiptPlans();
      });
      document.getElementById('w_receipt_plans_body')?.addEventListener('click', async (e) => {
        const payBtn = e.target.closest('.wrp-pay');
        if (payBtn) {
          const tr = payBtn.closest('tr[data-idx]');
          const idx = Number(tr?.dataset?.idx);
          receiptPlans = readReceiptPlansFromDom();
          const plan = receiptPlans[idx];
          if (!plan || plan.id == null) return;
          const left = Math.max(0, (Number(plan.amount) || 0) - (Number(plan.paid_amount) || 0));
          if (left <= 0.009) return;
          payBtn.disabled = true;
          try {
            const resp = await fetch('/api/works/' + w.id + '/receipt-plans/' + plan.id + '/pay', {
              method: 'PATCH',
              headers: authHdr(),
              body: JSON.stringify({ amount: left })
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok) throw new Error(data.error || data.message || 'HTTP ' + resp.status);
            receiptPlans[idx] = data.plan || { ...plan, paid_amount: data.paid_amount, paid_date: data.paid_date };
            receiptPaid = Number(data.balance_received) || receiptPlans.reduce((s, p) => s + (Number(p.paid_amount) || 0), 0);
            receiptBalance = receiptPaid;
            const balEl = document.getElementById('w_bal_got');
            if (balEl) balEl.value = String(receiptBalance);
            const payDateEl = document.getElementById('w_pay_date');
            if (payDateEl && data.paid_date) payDateEl.value = String(data.paid_date).slice(0, 10);
            w.balance_received = receiptBalance;
            w.payment_date_fact = data.paid_date || w.payment_date_fact;
            paintReceiptPlans();
            toast('Оплата этапа', 'Отмечено: ' + money(data.paid_amount), 'ok');
          } catch (err) {
            toast('Оплата этапа', String(err.message || err), 'err');
            paintReceiptPlans();
          }
          return;
        }
        const del = e.target.closest('.wrp-del');
        if (!del) return;
        const tr = del.closest('tr[data-idx]');
        const idx = Number(tr?.dataset?.idx);
        receiptPlans = readReceiptPlansFromDom();
        if (Number.isFinite(idx)) receiptPlans.splice(idx, 1);
        paintReceiptPlans();
      });
      document.getElementById('w_receipt_plans_body')?.addEventListener('change', (e) => {
        if (!e.target.closest('.wrp-amount, .wrp-paid, .wrp-vat')) return;
        receiptPlans = readReceiptPlansFromDom();
        paintReceiptPlans();
      });
      document.getElementById('w_receipt_plan_save')?.addEventListener('click', async () => {
        const plans = readReceiptPlansFromDom();
        try {
          const resp = await fetch('/api/works/' + w.id + '/receipt-plans', {
            method: 'PUT',
            headers: authHdr(),
            body: JSON.stringify({ plans })
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok) throw new Error(data.error || data.message || 'HTTP ' + resp.status);
          receiptPlans = Array.isArray(data.plans) ? data.plans : plans;
          applyReceiptMeta(data);
          receiptBalance = receiptPaid;
          const balEl = document.getElementById('w_bal_got');
          if (balEl) balEl.value = String(receiptBalance);
          w.balance_received = receiptBalance;
          paintReceiptPlans();
          paintReceiptSummary();
          toast('План поступлений', data.over_contract
            ? 'Сохранено (сумма этапов выше договора)'
            : 'Сохранено', data.over_contract ? 'warn' : 'ok');
        } catch (e) {
          toast('План поступлений', String(e.message || e), 'err');
        }
      });
      loadReceiptPlans();

      // ── V587: НДС договора в подсказке + список доп. соглашений работы ──
      (function initWorkVatHint() {
        const valEl = document.getElementById('w_value');
        const vatEl = document.getElementById('w_vat_pct');
        const hint = document.getElementById('w_value_hint');
        const repaint = () => {
          if (!hint) return;
          const raw = String(valEl?.value || '').replace(/\s/g, '').replace(',', '.');
          const sum = parseFloat(raw);
          const pct = parseFloat(vatEl?.value);
          if (!Number.isFinite(sum) || sum <= 0) { hint.textContent = ''; return; }
          if (!Number.isFinite(pct) || pct <= 0) {
            hint.textContent = 'Без НДС';
            return;
          }
          const net = Math.round(sum / (1 + pct / 100) * 100) / 100;
          const vat = Math.round((sum - net) * 100) / 100;
          hint.textContent = 'без НДС: ' + money(net) + ' · НДС ' + pct + '%: ' + money(vat) + ' · цена указана С НДС';
        };
        valEl?.addEventListener('input', repaint);
        vatEl?.addEventListener('input', repaint);
        repaint();
      })();

      let addendaList = [];
      async function loadAddenda() {
        const listEl = document.getElementById('w_addenda_list');
        const sumEl = document.getElementById('w_addenda_summary');
        if (!listEl) return;
        try {
          const resp = await fetch('/api/works/' + w.id + '/addenda', { headers: authHdr() });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok) throw new Error(data.error || data.message || 'HTTP ' + resp.status);
          addendaList = Array.isArray(data.items) ? data.items : [];
          // V588: сумма ДС участвует в «Осталось получить» (сводка плана поступлений).
          receiptMeta = {
            addenda_value: Number(data.addenda_value) || 0,
            addenda_count: addendaList.length
          };
          if (sumEl) {
            sumEl.innerHTML = `
              <div style="background:var(--bg3);border-radius:8px;padding:8px 10px">
                <div style="font-size:11px;color:var(--t2)">Цена по договору (с НДС)</div>
                <div style="font-size:14px;font-weight:700">${money(data.main_value || 0)}</div>
              </div>
              <div style="background:var(--bg3);border-radius:8px;padding:8px 10px">
                <div style="font-size:11px;color:var(--t2)">Доп. соглашения (${addendaList.length})</div>
                <div style="font-size:14px;font-weight:700">${money(data.addenda_value || 0)}</div>
              </div>
              <div style="background:var(--bg3);border-radius:8px;padding:8px 10px">
                <div style="font-size:11px;color:var(--t2)">Итого с учётом ДС (с НДС)</div>
                <div style="font-size:14px;font-weight:700;color:var(--blue-l)">${money(data.total_value || 0)}</div>
              </div>`;
          }
          if (!addendaList.length) {
            listEl.innerHTML = '<div style="color:var(--t3);font-size:12px">Нет доп. соглашений.</div>';
            paintReceiptSummary();
            return;
          }
          listEl.innerHTML = `<table class="tbl" style="width:100%;font-size:12px">
            <thead><tr>
              <th style="width:60px">№</th><th>Название</th>
              <th style="width:110px" class="wr-r">Сумма (с НДС)</th>
              <th style="width:50px">НДС</th>
              <th style="width:110px" class="wr-r">В т.ч. НДС</th>
              <th style="width:96px">Дата</th><th style="width:56px"></th>
            </tr></thead>
            <tbody>${addendaList.map((a) => `<tr>
              <td style="font-weight:600">${esc(a.addendum_number || '—')}</td>
              <td>${esc(a.work_title || '—')}</td>
              <td style="text-align:right">${money(a.contract_value)}</td>
              <td>${a.vat_pct != null ? esc(String(a.vat_pct)) + '%' : '—'}</td>
              <td style="text-align:right">${a.vat_pct > 0 ? money(a.vat_amount) : '—'}</td>
              <td>${a.addendum_signed_date ? AsgardUI.formatDate(a.addendum_signed_date) : '—'}</td>
              <td><button type="button" class="btn ghost mini w-add-edit" data-add-id="${a.id}" title="Редактировать ДС">✎</button></td>
            </tr>`).join('')}</tbody>
          </table>`;
          listEl.querySelectorAll('.w-add-edit').forEach((btn) => {
            btn.addEventListener('click', () => {
              const a = addendaList.find((x) => String(x.id) === String(btn.dataset.addId));
              if (a) openAddendumEdit(a);
            });
          });
          paintReceiptSummary();
        } catch (e) {
          listEl.innerHTML = '<span style="color:var(--err-t)">Не удалось загрузить ДС: ' + esc(String(e.message || e)) + '</span>';
        }
      }

      function openAddendumEdit(a) {
        const body = `
          <div class="cr-f-field"><div class="cr-f-label">Название ДС</div>
            <input id="dsETitle" class="inp" value="${esc(a.work_title || '')}" style="width:100%"/></div>
          <div class="cr-f-row--2">
            <div class="cr-f-field"><div class="cr-f-label">Сумма ДС, ₽ (с НДС)</div>
              <input id="dsEValue" class="inp" type="number" step="0.01" value="${esc(String(a.contract_value || ''))}" style="width:100%"/></div>
            <div class="cr-f-field"><div class="cr-f-label">НДС, %</div>
              <input id="dsEVat" class="inp" type="number" min="0" max="99" step="1" value="${a.vat_pct != null ? esc(String(a.vat_pct)) : '0'}" style="width:100%"/></div>
          </div>
          <div class="cr-f-field"><div class="cr-f-label">Дата подписания</div>
            <input id="dsESigned" class="inp" type="date" value="${esc(a.addendum_signed_date || '')}" style="width:100%"/></div>
          <div class="cr-f-field"><div class="cr-f-label">Основание</div>
            <textarea id="dsEReason" class="inp" rows="2" style="width:100%">${esc(a.addendum_reason || '')}</textarea></div>
          <div style="display:flex;gap:8px;margin-top:12px">
            <button class="btn primary" id="btnDsESave">💾 Сохранить ДС</button>
            <button class="btn ghost" id="btnDsECancel">Отмена</button>
          </div>`;
        showModal({ title: 'Доп. соглашение ' + (a.addendum_number || ''), html: body, icon: '📄' });
        document.getElementById('btnDsECancel').addEventListener('click', () => hideModal());
        document.getElementById('btnDsESave').addEventListener('click', async () => {
          const btn = document.getElementById('btnDsESave');
          const valEl = document.getElementById('dsEValue');
          const val = parseFloat(String(valEl.value || '').replace(',', '.'));
          if (!Number.isFinite(val) || val < 0) { toast('ДС', 'Укажите сумму ДС', 'err'); return; }
          btn.disabled = true; btn.textContent = '⏳ Сохраняем…';
          try {
            const tok = localStorage.getItem('asgard_token') || localStorage.getItem('auth_token') || '';
            const r = await fetch('/api/works/' + a.id, {
              method: 'PUT',
              headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                work_title: (document.getElementById('dsETitle').value || '').trim() || a.work_title,
                contract_value: val,
                vat_pct: Number(document.getElementById('dsEVat').value || 0),
                addendum_signed_date: document.getElementById('dsESigned').value || null,
                addendum_reason: (document.getElementById('dsEReason').value || '').trim() || null
              })
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(data.error || data.message || ('HTTP ' + r.status));
            hideModal();
            toast('ДС', 'Сохранено', 'ok');
            await loadAddenda();
            await render({ layout, title });
          } catch (e) {
            toast('ДС', String(e.message || e), 'err');
            btn.disabled = false; btn.textContent = '💾 Сохранить ДС';
          }
        });
      }

      document.getElementById('w_addendum_add')?.addEventListener('click', () => {
        const html = `
          <div class="cr-f-field"><div class="cr-f-label">Название ДС</div>
            <input id="dsNTitle" class="inp" placeholder="Название работ по ДС" style="width:100%"/></div>
          <div class="cr-f-row--2">
            <div class="cr-f-field"><div class="cr-f-label">Сумма ДС, ₽ (с НДС)</div>
              <input id="dsNValue" class="inp" type="number" step="0.01" placeholder="0" style="width:100%"/></div>
            <div class="cr-f-field"><div class="cr-f-label">НДС, %</div>
              <input id="dsNVat" class="inp" type="number" min="0" max="99" step="1" value="${esc(String(w.vat_pct != null ? w.vat_pct : 20))}" style="width:100%"/></div>
          </div>
          <div class="cr-f-field"><div class="cr-f-label">Дата подписания</div>
            <input id="dsNSigned" class="inp" type="date" style="width:100%"/></div>
          <div class="cr-f-field"><div class="cr-f-label">Основание</div>
            <textarea id="dsNReason" class="inp" rows="2" placeholder="Расширение объёма работ…" style="width:100%"></textarea></div>
          <div style="display:flex;gap:8px;margin-top:12px">
            <button class="btn primary" id="btnDsNSave">💾 Создать ДС</button>
            <button class="btn ghost" id="btnDsNCancel">Отмена</button>
          </div>`;
        showModal({ title: 'Создать доп. соглашение', html, icon: '📄' });
        document.getElementById('btnDsNCancel').addEventListener('click', () => hideModal());
        document.getElementById('btnDsNSave').addEventListener('click', async () => {
          const btn = document.getElementById('btnDsNSave');
          const valEl = document.getElementById('dsNValue');
          const val = parseFloat(String(valEl.value || '').replace(',', '.'));
          if (!Number.isFinite(val) || val < 0) { toast('ДС', 'Укажите сумму ДС', 'err'); return; }
          btn.disabled = true; btn.textContent = '⏳ Создаём…';
          try {
            const tok = localStorage.getItem('asgard_token') || localStorage.getItem('auth_token') || '';
            const r = await fetch('/api/works/addendum', {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                parent_work_id: w.id,
                work_title: (document.getElementById('dsNTitle').value || '').trim() || null,
                contract_value: val,
                vat_pct: Number(document.getElementById('dsNVat').value || 0),
                addendum_signed_date: document.getElementById('dsNSigned').value || null,
                addendum_reason: (document.getElementById('dsNReason').value || '').trim() || null
              })
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(data.error || data.message || ('HTTP ' + r.status));
            hideModal();
            toast('ДС', 'Создано: ' + ((data.item && data.item.addendum_number) || ''), 'ok');
            await loadAddenda();
            await render({ layout, title });
          } catch (e) {
            toast('ДС', String(e.message || e), 'err');
            btn.disabled = false; btn.textContent = '💾 Создать ДС';
          }
        });
      });

      loadAddenda();

      if (isHeadTo) {
        // Рук ТО: только сроки + план поступлений (без себестоимости / полного сохранения).
        ['w_cost_section', 'w_cost_formrow', 'btnNewStaffRequest', 'btnViewStaffRequests',
          'btnActions', 'btnCloseout', 'btnRateCrew', 'btnSaveActuals'].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.style.display = 'none';
        });
        document.querySelectorAll('.kpi').forEach((el) => { el.style.display = 'none'; });
        ['w_adv_got', 'w_adv_date', 'w_bal_got', 'w_pay_date', 'w_act_date', 'w_adv_pct', 'w_sync_inflow']
          .forEach((id) => {
            const el = document.getElementById(id);
            if (!el) return;
            if (el.tagName === 'BUTTON') el.style.display = 'none';
            else el.disabled = true;
          });
        const saveBtn = document.getElementById('btnSaveWork');
        if (saveBtn) {
          saveBtn.textContent = 'Сохранить сроки';
          // HEAD_TO не может PUT /works — скрываем; план сохраняется отдельной кнопкой.
          saveBtn.style.display = 'none';
        }
      }

      $("#btnSaveWork").addEventListener("click", async ()=>{
        const prevStatus = String(w.work_status||"");
        // Доработка 3: сохраняем старые даты для перебронирования
        const oldStart = w.start_in_work_date || null;
        const oldEnd = w.end_plan || null;

        w.work_status = CRSelect.getValue('w_status');
        w.start_in_work_date = $("#w_start").value.trim()||null;
        w.end_plan = $("#w_end_plan").value.trim()||null;
        w.end_fact = $("#w_end_fact").value.trim()||null;
        // объект/населённый пункт → бэкенд найдёт/создаст объект и подтянет координаты (site_id).
        // ОБЯЗАТЕЛЬНОЕ ПОЛЕ — без него работа не появится на карте директора.
        { const _pl = ($("#w_place")?.value||"").trim();
          if(!_pl && !w.site_id){
            toast("Валидация","📍 Укажите место работы — без него работа не появится на карте директора","err");
            const el = $("#w_place"); if(el){ el.focus(); el.style.borderColor='#e23a3a'; el.scrollIntoView({behavior:'smooth',block:'center'}); }
            return;
          }
          if(_pl){ w.object_place = _pl; w.object_name = _pl; }
        }

        w.contract_value = num($("#w_value").value);
        w.vat_pct = num($("#w_vat_pct")?.value);
        w.advance_pct = num($("#w_adv_pct").value) ?? 30;
        w.advance_received = num($("#w_adv_got").value) ?? 0;
        w.advance_date_fact = $("#w_adv_date").value.trim()||null;
        w.balance_received = num($("#w_bal_got").value) ?? 0;
        w.payment_date_fact = $("#w_pay_date").value.trim()||null;
        w.act_signed_date_fact = $("#w_act_date").value.trim()||null;
        w.delay_workdays = num($("#w_delay").value) ?? 5;
        {
          const rawCid = ($("#w_contract_id")?.value || '').trim();
          w.contract_id = rawCid ? Number(rawCid) : null;
          if (w.contract_id != null && !Number.isFinite(w.contract_id)) w.contract_id = null;
        }

        w.cost_plan = num($("#w_cost_plan").value);
        w.cost_fact = num($("#w_cost_fact").value);
        w.crew_size = num($("#w_crew").value);

        w.comment = $("#w_comment").value.trim()||"";
        // вахта (признак хранится в работе)
        try{
          w.is_vachta = !!(document.getElementById("sr_is_vachta") && document.getElementById("sr_is_vachta").checked);
          w.rotation_days = Math.max(0, Math.round(num((document.getElementById("sr_rotation_days")||{}).value,0)));
        }catch(_){ }
        // Validation: проверить формат дат YYYY-MM-DD
        const _dateFields = ['start_in_work_date','end_plan','end_fact','advance_date_fact','payment_date_fact','act_signed_date_fact'];
        for(const f of _dateFields){
          const v = w[f];
          if(!v) continue;
          const p = String(v).match(/^(\d{4})-(\d{2})-(\d{2})$/);
          if(!p || +p[1]<1900 || +p[1]>2100 || +p[2]<1 || +p[2]>12 || +p[3]<1 || +p[3]>31){
            toast("Валидация",`Некорректная дата в поле "${f}": ${v}`,"err"); return;
          }
        }
        // Validation layer (dates/money/required by key status)
        if(!V.dateOrder(w.start_in_work_date, w.end_plan)){ toast("Валидация","Плановый финиш не может быть раньше старта","err"); return; }
        if(w.end_fact && !V.dateOrder(w.start_in_work_date, w.end_fact)){ toast("Валидация","Факт. финиш не может быть раньше старта","err"); return; }
        const moneyFields=["contract_value","advance_pct","advance_received","balance_received","cost_plan","cost_fact"];
        for(const f of moneyFields){
          if(!V.moneyGE0(w[f])){ toast("Валидация",`Поле ${f}: значение должно быть числом >= 0`,"err"); return; }
        }
        if(w.vat_pct != null && (!Number.isFinite(Number(w.vat_pct)) || w.vat_pct < 0 || w.vat_pct > 99)){
          toast("Валидация","НДС договора: укажите число от 0 до 99","err"); return;
        }
        // Status change confirmation
        if(prevStatus && prevStatus!==w.work_status){
          const ok = await AsgardConfirm.open({title:"Подтверждение", body:`Сменить статус работы: <b>${esc(prevStatus)}</b> → <b>${esc(w.work_status)}</b>?`, okText:"Да", cancelText:"Нет"});
          if(!ok) return;
        }


        // Completion is performed via the dedicated closeout button (mandatory fact fields + ratings)
        if(user.role==="PM" && String(w.work_status||"")==="Работы сдали" && prevStatus!=="Работы сдали"){
          toast("Статус","Используйте кнопку «Работы завершены» (факт + оценки)","err", 7000);
          w.work_status = prevStatus;
          return;
        }

        // Доработка 3: Проверяем изменение дат и перебронируем персонал
        const newStart = w.start_in_work_date;
        const newEnd = w.end_plan;
        const datesChanged = (oldStart !== newStart || oldEnd !== newEnd) && newStart && newEnd;

        if (datesChanged && window.AsgardBooking && AsgardBooking.rebookWorkDates) {
          const rebookResult = await AsgardBooking.rebookWorkDates({
            work: w,
            oldStart,
            oldEnd,
            newStart,
            newEnd,
            actor_user_id: user.id
          });

          if (!rebookResult.ok) {
            if (rebookResult.error === 'CONFLICT') {
              // Показываем конфликты и спрашиваем продолжить ли
              const emps = await AsgardDB.all("employees");
              const empById = new Map((emps||[]).map(e=>[e.id,e]));
              const rows = (rebookResult.conflicts||[]).map(c=>{
                const e = empById.get(c.employee_id);
                const name = e ? (e.fio||"") : `ID ${c.employee_id}`;
                const days = c.rows.map(r=>`${r.date ? AsgardUI.formatDate(r.date) : r.date}`).slice(0,3).join(", ");
                return `<div class="pill"><div class="who"><b>${esc(name)}</b></div><div class="role">${days}${c.rows.length>3?'...':''}</div></div>`;
              }).join("");
              showModal("Конфликт при перебронировании", `
                <div class="help">При смене дат обнаружен конфликт брони персонала на новый период ${esc(newStart ? formatDate(newStart) : '—')} — ${esc(newEnd ? formatDate(newEnd) : '—')}.</div>
                <div style="margin-top:10px">${rows || ""}</div>
                <div class="help" style="margin-top:10px">Работа будет сохранена, но бронь персонала НЕ обновлена. HR уведомлён.</div>
              `);
              // BK3: Уведомить HR о конфликте перебронирования
              const hrId = await AsgardWorksShared.findHrUserId();
              if (hrId) {
                await notify(hrId,
                  'Конфликт перебронирования',
                  `Работа "${esc(w.work_title||'')}" (${esc(w.customer_name||'')}): даты изменены ${newStart ? formatDate(newStart) : '—'}—${newEnd ? formatDate(newEnd) : '—'}, бронь НЕ обновлена. Требуется ручная корректировка.`,
                  '#/workers-schedule'
                );
              }
            }
            // Продолжаем сохранение даже при ошибке (работа важнее)
          } else if (rebookResult.written > 0) {
            toast("График", `Персонал перебронирован: ${rebookResult.message}`, "ok");
          }
        }

        await AsgardDB.put("works", w);
        await audit(user.id,"work",id,"update",{work_status:w.work_status, dates_changed: datesChanged});
        toast("Работы","Сохранено");
        await render({layout,title});
        openWork(id);
      });
    }

    _openWork = openWork;
  }

  // ═══ ЗАКУПКИ ДЛЯ РАБОТЫ ═══
  async function openProcurementForWork(work, user) {
    const token = localStorage.getItem('asgard_token') || localStorage.getItem('auth_token');
    const hdrs = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };
    const resp = await fetch(`/api/procurement?work_id=${work.id}&limit=100`, { headers: hdrs });
    const data = await resp.json();
    const items = data.items || [];

    let html = '<div style="padding:16px">';
    if (items.length) {
      html += '<table class="proc-items-table"><thead><tr><th>№</th><th>Дата</th><th>Заявка</th><th>Сумма</th><th>Статус</th></tr></thead><tbody>';
      items.forEach(r => {
        const st = { draft: 'Черновик', sent_to_proc: 'У закупщика', proc_responded: 'Ответ', pm_approved: 'РП ✓',
          dir_approved: 'Дир ✓', paid: 'Оплачено', partially_delivered: 'Частично', delivered: 'Доставлено', closed: 'Закрыта' };
        html += `<tr style="cursor:pointer" onclick="AsgardProcurementPage.openDetail(${r.id})">
          <td>${r.id}</td><td>${r.created_at ? AsgardUI.formatDate(r.created_at) : '—'}</td>
          <td>${AsgardUI.esc(r.title || '')}</td><td>${r.items_total ? Number(r.items_total).toLocaleString('ru-RU') + ' ₽' : '—'}</td>
          <td>${st[r.status] || r.status}</td></tr>`;
      });
      html += '</tbody></table>';
    } else {
      html += '<div style="text-align:center;color:var(--t2);padding:20px">Заявок нет</div>';
    }
    html += `<div style="margin-top:12px"><button class="btn primary" id="pw-new-proc">+ Новая заявка</button></div></div>`;

    AsgardUI.showModal({ title: `Закупки — ${AsgardUI.esc(work.work_title || '#' + work.id)}`, html, wide: true });
    const newBtn = document.getElementById('pw-new-proc');
    if (newBtn) newBtn.onclick = () => {
      AsgardUI.closeModal();
      if (window.AsgardProcurementPage && AsgardProcurementPage.openCreateModal) AsgardProcurementPage.openCreateModal(work.id);
      else location.hash = '#/procurement';
    };
  }

  // ═══ ОБОРУДОВАНИЕ ДЛЯ РАБОТЫ ═══
  async function openEquipmentForWork(work, user) {
    const token = localStorage.getItem('asgard_token') || localStorage.getItem('auth_token');
    const hdrs = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };

    let reserved = [], available = [];
    try { const r = await fetch(`/api/equipment/work/${work.id}/equipment`, { headers: hdrs }); const d = await r.json(); reserved = d.items || d.rows || d || []; } catch(e) {}
    try { const r = await fetch('/api/equipment/available', { headers: hdrs }); const d = await r.json(); available = d.items || d.rows || d || []; } catch(e) {}

    const reserveFrom = (work.start_plan || work.start_fact || '').toString().slice(0, 10);
    const reserveTo = (work.end_plan || work.end_fact || '').toString().slice(0, 10);

    let html = `<div style="padding:16px">
      <div style="display:flex;gap:8px;margin-bottom:12px">
        <button class="btn primary eq-tab" data-tab="reserved">Забронировано (${Array.isArray(reserved)?reserved.length:0})</button>
        <button class="btn ghost eq-tab" data-tab="available">Доступное</button>
      </div>
      <div id="eq-tab-reserved">`;

    if (Array.isArray(reserved) && reserved.length) {
      reserved.forEach(eq => {
        html += `<div style="display:flex;justify-content:space-between;align-items:center;padding:8px;border-bottom:1px solid var(--brd);font-size:13px">
          <span>${AsgardUI.esc(eq.name || eq.equipment_name || '')} — ${eq.quantity || 1} ${AsgardUI.esc(eq.unit || 'шт')}</span>
          <span style="color:var(--t2)">${eq.status || ''}</span>
        </div>`;
      });
    } else { html += '<div style="color:var(--t2);padding:12px">Нет забронированного оборудования</div>'; }
    html += `</div><div id="eq-tab-available" style="display:none">`;

    if (Array.isArray(available) && available.length) {
      available.forEach(eq => {
        html += `<div style="display:flex;align-items:center;gap:8px;padding:8px;border-bottom:1px solid var(--brd);font-size:13px">
          <input type="checkbox" class="eq-avail-check" data-id="${eq.id}">
          <span>${AsgardUI.esc(eq.name || '')} — ${eq.quantity || 1} ${AsgardUI.esc(eq.unit || 'шт')}</span>
        </div>`;
      });
      html += `<div style="margin-top:12px;display:flex;gap:8px;align-items:center">
        <label>С: <input type="date" id="eq-from" value="${reserveFrom}"></label>
        <label>По: <input type="date" id="eq-to" value="${reserveTo}"></label>
        <button class="btn primary" id="eq-book">Забронировать</button>
      </div>`;
    } else { html += '<div style="color:var(--t2);padding:12px">Нет доступного оборудования</div>'; }
    html += '</div></div>';

    AsgardUI.showModal(html, { title: `Оборудование — ${AsgardUI.esc(work.work_title || '')}`, width: '700px' });

    document.querySelectorAll('.eq-tab').forEach(btn => {
      btn.onclick = () => {
        document.querySelectorAll('.eq-tab').forEach(b => b.className = 'btn ghost eq-tab');
        btn.className = 'btn primary eq-tab';
        document.getElementById('eq-tab-reserved').style.display = btn.dataset.tab === 'reserved' ? '' : 'none';
        document.getElementById('eq-tab-available').style.display = btn.dataset.tab === 'available' ? '' : 'none';
      };
    });

    const bookBtn = document.getElementById('eq-book');
    if (bookBtn) bookBtn.onclick = async () => {
      const checks = document.querySelectorAll('.eq-avail-check:checked');
      const from = document.getElementById('eq-from').value;
      const to = document.getElementById('eq-to').value;
      for (const ch of checks) {
        await fetch('/api/equipment/reserve', { method: 'POST', headers: hdrs,
          body: JSON.stringify({ equipment_id: +ch.dataset.id, work_id: work.id, reserved_from: from, reserved_to: to }) });
      }
      AsgardUI.toast('Забронировано', `${checks.length} ед.`, 'ok');
      AsgardUI.closeModal();
    };
  }

  // ═══ СБОРКА ДЛЯ РАБОТЫ ═══
  async function openAssemblyForWork(work, user) {
    const token = localStorage.getItem('asgard_token') || localStorage.getItem('auth_token');
    const hdrs = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };
    const resp = await fetch(`/api/assembly?work_id=${work.id}`, { headers: hdrs });
    const data = await resp.json();
    const items = data.items || [];

    let html = '<div style="padding:16px">';
    if (items.length) {
      html += '<div class="asm-cards">';
      items.forEach(a => {
        const pct = a.items_count > 0 ? Math.round((a.packed_count / a.items_count) * 100) : 0;
        const typeLabel = a.type === 'mobilization' ? '🚛 Мобилизация' : a.type === 'demobilization' ? '🏠 Демобилизация' : '↔️ Перемещение';
        html += `<div class="asm-card" onclick="location.hash='#/assembly?id=${a.id}';AsgardUI.closeModal()">
          <div class="asm-card__header"><span class="asm-card__title">${AsgardUI.esc(a.title || typeLabel)}</span>
            <span class="asm-status asm-status--${(a.status||'').replace(/_/g,'-')}">${a.status}</span></div>
          <div class="asm-card__meta">${typeLabel} • ${a.items_count||0} поз. • ${a.pallets_count||0} мест</div>
          <div class="asm-card__progress"><div class="asm-progress"><div class="asm-progress__bar" style="width:${pct}%"></div></div>
            <span style="font-size:11px;color:var(--t2)">${pct}% собрано</span></div>
        </div>`;
      });
      html += '</div>';
    } else {
      html += '<div style="text-align:center;color:var(--t2);padding:20px">Ведомостей нет</div>';
    }
    html += `<div style="margin-top:12px;display:flex;gap:8px">
      <button class="btn primary" id="aw-mob">🚛 Мобилизация</button>
      <button class="btn ghost" id="aw-demob">🏠 Демобилизация</button>
    </div></div>`;

    AsgardUI.showModal(html, { title: `Сбор — ${AsgardUI.esc(work.work_title || '')}`, width: '750px' });

    const createAsm = async (type) => {
      const r = await fetch('/api/assembly', { method: 'POST', headers: hdrs,
        body: JSON.stringify({ work_id: work.id, type, destination: work.object_name || '' }) });
      const d = await r.json();
      if (d.error) { AsgardUI.toast('Ошибка', d.error, 'err'); return; }
      AsgardUI.toast('Создано', '', 'ok'); AsgardUI.closeModal();
      location.hash = '#/assembly?id=' + d.item.id;
    };
    document.getElementById('aw-mob').onclick = () => createAsm('mobilization');
    document.getElementById('aw-demob').onclick = () => createAsm('demobilization');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // openSaveActualsModal — РП вносит ФАКТИЧЕСКИЕ данные завершённой работы.
  // Создаётся эталон в mimir_reference_projects (через /api/mimir/conductor/
  // run/:id/save-actuals если есть привязка к Conductor-run; иначе через
  // /api/mimir/conductor/reference/import).
  // ═══════════════════════════════════════════════════════════════════════════
  function openSaveActualsModal(work, user) {
    const esc = AsgardUI.esc || (s => String(s == null ? '' : s));
    const html = `
      <div style="max-width:760px;display:grid;gap:12px">
        <p style="margin:0;font-size:13px;opacity:.85">
          Внеси фактические показатели завершённой работы. Эти данные сохранятся как <b>эталон</b>
          и Mimir Conductor будет использовать их для расчёта похожих тендеров в будущем
          (точность просчётов растёт с каждым эталоном).
        </p>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          <div><label>Тип работ (канон.)</label>
            <input id="sa-work_type" placeholder="напр.: гидромеханическая очистка теплообменных труб" value="${esc(work.work_title || '')}"/>
          </div>
          <div><label>Отрасль</label>
            <input id="sa-industry" placeholder="химия / СПГ / нефтехимия / газопереработка"/>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px">
          <div><label>Себест. план, ₽</label>
            <input id="sa-cost_planned" type="number" placeholder="напр.: 13750000"/>
          </div>
          <div><label>Себест. ФАКТ, ₽</label>
            <input id="sa-cost_actual" type="number" placeholder="напр.: 26400000"/>
          </div>
          <div><label>Цена договора факт (после ДС), с НДС, ₽</label>
            <input id="sa-contract_value_actual" type="number" placeholder="напр.: 32716466"/>
          </div>
          <div><label>Прибыль факт, ₽</label>
            <input id="sa-profit_actual" type="number" placeholder="отрицательная = убыток"/>
          </div>
          <div><label>Маржа факт, %</label>
            <input id="sa-margin_actual_pct" type="number" step="0.1" placeholder="напр.: -41.3"/>
          </div>
          <div><label>Длительность план, кал. дней</label>
            <input id="sa-dur_planned" type="number" placeholder="напр.: 57"/>
          </div>
          <div><label>Длительность ФАКТ, кал. дней</label>
            <input id="sa-dur_actual" type="number" placeholder="напр.: 72"/>
          </div>
          <div><label>Бригада план, чел.</label>
            <input id="sa-crew_planned" type="number" placeholder="напр.: 15"/>
          </div>
          <div><label>Бригада ФАКТ, чел.</label>
            <input id="sa-crew_actual" type="number" placeholder="напр.: 21"/>
          </div>
        </div>

        <div><label>Состав бригады (JSON)</label>
          <textarea id="sa-crew_composition" rows="2" placeholder='{"ИТР":1,"мастер":2,"слесарь":18}'></textarea>
        </div>
        <div><label>Режим работ</label>
          <input id="sa-work_regime" placeholder="напр.: круглосуточно 2 смены, 6/1"/>
        </div>

        <div><label>Resources actual (JSON — см. эталон КАО Азот для образца, опционально)</label>
          <textarea id="sa-resources" rows="4" placeholder='{"labor":{...},"materials":[...],"travel_costs_rub":{...}}'></textarea>
        </div>
        <div><label>Variance (план vs факт, JSON)</label>
          <textarea id="sa-variance" rows="3" placeholder='{"cost_pct":92,"duration_pct":26,"root_causes":["..."]}'></textarea>
        </div>
        <div><label>Insights (уроки и стратегия для будущих похожих, JSON)</label>
          <textarea id="sa-insights" rows="4" placeholder='{"lessons_learned":["..."],"what_to_check_before_bid":["..."],"pricing_strategy_for_similar":["..."]}'></textarea>
        </div>
        <div><label>Примечание</label>
          <textarea id="sa-notes" rows="2"></textarea>
        </div>

        <div style="display:flex;gap:8px;justify-content:flex-end">
          <button class="btn ghost" id="sa-cancel">Отмена</button>
          <button class="btn primary" id="sa-save">📊 Сохранить эталон</button>
        </div>
      </div>
    `;
    AsgardUI.showModal({ title: `📊 Внести факт работы #${work.id}`, html, wide: true });

    document.getElementById('sa-cancel').onclick = () => AsgardUI.closeModal();
    document.getElementById('sa-save').onclick = async () => {
      const v = id => (document.getElementById(id).value || '').trim();
      const n = id => { const x = parseFloat(v(id)); return isFinite(x) ? x : null; };
      const j = id => { try { return v(id) ? JSON.parse(v(id)) : null; } catch (e) { AsgardUI.toast('JSON-ошибка', `${id}: ${e.message}`, 'err'); return undefined; } };

      const body = {
        customer_name: work.customer_name || '',
        object_name: work.object_name || work.work_title || '',
        city: work.city || work.object_place || null,
        work_type: v('sa-work_type') || work.work_title || 'Подрядные работы',
        industry_sector: v('sa-industry') || null,
        cost_planned: n('sa-cost_planned'),
        cost_actual: n('sa-cost_actual'),
        contract_value_actual: n('sa-contract_value_actual'),
        profit_actual: n('sa-profit_actual'),
        margin_actual_pct: n('sa-margin_actual_pct'),
        duration_planned_calendar_days: n('sa-dur_planned'),
        duration_actual_calendar_days: n('sa-dur_actual'),
        crew_size_planned: n('sa-crew_planned'),
        crew_size_actual: n('sa-crew_actual'),
        work_regime: v('sa-work_regime') || null,
        crew_composition_actual: j('sa-crew_composition'),
        resources_actual: j('sa-resources'),
        variance: j('sa-variance'),
        insights: j('sa-insights'),
        notes: v('sa-notes') || null,
        source_work_id: work.id,
        quality_score: 8 // РП сам внёс — высокая достоверность
      };
      if (Object.values(body).some(x => x === undefined)) return; // JSON error toasted

      try {
        const hdrs = { 'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + (localStorage.getItem('asgard_token') || localStorage.getItem('auth_token')) };
        const r = await fetch('/api/mimir/conductor/reference/import', { method: 'POST', headers: hdrs, body: JSON.stringify(body) });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        AsgardUI.toast('Эталон сохранён', `Reference id=${d.reference_id}. Mimir будет использовать его в похожих просчётах.`, 'ok');
        AsgardUI.closeModal();
      } catch (e) {
        AsgardUI.toast('Ошибка сохранения', e.message, 'err');
      }
    };
  }

  return { render, openWork: openWorkExported };
})();