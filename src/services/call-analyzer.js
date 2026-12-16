'use strict';

const { getCallAnalysisPrompt } = require('../prompts/call-analysis-prompt');

const OUTCOME_KINDS = new Set(['lead', 'task', 'none']);

/**
 * Нормализация названия компании для сравнения (17.11.2026).
 *
 * «ООО «Хартия»», «Хартия» и «ХАРТИЯ» — один и тот же клиент. Раньше
 * сравнение было строгим (`LOWER(TRIM(name)) = LOWER($)`), поэтому заявка
 * из письма не находилась, когда позже звонили.
 *
 * Убираем организационную форму, кавычки и всё не-буквенное.
 * @param {string} name
 * @returns {string}
 */
function normalizeCompanyName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[«»"'`«»]/g, ' ')
    .replace(/(ооо|оао|зао|пао|ано|ао|ип|нко|общество\s+с\s+ограниченной\s+ответственностью|публичное\s+акционерное\s+общество|акционерное\s+общество|открытое\s+акционерное\s+общество|закрытое\s+акционерное\s+общество)/gi, ' ')
    .replace(/[^а-яёa-z0-9]+/gi, '')
    .trim();
}

class CallAnalyzer {
  constructor(aiProvider, db) {
    this.aiProvider = aiProvider;
    this.db = db;
  }

  async analyze(transcript, callData) {
    if (!transcript || transcript.trim().length < 20) {
      return {
        is_target: false,
        outcome_kind: 'none',
        summary: 'Слишком короткий разговор для анализа',
        sentiment: 'neutral',
        classification: 'wrong_number',
        quality_score: null,
        _skipped: true
      };
    }
    const systemPrompt = getCallAnalysisPrompt({
      callerNumber: callData.from_number || callData.caller_number,
      calledNumber: callData.to_number || callData.called_number,
      duration: callData.duration_seconds || callData.duration || 0,
      managerName: callData.manager_name,
      clientName: callData.client_name,
      clientCompany: callData.client_company,
      clientHistory: callData.client_history,
    });
    try {
      const completeFn = this.aiProvider.completeAnalytics || this.aiProvider.complete || this.aiProvider;
      const response = await completeFn({
        system: systemPrompt,
        messages: [{ role: 'user', content: transcript }],
        // ИНЦИДЕНТ 13.11.2026: было 3000 токенов, промпт вырос (client_card +
        // история) → reasoning-модель съедала ВСЕ 3000 на размышления,
        // finish_reason=length, content="" → «Unexpected end of JSON input».
        // 6000 даёт бюджет на reasoning + JSON, плюс отключаем reasoning у
        // модели, где провайдер это поддерживает (как в analyzePreTender).
        maxTokens: Number(process.env.CALL_ANALYSIS_MAX_TOKENS || 6000),
        temperature: 0.1,
        model: process.env.CALL_ANALYSIS_MODEL || 'yandex-pro',
        reasoning: { enabled: false },
      });
      const text = typeof response === 'string' ? response : (response.text || response.content || '');
      return this._parseResponse(text);
    } catch (err) {
      // Infra/provider errors must bubble to pipeline → retryable status, NOT fake ai_summary.
      const code = err && (err.code || err.status);
      const retryable = this._isRetryableError(err);
      const wrapped = new Error(err.message || 'AI analysis failed');
      wrapped.code = typeof code === 'string' ? code : (retryable ? 'provider_error' : 'unknown');
      wrapped.retryable = retryable;
      wrapped.cause = err;
      throw wrapped;
    }
  }

  _isRetryableError(err) {
    if (!err) return true;
    const code = String(err.code || '').toLowerCase();
    if (['insufficient_funds', 'rate_limit', 'timeout', 'network', 'provider_error', 'upstream_error', 'empty_response'].includes(code)) {
      return true;
    }
    if (err.status === 402 || err.status === 429 || (err.status >= 500 && err.status < 600)) return true;
    const msg = String(err.message || '');
    if (/недостаточно средств|insufficient|rate.?limit|timeout|ECONN|ETIMEDOUT|socket hang up|fetch failed|50[0-4]\b/i.test(msg)) {
      return true;
    }
    if (/auth|unauthorized|401|403|bad_request/i.test(code + ' ' + msg)) return false;
    return true; // unknown → safer to retry
  }

  _parseResponse(text) {
    let cleaned = text.trim();
    const BT3 = String.fromCharCode(96, 96, 96);
    if (cleaned.startsWith(BT3 + 'json')) cleaned = cleaned.slice(BT3.length + 4);
    else if (cleaned.startsWith(BT3)) cleaned = cleaned.slice(3);
    if (cleaned.endsWith(BT3)) cleaned = cleaned.slice(0, -3);
    cleaned = cleaned.trim();
    const jsonStart = cleaned.indexOf('{');
    if (jsonStart !== -1) {
      const jsonEnd = cleaned.lastIndexOf('}');
      cleaned = jsonEnd > jsonStart ? cleaned.slice(jsonStart, jsonEnd + 1) : cleaned.slice(jsonStart);
    }
    try {
      return this._normalizeFields(JSON.parse(cleaned));
    } catch (err) {
      // Модель часто обрезает JSON на maxTokens — пробуем закрыть хвост.
      const repaired = this._repairTruncatedJson(cleaned);
      if (repaired && repaired !== cleaned) {
        try {
          return this._normalizeFields(JSON.parse(repaired));
        } catch (_) { /* fall through */ }
      }
      const parseErr = new Error('AI JSON parse failed: ' + err.message);
      parseErr.code = 'json_parse_error';
      parseErr.retryable = true; // 1–2 retries then pipeline may mark error_final
      parseErr.raw = cleaned.slice(0, 500);
      throw parseErr;
    }
  }

  /**
   * Закрывает обрезанный JSON: незакрытую строку и скобки.
   * Не чинит мусор без `{` — только truncation.
   */
  _repairTruncatedJson(raw) {
    if (!raw || raw[0] !== '{') return null;
    let s = String(raw);
    let inString = false;
    let escape = false;
    const stack = [];
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inString) {
        if (escape) { escape = false; continue; }
        if (ch === '\\') { escape = true; continue; }
        if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
      else if (ch === '}' || ch === ']') {
        if (stack.length && stack[stack.length - 1] === ch) stack.pop();
      }
    }
    if (inString) s += '"';
    // Убрать висячую запятую перед закрытием
    s = s.replace(/,\s*$/, '');
    while (stack.length) s += stack.pop();
    return s;
  }

  _inferOutcomeKind(data) {
    const raw = String(data.outcome_kind || '').trim().toLowerCase();
    if (OUTCOME_KINDS.has(raw)) return raw;

    const cls = String(data.classification || '').toLowerCase();
    const next = Array.isArray(data.next_steps) ? data.next_steps.join(' ').toLowerCase() : '';
    const summary = String(data.summary || '').toLowerCase();
    const blob = next + ' ' + summary;

    if (cls === 'spam' || cls === 'wrong_number' || cls === 'supplier_offer') return 'none';
    if (data.is_target === false) return 'none';

    const wantsKp = /кп\b|коммерческ|цен[аыу]|стоимость|промывк|расчёт|расчет|выезд|заказ/.test(blob)
      || cls === 'new_inquiry' || cls === 'repeat_order';
    const followUp = /перезвон|узнаю|уточн|скажу|подскажу|выясн|передам|спроси/.test(blob);

    if (wantsKp) return 'lead'; // mixed KP+callback → lead
    if (data.is_target === true && followUp) return 'task';
    if (data.is_target === true) return 'task'; // safer than junk lead
    return 'none';
  }

  _normalizeFields(data) {
    const VS = ['positive', 'neutral', 'negative', 'aggressive'];
    const VU = ['critical', 'high', 'medium', 'low'];
    const VC = ['new_inquiry', 'repeat_order', 'complaint', 'warranty_claim', 'information_request', 'partnership_proposal', 'supplier_offer', 'spam', 'wrong_number'];
    const VW = ['chemical_cleaning', 'hydro_cleaning', 'hvac_maintenance', 'hvac_repair', 'hvac_installation', 'industrial_service', 'consultation', 'other'];
    const VE = ['heat_exchanger', 'boiler', 'pipeline', 'chiller', 'ahu', 'cooling_tower', 'pump', 'valve', 'other'];
    const VSRC = ['website', 'referral', 'repeat_client', 'advertisement', 'search', 'exhibition', 'cold_call'];

    const outcome_kind = this._inferOutcomeKind(data);
    let is_target = typeof data.is_target === 'boolean' ? data.is_target : null;
    if (outcome_kind === 'lead' || outcome_kind === 'task') is_target = true;
    if (outcome_kind === 'none' && is_target == null) is_target = false;

    // ПРОВЕРКА ПОЧТЫ (22.11.2026). Звонок #3335: клиент продиктовал наш адрес,
    // STT записал «Инфособака@asgarddefizservice.com», и это уехало в заявку
    // как факт. Ящика не существует, письмо ушло бы в никуда.
    // Теперь: битый адрес НЕ пишем в contact_email, а сохраняем как
    // подозрительный — оператор видит предупреждение и правит.
    const emailRaw = this._str(data.contact_email);
    let contact_email = emailRaw;
    let email_suspect = null;
    if (emailRaw) {
      try {
        const guard = require('./email-guard');
        const check = guard.analyzeEmail(emailRaw);
        if (check.suspect || !check.valid) {
          // Не пропускаем в чистое поле: пусть лучше будет пусто и
          // предупреждение, чем несуществующий адрес в карточке.
          contact_email = null;
          email_suspect = {
            raw: emailRaw,
            reason: check.reason,
            suggestion: check.suggestion || null,
          };
        }
      } catch (_) { /* проверка не должна ломать разбор */ }
    }

    return {
      company_name: this._str(data.company_name), contact_person: this._str(data.contact_person),
      contact_phone: this._str(data.contact_phone), contact_email: contact_email,
      email_suspect: email_suspect,
      // Обещание клиента прислать документы (22.11.2026). Нормализуем здесь,
      // чтобы конвейер не разбирал сырой ответ модели.
      promised_inbound: (function () {
        const p = data.promised_inbound;
        if (!p || typeof p !== 'object') return null;
        if (p.promised !== true) return null;
        const kinds = ['docs', 'request', 'email', 'other'];
        const kind = kinds.includes(String(p.kind || '')) ? String(p.kind) : 'docs';
        return { promised: true, kind: kind, note: p.note ? String(p.note).slice(0, 500) : null };
      })(),
      object_description: this._str(data.object_description),
      work_type: this._enum(data.work_type, VW), equipment_type: this._enum(data.equipment_type, VE),
      equipment_count: this._int(data.equipment_count), urgency: this._enum(data.urgency, VU),
      estimated_volume: this._str(data.estimated_volume), location: this._str(data.location),
      access_conditions: this._str(data.access_conditions), desired_timeline: this._str(data.desired_timeline),
      budget_mentioned: Boolean(data.budget_mentioned), source: this._enum(data.source, VSRC),
      summary: this._str(data.summary) || 'Резюме не сформировано',
      key_requirements: Array.isArray(data.key_requirements) ? data.key_requirements.map(String) : [],
      sentiment: this._enum(data.sentiment, VS) || 'neutral',
      is_target,
      outcome_kind,
      suggested_assignee_name: this._str(data.suggested_assignee_name),
      task_title: this._str(data.task_title),
      task_due_hint: this._str(data.task_due_hint),
      classification: this._enum(data.classification, VC),
      next_steps: Array.isArray(data.next_steps) ? data.next_steps.map(String) : [],
      quality_score: this._clamp(data.quality_score, 1, 10), quality_notes: this._str(data.quality_notes),
      company: { name: this._str(data.company_name), inn: null },
      contact: { name: this._str(data.contact_person), phone: this._str(data.contact_phone), email: this._str(data.contact_email) },
      object: { name: this._str(data.object_description), address: this._str(data.location) },
      work: { type: this._enum(data.work_type, VW), type_label: this._workTypeLabel(data.work_type), description: this._str(data.estimated_volume) },
      // Карточка клиента для CRM (13.11.2026): связываем звонок с контрагентом.
      client_card: this._normalizeClientCard(data)
    };
  }

  /**
   * Блок client_card от ИИ → плоская структура для резолва контрагента.
   * Терпим к тому, что модель может отдать null/строку вместо объекта.
   */
  _normalizeClientCard(data) {
    const raw = data && typeof data.client_card === 'object' && data.client_card
      ? data.client_card
      : {};
    const innRaw = this._str(raw.inn);
    const innDigits = innRaw ? innRaw.replace(/\D/g, '') : '';
    const inn = (innDigits.length === 10 || innDigits.length === 12) ? innDigits : null;
    const conf = String(raw.confidence || '').toLowerCase();
    return {
      company_name: this._str(raw.company_name),
      inn,
      city: this._str(raw.city),
      contact_person: this._str(raw.contact_person),
      position: this._str(raw.position),
      phone: this._str(raw.phone),
      // Что предлагали/спрашивали — ключ для уточнения веб-поиска
      // (16.11.2026: «искать не только по городу, но и по предмету»).
      offer: this._str(raw.offer),
      address_hint: this._str(raw.address_hint),
      confidence: ['high', 'medium', 'low'].includes(conf) ? conf : 'low',
      said_explicitly: raw.said_explicitly === true,
    };
  }
  _str(v) { if (v === null || v === undefined) return null; const s = String(v).trim(); return s.length > 0 ? s : null; }
  _enum(v, valid) { if (!v) return null; const s = String(v).trim().toLowerCase(); return valid.includes(s) ? s : null; }
  _int(v) { if (v === null || v === undefined) return null; const n = parseInt(v, 10); return isNaN(n) || n < 0 ? null : n; }
  _clamp(v, min, max) { if (v === null || v === undefined) return null; const n = parseInt(v, 10); if (isNaN(n)) return null; return Math.max(min, Math.min(max, n)); }

  _workTypeLabel(wt) {
    const m = { chemical_cleaning: 'Химическая очистка', hydro_cleaning: 'ГДО', hvac_maintenance: 'ТО ОВКВ', hvac_repair: 'Ремонт ОВКВ', hvac_installation: 'Монтаж ОВКВ', industrial_service: 'Промышленный сервис', consultation: 'Консультация', other: 'Прочее' };
    return m[wt] || null;
  }

  _urgencyToPriority(urgency) {
    if (urgency === 'critical' || urgency === 'high') return 'high';
    if (urgency === 'low') return 'low';
    return 'normal';
  }

  /**
   * Резолв сотрудника по имени от ИИ — СТРОГИЙ (14.12.2026).
   *
   * Дефект: стоял `LOWER(name) LIKE '%Александр%'`, и подстрока ловила
   * ОТЧЕСТВО. Звонок #3595: ИИ написал suggested_assignee_name = «Александр»,
   * резолв выбрал Сторожева Андрея Александровича (id 3457, минимальный id),
   * и поручение ушло человеку, который к звонку отношения не имеет.
   *
   * Теперь совпадение только по ЦЕЛЫМ словам:
   *  - два и более слова в запросе — каждое должно быть отдельной частью ФИО;
   *  - одно слово — только имя или фамилия (части 1–2), отчество (часть 3)
   *    не считается, иначе «Александр» снова попадёт в «Александрович»;
   *  - односложный запрос, под который подходит несколько человек, — отказ
   *    (null), а не «первый по id».
   */
  async resolveAssigneeByName(name) {
    const q = String(name || '').trim().replace(/\s+/g, ' ');
    if (!q || q.length < 3) return null;
    const parts = q.split(' ').filter(Boolean);
    try {
      if (parts.length >= 2) {
        // Сравнение по ЧАСТЯМ, с дефисом как разделителем (14.12.2026):
        // «Хосе Вилявисенсио» не совпадало с «Вилявисенсио-Мятов Хосе …»,
        // потому что фамилия через дефис — одно слово для LIKE.
        const r = await this.db.query(
          `WITH u AS (
             SELECT id, name,
                    ARRAY(
                      SELECT h FROM unnest(string_to_array(LOWER(name), ' ')) AS w,
                                    unnest(string_to_array(w, '-')) AS h
                       WHERE h <> ''
                    ) AS toks
               FROM users WHERE is_active = true
           )
           SELECT id FROM u
            WHERE LOWER(name) = LOWER($1)
               OR NOT EXISTS (
                 SELECT 1 FROM unnest($2::text[]) AS t
                  WHERE NOT EXISTS (SELECT 1 FROM unnest(u.toks) AS h WHERE h = LOWER(t))
               )
            ORDER BY CASE WHEN LOWER(name) = LOWER($1) THEN 0 ELSE 1 END, id
            LIMIT 1`,
          [q, parts]
        );
        return r.rows[0] ? r.rows[0].id : null;
      }
      // Одно слово: имя или фамилия, но НЕ отчество.
      const r = await this.db.query(
        `SELECT id FROM users
          WHERE is_active = true
            AND (
              LOWER(split_part(name, ' ', 1)) = LOWER($1)
              OR LOWER(split_part(name, ' ', 2)) = LOWER($1)
            )
          LIMIT 2`,
        [q]
      );
      if (r.rows.length !== 1) {
        if (r.rows.length > 1) {
          console.warn('[CallAnalyzer] resolveAssigneeByName: "' + q + '" неоднозначно ('
            + r.rows.length + ' кандидатов) — исполнитель не назначен по имени');
        }
        // Второй проход по ЧАСТЯМ дефисной фамилии (14.12.2026):
        // «Хосе Вилявисенсио» не совпадает ни с частью 1, ни с частью 2 —
        // ФИО хранится как «Вилявисенсио-Мятов Хосе Александр».
        const byToken = await this.db.query(
          `SELECT id FROM users
            WHERE is_active = true
              AND EXISTS (
                SELECT 1 FROM unnest(string_to_array(LOWER(name), ' ')) AS w,
                              unnest(string_to_array(w, '-')) AS h
                 WHERE h = LOWER($1)
              )
            LIMIT 2`,
          [q]
        );
        if (byToken.rows.length === 1) return byToken.rows[0].id;
        return null;
      }
      return r.rows[0].id;
    } catch (err) {
      console.warn('[CallAnalyzer] resolveAssigneeByName failed:', err.message);
      return null;
    }
  }

  async _fallbackAssigneeId(preferredUserId) {
    if (preferredUserId) return preferredUserId;
    try {
      const { getCurrentDuty } = require('./tender-registry-helpers');
      const duty = await getCurrentDuty(this.db);
      if (duty?.pm_user_id) return duty.pm_user_id;
    } catch (_) { /* ignore */ }
    try {
      const duty = await this.db.query(
        'SELECT user_id FROM user_call_status WHERE is_duty = true AND accepting = true LIMIT 1'
      );
      if (duty.rows.length) return duty.rows[0].user_id;
    } catch (_) { /* ignore */ }
    try {
      const dir = await this.db.query(
        `SELECT id FROM users
          WHERE role IN ('ADMIN','DIRECTOR_GEN','DIRECTOR_COMM') AND is_active = true
          ORDER BY id LIMIT 1`
      );
      if (dir.rows.length) return dir.rows[0].id;
    } catch (_) { /* ignore */ }
    return null;
  }

  /**
   * Найти «живую» заявку того же клиента за windowDays.
   *
   * ОБРАТНОЕ СЛИЯНИЕ (17.11.2026). Заказчик: «если письмо приходит раньше
   * звонка — добавь и в эту сторону».
   *
   * Проблема была не в отсутствии метода (он вызывается из звонков), а в том,
   * что сравнение названия шло СТРОГО: `LOWER(TRIM(customer_name)) = LOWER($)`.
   * «Хартия» и «ООО «Хартия»» — разные строки, поэтому заявка из письма
   * не находилась, когда позвонили.
   *
   * Теперь название сравнивается по НОРМАЛИЗОВАННОЙ форме:
   * выкидываем ООО/АО/ПАО/кавычки/пробелы и сравниваем только «ядро».
   * Плюс добавлен ключ по email — письмо и звонок часто связаны адресом.
   */
  async findOpenPreTenderForClient({ phone, inn, company, email, windowDays = 30 }) {
    const digits = String(phone || '').replace(/\D/g, '').slice(-10);
    const normCompany = normalizeCompanyName(company);
    const mail = String(email || '').trim().toLowerCase();

    if (!digits && !inn && !normCompany && !mail) return null;

    // 23.11.2026: поиск переведён на общую SQL-функцию (V513).
    // Раньше здесь был свой набор условий, и он расходился с тем, что
    // использует pre-tender-service.js при разборе письма: сравнение
    // названий шло по полной строке без нормализации корня, поэтому
    // «Нижегородский автокомпонент» (звонок) и «Нижегородские
    // Автокомпоненты» (письмо) считались разными клиентами.
    // Теперь одна функция на все шесть точек создания заявки.
    try {
      const r = await this.db.query(
        `SELECT pt.id, pt.work_title, pt.work_description, pt.status,
                pt.created_at, pt.assigned_to, pt.customer_inn,
                pt.customer_email, pt.contact_phone, pt.customer_name
           FROM pre_tender_requests pt
          WHERE pt.id = find_duplicate_pre_tender($1, $2, $3, $4, $5)`,
        [digits || null, inn ? String(inn).trim() : null, company || null, mail || null,
         Number(windowDays) || 30]
      );
      if (r.rows.length) return r.rows[0];
    } catch (err) {
      // Функции может не быть до применения миграции — падать нельзя.
      if (!/does not exist/i.test(err.message)) {
        console.warn('[CallAnalyzer] dedup lookup failed:', err.message);
      }
    }
    return null;
  }

  async appendCallToPreTender(ptId, { summary, at }) {
    if (!ptId) return false;
    const when = at ? new Date(at) : new Date();
    const stamp = when.toLocaleString('ru-RU', {
      day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
      timeZone: 'Europe/Moscow'
    });
    const line = `Звонок ${stamp}: ${String(summary || 'без резюме').slice(0, 400)}`;
    try {
      await this.db.query(
        `UPDATE pre_tender_requests
            SET work_description = CASE
                  WHEN COALESCE(work_description, '') = '' THEN $2
                  ELSE work_description || chr(10) || $2
                END,
                updated_at = NOW()
          WHERE id = $1`,
        [ptId, line]
      );
      return true;
    } catch (err) {
      console.warn('[CallAnalyzer] append to pre-tender failed:', err.message);
      return false;
    }
  }

  /**
   * Кому назначить заявку из звонка.
   *
   * Заявку берут только PM и HEAD_PM — в маркетплейсе именно эти роли
   * (pre_tenders.js: PM_ROLES_MARKETPLACE = ['PM', 'HEAD_PM']). Если назначить
   * заявку сотруднику с другой ролью, она не появится в маркетплейсе
   * (там assigned_to IS NULL) и зависнет без владельца.
   *
   * @returns {number|null} id РП либо null (заявка уйдёт в маркетплейс)
   */
  async _resolveLeadAssignee(userId, db) {
    if (!userId) return null;
    try {
      const { rows } = await db.query('SELECT id, role FROM users WHERE id = $1', [userId]);
      if (!rows.length) return null;
      const role = String(rows[0].role || '').toUpperCase();
      if (role === 'PM' || role === 'HEAD_PM') return rows[0].id;
      // Не РП: заявка в маркетплейс, владельца определит тот, кто заберёт.
      return null;
    } catch (_) {
      // Не смогли прочитать роль — безопаснее отдать в маркетплейс,
      // чем назначить не тому.
      return null;
    }
  }

  async createDraftLead(ar, callId, managerId) {
    const kind = ar.outcome_kind || (ar.is_target ? 'lead' : 'none');
    if (kind !== 'lead' && !ar.is_target) return null;
    const db = this.db;
    const cn = ar.company_name || (ar.company && ar.company.name) || null;
    const ctn = ar.contact_person || (ar.contact && ar.contact.name) || null;
    const ctp = ar.contact_phone || (ar.contact && ar.contact.phone) || null;
    const cte = ar.contact_email || (ar.contact && ar.contact.email) || null;
    const od = ar.object_description || (ar.object && ar.object.name) || null;
    const loc = ar.location || (ar.object && ar.object.address) || ar.dadata_region || null;
    const wtl = ar.work ? (ar.work.type_label || this._workTypeLabel(ar.work.type)) : this._workTypeLabel(ar.work_type);
    const tt = wtl || 'Прочее';
    const workTitle = ([tt, od].filter(Boolean).join(' — ') || 'Заявка из звонка').slice(0, 200);
    const workDescription = [
      ar.estimated_volume || (ar.work && ar.work.description),
      od ? 'Объект: ' + od : null,
      loc ? 'Адрес: ' + loc : null,
      ar.desired_timeline ? 'Сроки: ' + ar.desired_timeline : null,
      ar.access_conditions ? 'Условия доступа: ' + ar.access_conditions : null,
      ar.key_requirements && ar.key_requirements.length > 0 ? 'Требования: ' + ar.key_requirements.join('; ') : null
    ].filter(Boolean).join('. ') || null;

    let callMeta = null;
    try {
      const c = await db.query(
        `SELECT from_number, to_number, caller_number, client_number, call_type, direction,
                client_inn
           FROM call_history WHERE id = $1`,
        [callId]
      );
      callMeta = c.rows[0] || null;
    } catch (_) { /* не критично */ }
    const direction = callMeta && (callMeta.direction || callMeta.call_type);
    const callerPhone = (callMeta && (callMeta.client_number
      || (direction === 'outbound' ? callMeta.to_number : callMeta.from_number)
      || callMeta.caller_number)) || ctp;

    // ВЛАДЕЛЕЦ ЗАЯВКИ — ТОЛЬКО РП (22.11.2026).
    // Раньше писали assigned_to = managerId, то есть тому, кто ответил. Но
    // заявки из маркетплейса берут только PM и HEAD_PM (pre_tenders.js:
    // PM_ROLES_MARKETPLACE). Если трубку взял HEAD_TO или TO (например Хосе),
    // заявка доставалась тому, кто её взять не может, и в маркетплейс НЕ
    // попадала — там условие assigned_to IS NULL. Заявка зависала.
    //
    // Теперь: ответивший не РП -> assigned_to = NULL, заявка уходит в
    // маркетплейс. Владельца определит тот, кто её заберёт.
    const assigneeId = await this._resolveLeadAssignee(managerId, db);

    // ИСПРАВЛЕНО 17.11.2026. Дубль заявок по ООО «Хартия»: #1022 из звонка и
    // #1023 из письма. Причина — заявка из звонка создалась БЕЗ ИНН, хотя
    // звонок уже был привязан к контрагенту (call_history.client_inn).
    // Брали ИНН только из ответа ИИ (ar.customer_inn). Если модель не
    // расслышала номер, поле оставалось пустым, и последующее письмо с ИНН
    // не находило эту заявку при дедупликации.
    //
    // Теперь: ИИ → связанный контрагент звонка → звонок по номеру.
    let resolvedInn = ar.customer_inn || (ar.company && ar.company.inn) || null;
    if (!resolvedInn && callMeta && callMeta.client_inn) {
      resolvedInn = String(callMeta.client_inn).replace(/\D/g, '') || null;
    }
    if (!resolvedInn) {
      // Контрагент мог быть уже заведён по этому номеру раньше.
      try {
        const { findCustomerByPhone: findCust } = require('./call-client-link');
        if (typeof findCust === 'function') {
          const cust = await findCust(db, callerPhone);
          if (cust && cust.inn) resolvedInn = String(cust.inn).replace(/\D/g, '') || null;
        }
      } catch (_) { /* не критично */ }
    }

    // ОБРАТНОЕ СЛИЯНИЕ (17.11.2026). Если заявка пришла из ПИСЬМА, у неё есть
    // customer_email, а у звонка — нет. Достаём почту контрагента по ИНН,
    // чтобы поиск дубля сработал и по этому ключу.
    let resolvedEmail = (ar.contact_email || ar.customer_email || null);
    if (!resolvedEmail && resolvedInn) {
      try {
        const e = await db.query('SELECT email FROM customers WHERE inn = $1 LIMIT 1', [resolvedInn]);
        if (e.rows[0] && e.rows[0].email) resolvedEmail = String(e.rows[0].email).trim();
      } catch (_) { /* не критично */ }
    }

    try {
      const existing = await this.findOpenPreTenderForClient({
        phone: callerPhone || ctp,
        inn: resolvedInn,
        company: cn,
        email: resolvedEmail,
        windowDays: 30
      });
      if (existing && existing.id) {
        await db.query(
          'UPDATE call_history SET pre_tender_id = $1, updated_at = NOW() WHERE id = $2',
          [existing.id, callId]
        );
        await this.appendCallToPreTender(existing.id, { summary: ar.summary });
        console.log('[CallAnalyzer] Call #' + callId + ' appended to existing pre-tender #' + existing.id);
        return existing.id;
      }
    } catch (err) {
      console.warn('[CallAnalyzer] dedup step skipped:', err.message);
    }

    try {
      const r = await db.query(
        `INSERT INTO pre_tender_requests (
           source_type, customer_name, customer_email, customer_inn,
           contact_person, contact_phone, work_description, work_location,
           work_title, ai_work_type, ai_summary, ai_color,
           status, created_by, assigned_to, has_documents, created_at, updated_at
         ) VALUES (
           'phone', $1, $2, $3,
           $4, $5, $6, $7,
           $8, $9, $10, 'yellow',
           'new', $11, $12, false, NOW(), NOW()
         ) RETURNING id`,
        [
          cn || 'Из звонка',
          cte,
          resolvedInn,
          ctn,
          ctp || callerPhone || null,
          workDescription,
          loc,
          workTitle,
          tt.slice(0, 200),
          ar.summary || null,
          managerId || null,      // created_by — кто создал (любая роль)
          assigneeId              // assigned_to — только РП либо NULL
        ]
      );
      const ptId = r.rows[0].id;
      try {
        const { ensureDocumentFolders } = require('./pre-tender-doc-folders');
        await db.query(
          'UPDATE pre_tender_requests SET document_folders = $1 WHERE id = $2',
          [JSON.stringify(ensureDocumentFolders(null)), ptId]
        );
      } catch (_) { /* folders optional */ }
      // КАРТОЧКА ЛИЧНОГО КАНБАНА (26.11.2026).
      //
      // Дефект: заявка из звонка создавалась в pre_tender_requests, но карточки
      // в personal_kanban_cards не было. РП открывал «Мой канбан» — там пусто,
      // хотя система писала «Заявка #1033 создана». Через почту карточка
      // появлялась (assignPreTenderToPm/claim её создают), а через звонок —
      // нет: этот INSERT никто не дополнял.
      //
      // Условие повторяет остальные точки создания: карточка нужна только
      // когда владелец уже известен (assigned_to). Заявка без РП живёт в
      // маркетплейсе и получит карточку при claim.
      if (assigneeId) {
        try {
          const personalKanban = require('../routes/personal-kanban');
          const newSub = await personalKanban.ensureDefaultSubstages(
            db, assigneeId, 'pre_tender', 'new');
          const cIns = await db.query(
            `INSERT INTO personal_kanban_cards
                (owner_user_id, flow_type, entity_kind, entity_id, current_main_status, current_substage_id)
              VALUES ($1, 'pre_tender', 'pre_tender', $2, 'new', $3)
              ON CONFLICT (owner_user_id, entity_kind, entity_id)
                DO UPDATE SET is_closed = false, last_moved_at = NOW(), updated_at = NOW()
              RETURNING id, (xmax = 0) AS is_new`,
            [assigneeId, ptId, newSub]
          );
          const cardId = cIns.rows[0]?.id;
          if (cardId) {
            await db.query(
              `INSERT INTO personal_kanban_card_history
                  (card_id, to_main_status, moved_by, action, note)
                VALUES ($1, 'new', $2, $3, $4)`,
              [cardId, managerId || assigneeId,
                cIns.rows[0]?.is_new ? 'create' : 'reopen',
                `Заявка #${ptId} из звонка #${callId}`]
            );
          }
        } catch (cardErr) {
          // Карточка — не причина терять заявку: она уже создана.
          console.warn('[CallAnalyzer] kanban card for pre-tender failed:', cardErr.message);
        }
      }
      await db.query(
        'UPDATE call_history SET pre_tender_id = $1, updated_at = NOW() WHERE id = $2',
        [ptId, callId]
      );
      console.log('[CallAnalyzer] Pre-tender #' + ptId + ' from call #' + callId
        + (assigneeId ? ` (kanban card → ${assigneeId})` : ' (marketplace, no card)'));
      return ptId;
    } catch (err) {
      console.error('[CallAnalyzer] Failed to create pre-tender from call:', err.message);
      return null;
    }
  }

  /**
   * Поручение в «Мои задачи» после звонка (outcome_kind=task).
   */
  async createFollowupTask(ar, callId, managerId) {
    const db = this.db;
    let callMeta = null;
    // ── ИНН и e-mail из разбора (18.11.2026) ────────────────────────────
    // Ниже использовались `resolvedInn` / `resolvedEmail` — локальные
    // переменные ДРУГОГО метода (`ar` разбирает звонок). Здесь их нет,
    // поэтому создание поручения падало с ReferenceError ровно тогда,
    // когда есть открытая заявка клиента и надо взять её исполнителя.
    // Берём те же поля из `ar`: он единственный источник, доступный тут.
    const resolvedInn = ar.customer_inn || (ar.company && ar.company.inn) || null;
    const resolvedEmail = ar.contact_email || ar.customer_email || null;
    try {
      const c = await db.query(
        `SELECT id, from_number, to_number, caller_number, client_number, call_type,
                user_id, created_at, task_id, pre_tender_id,
                call_id, pbx_uid
           FROM call_history WHERE id = $1`,
        [callId]
      );
      callMeta = c.rows[0] || null;
    } catch (_) { /* ignore */ }
    if (callMeta && callMeta.task_id) {
      return { taskId: callMeta.task_id, assigneeId: managerId || (callMeta && callMeta.user_id) || null, needsAssigneeTag: false };
    }

    const byName = await this.resolveAssigneeByName(ar.suggested_assignee_name);

    // ПЕРЕВОД ЗВОНКА (19.11.2026). Жалоба: «перевёл на Морозова, а поручение
    // прилетело мне, хотя говорил Иван».
    //
    // Причина: исполнитель выбирался как byName || ptAssignee || managerId,
    // где managerId — тот, кто ПРИНЯЛ звонок первым. Перевод не учитывался:
    // в pbx_call_legs есть плечо transfer_*, но анализатор о нём не знал.
    //
    // Теперь: если разговор ушёл по переводу, поручение получает ТОТ, кому
    // перевели — он говорил с клиентом и знает суть.
    let transferTargetId = null;
    try {
      const tl = await db.query(
        `SELECT user_id
           FROM pbx_call_legs
          WHERE (call_id = $1 OR call_id = 'pbx_' || $2 OR call_id = $2)
            AND role IN ('transfer_blind', 'transfer_consult')
            AND user_id IS NOT NULL
          ORDER BY COALESCE(ended_at, started_at) DESC NULLS LAST, leg_seq DESC
          LIMIT 1`,
        [callMeta && callMeta.call_id ? callMeta.call_id : '', String(callMeta && callMeta.pbx_uid || callMeta && callMeta.call_id || '').replace(/^pbx_/, '')]
      );
      if (tl.rows[0] && tl.rows[0].user_id) transferTargetId = tl.rows[0].user_id;
    } catch (_) { /* нет плеча перевода — обычный путь */ }
    if (transferTargetId) {
      console.log(`[CallAnalyzer] call #${callId}: разговор ушёл по переводу → исполнитель ${transferTargetId}`);
    }

    // A4: если есть живая заявка клиента — предпочитаем её assigned_to
    let ptAssignee = null;
    try {
      const phoneHint = (callMeta && (callMeta.client_number || callMeta.from_number || callMeta.caller_number)) || ar.contact_phone;
      const existing = await this.findOpenPreTenderForClient({
        phone: phoneHint,
        inn: resolvedInn || ar.customer_inn || (ar.company && ar.company.inn) || null,
        company: ar.company_name || (ar.company && ar.company.name) || null,
        email: resolvedEmail,
        windowDays: 30
      });
      if (existing && existing.assigned_to) ptAssignee = existing.assigned_to;
    } catch (_) { /* ignore */ }

    // ПРИОРИТЕТ ИСПОЛНИТЕЛЯ (14.12.2026). Раньше byName стоял выше managerId,
    // и догадка ИИ («Александр») перебивала фактического участника разговора:
    // звонок #3595 принял Хосе, а поручение ушло Сторожеву.
    // Теперь: перевод → тот, кто ответил → имя от ИИ → владелец заявки.
    const preferred = transferTargetId || managerId || byName || ptAssignee || (callMeta && callMeta.user_id);
    let assigneeId = await this._fallbackAssigneeId(preferred);
    const needsAssigneeTag = !transferTargetId && !managerId && !byName && !ptAssignee && !(callMeta && callMeta.user_id);

    if (!assigneeId) {
      console.warn('[CallAnalyzer] No assignee for follow-up task, call #' + callId);
      return null;
    }

    const phone = (callMeta && (callMeta.client_number || callMeta.from_number || callMeta.caller_number)) || ar.contact_phone || '';
    const company = ar.company_name || '';
    const title = (ar.task_title
      || (ar.summary ? String(ar.summary).slice(0, 120) : null)
      || ('Поручение после звонка' + (company ? ': ' + company : ''))).slice(0, 200);

    const nextSteps = Array.isArray(ar.next_steps) && ar.next_steps.length
      ? ar.next_steps.map((s) => '• ' + s).join('\n')
      : '';
    const description = [
      ar.summary || null,
      phone ? 'Телефон: ' + phone : null,
      company ? 'Клиент: ' + company : null,
      ar.contact_person ? 'Контакт: ' + ar.contact_person : null,
      nextSteps || null,
      'Звонок #' + callId,
      'Ссылка: #/telephony?call=' + callId
    ].filter(Boolean).join('\n');

    let deadline = null;
    if (ar.task_due_hint && /час|сегодня|срочно/i.test(ar.task_due_hint)) {
      deadline = new Date(Date.now() + 4 * 60 * 60 * 1000);
    } else if (ar.urgency === 'critical' || ar.urgency === 'high') {
      deadline = new Date(Date.now() + 24 * 60 * 60 * 1000);
    } else {
      deadline = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    }

    const tags = ['звонок'];
    if (needsAssigneeTag) tags.push('нужен_исполнитель');

    const priority = this._urgencyToPriority(ar.urgency);

    try {
      const task = await db.query(
        `INSERT INTO tasks (
           title, description, assignee_id, creator_id, deadline, priority, status, tags, task_kind, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'new', $7, 'directive', NOW(), NOW())
         RETURNING id`,
        [
          title,
          description,
          assigneeId,
          managerId || assigneeId,
          deadline,
          priority,
          JSON.stringify(tags)
        ]
      );
      const taskId = task.rows[0].id;
      await db.query(
        'UPDATE call_history SET task_id = $1, updated_at = NOW() WHERE id = $2',
        [taskId, callId]
      );
      console.log('[CallAnalyzer] Follow-up task #' + taskId + ' from call #' + callId + ' → user ' + assigneeId);
      return { taskId, assigneeId, needsAssigneeTag };
    } catch (err) {
      console.error('[CallAnalyzer] Failed to create follow-up task:', err.message);
      return null;
    }
  }
}

module.exports = CallAnalyzer;
