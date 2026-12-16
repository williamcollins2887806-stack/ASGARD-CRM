window.AsgardRouter=(function(){
  const routes={};
  let _current=null;
  const LAST_ROUTE_KEY='asgard_last_route';
  const PUBLIC_PATHS=new Set(['/welcome','/login','/register']);

  function add(path, handler, opts={}){ routes[path]={handler,opts}; }

  function parseHash(){
    // Default landing: public welcome page
    const h=(location.hash||"#/welcome").replace(/^#/, "");
    const [p,qs]=h.split("?");
    const path=(p.startsWith("/")?p:"/"+p);
    const query={};
    if(qs){
      qs.split("&").forEach(kv=>{
        const [k,v]=kv.split("=");
        query[decodeURIComponent(k)] = decodeURIComponent(v||"");
      });
    }
    return {path, query};
  }

  function current(){ return _current; }

  /** Хэш, который имеет смысл помнить между перезагрузками. */
  function isPersistableHash(hash){
    if(!hash || hash==='#' || hash==='#/') return false;
    if(hash.charAt(0)!=='#') hash='#'+hash;
    const path=(hash.slice(1).split('?')[0]||'');
    const p=path.startsWith('/')?path:'/'+path;
    if(PUBLIC_PATHS.has(p)) return false;
    return p.length>1;
  }

  function persistRoute(hash){
    try{
      const h=hash||location.hash||'';
      if(!isPersistableHash(h)) return;
      localStorage.setItem(LAST_ROUTE_KEY, h);
      sessionStorage.setItem(LAST_ROUTE_KEY, h);
    }catch(_){}
  }

  function peekLastRoute(){
    try{
      const h=localStorage.getItem(LAST_ROUTE_KEY)||sessionStorage.getItem(LAST_ROUTE_KEY)||'';
      return isPersistableHash(h)?h:'';
    }catch(_){ return ''; }
  }

  /**
   * После F5 / SW-reload hash иногда теряется → пустой/#/welcome → залогиненного
   * кидает на главную. Если сессия жива — вернуть на последний рабочий экран.
   * replaceState, чтобы не плодить лишний hashchange до первого render().
   */
  function restoreRouteIfNeeded(){
    try{
      const cur=location.hash||'';
      if(isPersistableHash(cur)){ persistRoute(cur); return false; }
      const token=localStorage.getItem('asgard_token');
      if(!token) return false;
      const last=peekLastRoute();
      if(!last) return false;
      const next=location.pathname+(location.search||'')+last;
      history.replaceState(null,'',next);
      return true;
    }catch(_){ return false; }
  }

  function roleAllowed(allowed, role){
    if(!Array.isArray(allowed) || !allowed.length) return true;
    if(role==="ADMIN") return true;
    if(allowed.includes(role)) return true;
    // backward compatibility: allow DIRECTOR_* when route expects DIRECTOR
    if(allowed.includes("DIRECTOR") && window.AsgardAuth && AsgardAuth.isDirectorRole && AsgardAuth.isDirectorRole(role)) return true;
    return false;
  }

  // Персональный грант (M1-пермишен): маршрут открыт, если у пользователя есть
  // право чтения на указанный модуль. Используется для «Общего табеля»
  // (settings.timesheet_global_viewer_user_ids → пермишен timesheet_global).
  function permAllowed(perm){
    if(!perm) return false;
    if(!window.AsgardAuth || !AsgardAuth.hasPermission) return false;
    try { return !!AsgardAuth.hasPermission(perm, 'read'); } catch(_) { return false; }
  }

  // Учёт заходов на страницу для аналитики (tools/pages-inventory).
  // Ключ = хэш-роут без ведущего «/» (например /pm-calculations → pm-calculations),
  // nginx пишет его в access.log, extract-logs.sh считает по page=.
  // Лёгкий /api/page-view: только проверка токена, без SQL (D-274).
  // Fire-and-forget: ошибка учёта никогда не должна ломать рендер.
  function trackPageView(page){
    try{
      if(!page) return;
      const token=localStorage.getItem('asgard_token');
      if(!token) return;
      fetch('/api/page-view?page='+encodeURIComponent(page),{headers:{Authorization:'Bearer '+token}})
        .catch(function(){});
    }catch(_){}
  }

  async function render(){
    // Закрываем модалку при переходе между страницами
    try { if(window.AsgardUI && AsgardUI.hideModal) AsgardUI.hideModal(); } catch(_) {}
    const {path, query}=parseHash();
    _current=path;
    const r=routes[path]||routes["/home"];
    if(!r) return;

    if(r.opts.auth){
      const u=await AsgardAuth.requireUser();
      if(!u){
        try{
          const h=location.hash||'';
          if(isPersistableHash(h)){
            sessionStorage.setItem('asgard_return_url', h);
            persistRoute(h);
          }
        }catch(_){}
        location.hash="#/login"; return;
      }
      const role=u.user.role;
      if(r.opts.roles && !roleAllowed(r.opts.roles, role) && !permAllowed(r.opts.perm)){
        AsgardUI.toast("Доступ закрыт","Недостаточно прав","err");
        location.hash="#/home";
        return;
      }

      // SLA tick moved to background interval (see below)
    }

    // Учёт захода на страницу (ключ = хэш-роут без ведущего «/»; пустой хэш → dashboard).
    trackPageView(location.hash ? (path.replace(/^\//,'') || 'dashboard') : 'dashboard');
    persistRoute(location.hash);

    try{
      await r.handler({path, query});
    }catch(e){
      console.error(e);
      try{ AsgardUI.toast("Ошибка","Сбой рендера страницы: "+(e?.message||e),"err",6000); }catch(_){ }
      try{
        const app=document.getElementById("app");
        if(app) app.innerHTML = `<div style="padding:18px;color:var(--t1)"><b>Ошибка рендера</b><div style="opacity:.85;margin-top:6px">${(e?.message||String(e)).replace(/</g,"&lt;")}</div><div style="margin-top:10px;display:flex;gap:10px;flex-wrap:wrap"><a href="javascript:void(0)" onclick="history.back()" style="color:#9bd;cursor:pointer">← Назад</a><a href="#/home" style="color:#9bd">На главную</a><a href="#/diag" style="color:#9bd">Диагностика</a><button id="btnSafeMode" style="background:var(--bg1);border:1px solid var(--brd);color:var(--t1);padding:6px 10px;border-radius:6px;cursor:pointer">Включить safe-mode</button></div></div>`;
        try{
          const b = document.getElementById("btnSafeMode");
          if(b){ b.onclick = ()=>{ try{ localStorage.setItem("asgard_safe_mode","1"); }catch(_){} location.hash="#/home"; }; }
        }catch(_){ }
      }catch(_){ }
    }
  }

  function start(){
    window.addEventListener("hashchange", function(){
      persistRoute(location.hash);
      render();
    });
    // SW/F5: успеть записать маршрут до выгрузки документа
    window.addEventListener("pagehide", function(){ persistRoute(location.hash); });
    window.addEventListener("beforeunload", function(){ persistRoute(location.hash); });

    restoreRouteIfNeeded();
    render();

    // SLA tick as background interval instead of per-navigation.
    // D-246/шум: тик сам читает notifications/by-index на каждого получателя, поэтому
    // в фоновой вкладке он должен молчать — иначе 24/7-нагрузка на ровном месте.
    // Возврат в фокус не теряется: на `visibilitychange` тик сработает сразу
    // (коулдаун 5 мин внутри AsgardSLA не даст лишнего запроса).
    const _slaTick = async () => {
      try {
        if (!localStorage.getItem('asgard_token')) return;
        const auth = window.AsgardAuth && AsgardAuth.getAuth();
        if (auth && auth.user && window.AsgardSLA) {
          await AsgardSLA.tick(auth.user);
        }
      } catch(_) {}
    };
    setInterval(() => { if (!document.hidden) _slaTick(); }, 10 * 60 * 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) _slaTick(); });
  }

  return {
    add,
    start,
    current,
    persistRoute,
    peekLastRoute,
    restoreRouteIfNeeded,
    isPersistableHash,
  };
})();