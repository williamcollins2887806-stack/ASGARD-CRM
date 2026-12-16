/**
 * ASGARD CRM — Mimir: единая точка входа в расчёт
 * ═══════════════════════════════════════════════════════════════════════════
 * Раньше здесь был выбор из двух контуров: «Быстрый расчёт» (один агент
 * со сметой) и «Полный просчёт» (Conductor, 10–60 минут). Два пути давали
 * два разных результата на одних данных, и РП выбирал вслепую — какой
 * «правильный», он не знал.
 *
 * Теперь путь ОДИН и он же — рабочий контур карточки РП:
 *
 *   анализ (ДВ, технология, решение)  →  просчёт (смета, МТР, бригады, ТКП)
 *
 * Это `AsgardMimirStages` — тот же модуль, что открывается из модалки
 * анализа и просчёта. Одна сессия на весь путь: анализ сохраняется, затем
 * из той же модалки РП переходит к просчёту, ничего не начиная заново.
 *
 * Conductor остаётся доступен отдельной строкой «Расширенный расчёт» для
 * крупных контрактов, но он больше не обязательный шаг выбора.
 *
 * Вызывается из tenders.js / pm_calcs.js / pm_works.js / to_calcs.js /
 * personal_kanban.js. Сигнатура `openEstimateMethodPicker(workId, tenderId)`
 * сохранена, чтобы не править четыре вызывающих файла.
 * ═══════════════════════════════════════════════════════════════════════════
 */
(function () {
  'use strict';

  function token() {
    return (window.AsgardRegistryApi && window.AsgardRegistryApi._token && window.AsgardRegistryApi._token())
      || localStorage.getItem('asgard_token') || '';
  }

  async function apiJson(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
      body: JSON.stringify(body || {})
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    return d;
  }

  function toast(title, text, kind) {
    if (window.AsgardUI && typeof window.AsgardUI.toast === 'function') {
      window.AsgardUI.toast(title, text, kind);
    } else {
      // eslint-disable-next-line no-alert
      alert(title + (text ? ': ' + text : ''));
    }
  }

  /** Conductor — расширенный путь, оставлен как отдельная возможность. */
  function conductorFlow(workId, tenderId) {
    const qp = workId ? 'work_id=' + workId : 'tender_id=' + tenderId;
    window.location.href = '/conductor-estimate.html?' + qp + '&start=1';
  }

  /**
   * Открывает единый контур анализа → просчёта.
   *
   * @param {number|null} ptIdOrTender  id заявки канбана ИЛИ тендера
   * @param {number|null} [tenderId]    явный tender_id (если известен)
   * @param {object} [opts]
   * @param {boolean} [opts.manual]     без ИИ: РП заполняет объёмы/нормы сам
   */
  async function openEstimateMethodPicker(ptIdOrTender, tenderId, opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const manual = options.manual === true;
    const tid = Number(tenderId) || null;

    if (!window.AsgardMimirStages || typeof window.AsgardMimirStages.open !== 'function') {
      // Модуль не загружен — не блокируем пользователя, ведём расширенным путём.
      toast('Расчёт', 'Модуль анализа не загружен — открываю расширенный расчёт', 'warn');
      conductorFlow(null, tid);
      return;
    }

    // ── Заявка или тендер (дефект 17.11.2026, карточка 87) ────────────────
    // Раньше функция принимала только `tenderId` и требовала его наличия.
    // У заявки канбана тендера ещё нет (он появится после решения «подаём»),
    // поэтому вызов падал в «Карточка не привязана к заявке». Если же тендер
    // был, сессия создавалась по tender_id, и документы ЗАЯВКИ
    // (manual_documents, вложения письма) в неё не попадали — модалка
    // писала «Документов нет». Теперь передаём оба id, и сервер сам решает.
    //
    // Канон 23.11.2026: ручной разбор заявки НЕ создаёт тендер в саге.
    // Сессия живёт на pre_tender_id, карточка остаётся в канбане.
    const mainId = Number(ptIdOrTender) || null;
    const resolvedTenderId = Number(tenderId) || null;
    // preTenderId можно передать явно (канбан после ensure-tender), иначе
    // без tenderId первый аргумент = id заявки.
    const resolvedPreTenderId = Number(options.preTenderId)
      || (!resolvedTenderId ? mainId : null)
      || null;
    const resolvedTender = resolvedTenderId || null;

    if (!resolvedTender && !resolvedPreTenderId) {
      toast('Расчёт', 'Карточка не привязана к заявке — откройте её из канбана', 'err');
      return;
    }

    // Сессию создаёт бэкенд: она хранит и анализ, и просчёт. Одна сессия на
    // весь путь — поэтому переход к просчёту не сбрасывает разбор.
    let started;
    try {
      started = await apiJson('/api/tkp-quick/sessions', {
        ...(resolvedTender ? { tender_id: resolvedTender } : {}),
        ...(resolvedPreTenderId ? { pre_tender_id: resolvedPreTenderId } : {}),
        phase: 'analysis',
        purpose: 'kanban'
      });
    } catch (e) {
      toast(manual ? 'Ручной разбор' : 'Расчёт', e.message || 'Не удалось создать сессию', 'err');
      return;
    }

    const uid = (started.session && started.session.session_uid) || started.session_uid;
    if (!uid) {
      toast(manual ? 'Ручной разбор' : 'Расчёт', 'Бэкенд не вернул сессию', 'err');
      return;
    }

    // Если фронт не знал pre_tender_id — сервер мог сам резолвить по tender.
    const sessionPre = (started.session && started.session.pre_tender_id)
      ? Number(started.session.pre_tender_id) : null;

    window.AsgardMimirStages.open({
      sessionUid: uid,
      tenderId: resolvedTender,
      preTenderId: resolvedPreTenderId || sessionPre,
      phase: 'analysis',
      manual: manual,
      title: manual ? 'Ручной разбор заявки' : 'Анализ заявки',
      subtitle: manual
        ? 'Без ИИ: объёмы, бригада, сроки и МТР — сами. Просчёт в той же сессии'
        : 'Объёмы → технология → сроки → просчёт в той же сессии',
      // Ссылка на расширенный путь внутри шапки — только для настоящего тендера.
      // Заявку в сагу тендеров отсюда не тащим.
      extendedHref: resolvedTender
        ? ('/conductor-estimate.html?tender_id=' + resolvedTender + '&start=1')
        : null
    });
  }

  window.openEstimateMethodPicker = openEstimateMethodPicker;
  // Для прямых вызовов из канбана.
  window.openMimirUnifiedFlow = openEstimateMethodPicker;
})();
