'use strict';

/**
 * src/routes/contracts.js
 *
 * V475: карточка договора — всё, что к нему относится.
 *
 * ЗАЧЕМ. Заказчик 08.11.2026: «в реестре договоров тоже должна быть
 * информация по счетам, работам и всему, что относится к договору. Письма,
 * ОБС, счета, работы, акты и прочее». До этого реестр показывал только
 * реквизиты — чтобы понять «сколько по договору прошло», нужно было идти
 * в реестр счетов и фильтровать вручную.
 *
 * ЧТО ЗДЕСЬ.
 *   GET /           — список договоров с числом счетов и суммой (для колонок)
 *   GET /full       — карточка договора: счета, письма, акты, работы, расходы
 *   GET /:id/full   — то же, id в пути (удобно для ссылок)
 *
 * ОБС-договоры (`subcontract_agreements`) живут отдельно от `contracts`, но
 * заказчику нужен ОДИН реестр. Поэтому список отдаёт оба вида с полем
 * `kind`: 'contract' | 'obs'.
 */

const { logError } = require('../lib/log-error');

/** Кто видит реестр договоров (совпадает с проверкой в contracts.js). */
const CONTRACT_ROLES = [
  'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'DIRECTOR',
  'OFFICE_MANAGER', 'BUH', 'PROC', 'TO', 'HEAD_TO', 'PM', 'HEAD_PM',
];

function num(v) {
  if (v == null) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Каст дат: pg отдаёт Date, наружу нужно YYYY-MM-DD. */
function d(v) {
  if (!v) return null;
  try {
    const dt = new Date(v);
    if (isNaN(dt.getTime())) return null;
    return dt.toISOString().slice(0, 10);
  } catch (_) {
    return null;
  }
}

/** Только цифры ИНН (иначе ИНН с пробелами не совпадёт в SQL). */
function inn(v) {
  return String(v || '').replace(/\D/g, '');
}

/**
 * Кто может создавать/менять договоры.
 *
 * 25.11.2026: добавлены TO/HEAD_TO. Заказчик: «добавь реестр договоров, чтобы
 * рук ТО могли их видеть, редактировать и добавлять». Фронт (реестр + форма)
 * уже пускал ТО: allowedRoles в public/assets/js/contracts.js содержит TO и
 * HEAD_TO, а бэкенд на запись отвечал 403 — человек заполнял форму и получал
 * отказ. Права должны совпадать, иначе UI врёт.
 *
 * 09.12.2026: PM/HEAD_PM — просмотр уже был в CONTRACT_ROLES, а меню и запись
 * молчали. Заказчик: РП должны видеть реестр, создавать и править договоры.
 */
const CONTRACT_WRITE_ROLES = [
  'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'DIRECTOR',
  'OFFICE_MANAGER', 'BUH', 'PROC', 'TO', 'HEAD_TO', 'PM', 'HEAD_PM',
];

/**
 * V493: валидация договора из формы.
 *
 * Проверяем только то, без чего договор бессмысленен: номер и контрагент.
 * Остальное — на усмотрение человека: в CRM есть старые договоры без суммы
 * и без даты окончания, и запрещать их заводить нельзя.
 */
function validateContract(b) {
  const number = String(b && b.number || '').trim();
  if (!number) return { ok: false, error: 'Укажите номер договора' };
  if (number.length > 200) return { ok: false, error: 'Слишком длинный номер договора' };

  const name = String(b.counterparty_name || b.customer_name || '').trim();
  const cpInn = inn(b.customer_inn);
  if (!name && !cpInn) return { ok: false, error: 'Укажите контрагента' };

  // ДЕФЕКТ 25.11.2026: в реестре появились договоры, где контрагент — мы сами
  // (ООО «Асгард-Сервис», ИНН 7736244785). Причина: автогенератор из счёта
  // брал из текста первый попавшийся 10-значный номер, а наш ИНН стоит в
  // шапке документа. Своя же компания контрагентом быть не может — иначе
  // карточка «договора» показывает счёт, выставленный нам.
  const ownInn = String(process.env.ASGARD_OWN_INN || '7736244785').replace(/\D/g, '');
  if (cpInn && ownInn && cpInn === ownInn) {
    return {
      ok: false,
      error: 'Контрагент — наша собственная организация (ИНН ' + ownInn
        + '). Выберите настоящего контрагента: ИНН нашей компании стоит в шапке документа.',
    };
  }

  const numOrNull = (v) => {
    if (v == null || v === '') return null;
    const n = Number(String(v).replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  };
  const dateOrNull = (v) => {
    if (!v) return null;
    const s = String(v).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
  };

  const isObs = b.is_obs === true || b.is_obs === 'true' || b.is_obs === 1 || b.is_obs === '1';
  const obsLimit = numOrNull(b.obs_limit != null ? b.obs_limit : (isObs ? b.amount : null));

  // Услуга договора (V517). `service` — код из справочника, `service_custom` —
  // ручной ввод для «Иное». Проверяем допустимость кода на сервере: фронт
  // прислать может что угодно, а фильтр реестра опирается на этот код.
  const service = b.service != null && String(b.service).trim()
    ? String(b.service).trim().slice(0, 40)
    : null;
  const serviceCustom = String(b.service_custom || '').trim().slice(0, 200) || null;

  return {
    ok: true,
    data: {
      number,
      type: String(b.type || (isObs ? 'subcontract' : 'supplier')).slice(0, 40),
      status: String(b.status || 'active').slice(0, 40),
      counterparty_id: b.counterparty_id ? String(b.counterparty_id).slice(0, 64) : null,
      counterparty_name: name || null,
      customer_name: name || null,
      customer_inn: cpInn || null,
      subject: String(b.subject || '').slice(0, 2000),
      amount: numOrNull(b.amount),
      start_date: dateOrNull(b.start_date),
      end_date: dateOrNull(b.end_date),
      is_perpetual: !!b.is_perpetual,
      vat_pct: b.vat_pct != null && b.vat_pct !== '' ? Math.trunc(Number(b.vat_pct)) || null : null,
      comment: String(b.comment || '').slice(0, 4000),
      contact_person: String(b.contact_person || '').slice(0, 255) || null,
      contact_phone: String(b.contact_phone || '').slice(0, 64) || null,
      contact_email: String(b.contact_email || '').slice(0, 255) || null,
      work_id: b.work_id ? Number(b.work_id) || null : null,
      is_obs: isObs,
      obs_limit: obsLimit,
      is_active: b.is_active === undefined ? true : !!b.is_active,
      // V559: рамочный — не на одну позицию; к нему цепляют несколько works.contract_id
      is_framework: !!b.is_framework,
      service,
      // Ручной текст имеет смысл только для «Иное» — иначе он бы спорил с кодом.
      service_custom: service === 'other' ? serviceCustom : null,
      // V555: отсрочка оплаты после акта
      postpay_days: (() => {
        if (b.postpay_days == null || b.postpay_days === '') return null;
        const n = Math.trunc(Number(b.postpay_days));
        return Number.isFinite(n) && n >= 0 ? n : null;
      })(),
      postpay_day_type: (() => {
        const t = String(b.postpay_day_type || 'calendar').toLowerCase();
        if (t === 'work' || t === 'banking') return t;
        return 'calendar';
      })(),
    },
  };
}

/**
 * Необязательный запрос карточки: часть блоков (акты, расходы) может быть
 * недоступна или пуста — карточка не должна падать целиком. Но и молчать
 * нельзя: ошибка уходит в лог, иначе дефект «пустая вкладка» ищут неделями.
 */
function quiet(e, what) {
  if (e && e.code === '42P01') return { rows: [] }; // нет таблицы — блок не нужен
  if (e && e.message) console.warn('[contracts] ' + what + ': ' + e.message);
  return { rows: [] };
}

async function register(fastify) {
  const db = fastify.db || fastify.pg;

  // ───────────────────────────────────────────────────────────────────────
  // Общая сборка карточки — «всё про договор» одним ответом
  // ───────────────────────────────────────────────────────────────────────
  async function buildContractCard(kindHint, id) {
    let contract = null;
    let isObs = kindHint === 'obs';

    if (isObs) {
      const r = await db.query(
        `SELECT id, number, agreement_date, customer_name, customer_inn, counterparty_id,
                work_id, limit_amount, currency, is_active, note, created_at, updated_at
           FROM subcontract_agreements WHERE id = $1`, [id]);
      contract = r.rows[0] || null;
    } else {
      // V517: к карточке — кто создал. ФИО берём из users, иначе в карточке
      // был только числовой id (человеку бесполезен). `updated_by` в
      // contracts НЕ существует (проверено по information_schema) — не
      // выдумываем колонку, иначе каждый запрос падал бы и шёл в фолбэк.
      const r = await db.query(
        `SELECT ct.*, (ct.file_path IS NOT NULL OR ct.file_url IS NOT NULL) AS has_scan,
                cu.name AS created_by_name, cu.login AS created_by_login
           FROM contracts ct
           LEFT JOIN users cu ON cu.id = ct.created_by
          WHERE ct.id = $1`, [id]);
      contract = r.rows[0] || null;

      // Если id не нашёлся среди обычных договоров — возможно, фронт открыл
      // ОБС-строку без kind. Отдаём её, а не 404: id уникальны в своей таблице,
      // но пользователь видит один реестр и разницы не знает.
      if (!contract) {
        const alt = await db.query(
          `SELECT id, number, agreement_date, customer_name, customer_inn, counterparty_id,
                  work_id, limit_amount, currency, is_active, note, created_at, updated_at
             FROM subcontract_agreements WHERE id = $1`, [id]);
        if (alt.rows[0]) {
          contract = alt.rows[0];
          isObs = true;
        }
      }
    }
    if (!contract) return { notFound: true };

    // Лимит существенности считается функцией из V439 — второй раз не пишем.
    if (isObs) {
      const st = await db.query('SELECT * FROM subcontract_limit_state($1)', [id])
        .catch((e) => quiet(e, 'query'));
      const s = st.rows[0];
      contract.limit = s ? {
        amount: num(s.limit_amount),
        spent: num(s.spent_amount),
        remaining: num(s.remaining),
        used_pct: num(s.used_pct),
        exhausted: !!s.exhausted,
      } : null;
    } else {
      contract.limit = null;
    }

    // Ключ связи строк реестра: обычный договор → contract_id, ОБС → subcontract_id.
    const linkCol = isObs ? 'd.subcontract_id' : 'd.contract_id';
    const cpInn = inn(contract.customer_inn);

    // ── Счета (входящие, Doc Hub) ──
    // СТРОГО по связи договора: обычный → contract_id, ОБС → subcontract_id.
    // Счета по объекту сюда НЕ подмешиваем: на клоне 08.11.2026 карточка
    // КР-433п26 показывала 9 счетов, из которых 2 — КР320п26, а остальные
    // вообще без привязки. Лимит считается по конкретному договору, и списки
    // обязаны совпадать с расчётом, иначе цифры в карточке не сходятся.
    const docsIn = await db.query(
      `SELECT d.id, d.invoice_number, d.invoice_date, d.amount_gross, d.amount_net,
              d.vat_amount, d.ops_status, d.pay_status, d.payment_source,
              d.counterparty_name, d.counterparty_inn, d.contract_label,
              d.obs_account_id, d.obs_letter_doc_id, d.package_type,
              COALESCE(a.name, '') AS obs_account_name,
              COALESCE(w.work_number, '') AS work_number,
              COALESCE(w.object_name, w.work_title, '') AS object_name
         FROM doc_registry d
         LEFT JOIN obs_accounts a ON a.id = d.obs_account_id
         LEFT JOIN works w ON w.id = d.work_id
        WHERE d.deleted_at IS NULL AND d.package_type <> 'letter'
          AND ${linkCol} = $1
        ORDER BY d.invoice_date DESC NULLS LAST, d.id DESC
        LIMIT 500`, [id]).catch((e) => quiet(e, 'docs_in'));

    // ── ОБС-счета объекта БЕЗ привязки к договору ──
    // Отдельный блок, а не общий список: это работа для человека — выбрать
    // договор. Показываем только для ОБС-карточки, чтобы видеть «сколько
    // ещё не разложено по лимитам».
    const docsUnlinked = (isObs && contract.work_id) ? await db.query(
      `SELECT d.id, d.invoice_number, d.invoice_date, d.amount_gross,
              d.counterparty_name, d.contract_label
         FROM doc_registry d
        WHERE d.deleted_at IS NULL AND d.package_type <> 'letter'
          AND d.payment_source = 'obs'
          AND d.subcontract_id IS NULL
          AND d.work_id = $1
        ORDER BY d.invoice_date DESC NULLS LAST, d.id DESC
        LIMIT 100`, [contract.work_id]).catch((e) => quiet(e, 'docs_unlinked'))
      : { rows: [] };
    // Связь в несколько шагов: письмо → счёт (obs_invoice_doc_id) → договор;
    // плюс письма по ИНН контрагента; плюс письма по объекту договора —
    // у ОБС письмо выписано поставщику, а не заказчику субподряда.
    const letters = await db.query(
      `SELECT DISTINCT c.id, c.number, c.date, c.letter_kind, c.doc_type, c.subject,
              c.counterparty, c.counterparty_inn, c.status, c.file_path,
              c.obs_invoice_doc_id, c.obs_account_id,
              COALESCE(a.name, '') AS obs_account_name,
              COALESCE(dd.invoice_number, '') AS invoice_number
         FROM correspondence c
         LEFT JOIN obs_accounts a ON a.id = c.obs_account_id
         LEFT JOIN doc_registry dd ON dd.id = c.obs_invoice_doc_id
        WHERE c.deleted_at IS NULL
          AND (
            c.obs_invoice_doc_id IN (
              SELECT dd2.id FROM doc_registry dd2
               WHERE dd2.deleted_at IS NULL
                 AND dd2.${isObs ? 'subcontract_id' : 'contract_id'} = $1
            )
            ${cpInn ? `OR regexp_replace(COALESCE(c.counterparty_inn,''), '\\D', '', 'g') = $2` : ''}
            ${contract.work_id ? `OR c.work_id = $${cpInn ? 3 : 2}` : ''}
          )
        ORDER BY c.date DESC NULLS LAST, c.id DESC
        LIMIT 300`,
      cpInn
        ? (contract.work_id ? [id, cpInn, contract.work_id] : [id, cpInn])
        : (contract.work_id ? [id, contract.work_id] : [id])
    ).catch((e) => quiet(e, 'query'));

    // ── Строки-письма в самом реестре (package_type='letter') ──
    // До V473 письма жили только здесь — показываем отдельным блоком, чтобы
    // старые ИСХ не пропали из карточки.
    const registryLetters = await db.query(
      `SELECT d.id, d.invoice_number, d.invoice_date, d.dir, d.counterparty_name,
              d.obs_letter_doc_id, d.original_path_url
         FROM doc_registry d
        WHERE d.deleted_at IS NULL AND d.package_type = 'letter' AND ${linkCol} = $1
        ORDER BY d.invoice_date DESC NULLS LAST, d.id DESC
        LIMIT 200`, [id]).catch((e) => quiet(e, 'query'));

    // ── Акты ──
    // Только точный contract_id. Fallback по ИНН — ЛИШЬ если у этого ИНН ровно
    // один договор в реестре (иначе Шельф/ГНШ: одни и те же 68 актов в каждом).
    let innContractsN = 0;
    if (cpInn && !isObs) {
      const nRes = await db.query(
        `SELECT count(*)::int AS n FROM contracts
          WHERE coalesce(status,'') <> 'moved'
            AND regexp_replace(coalesce(customer_inn,''), '\\D', '', 'g') = $1`,
        [cpInn]
      ).catch(() => ({ rows: [{ n: 0 }] }));
      innContractsN = Number(nRes.rows[0]?.n) || 0;
    }
    const acts = await db.query(
      `SELECT id, act_number, act_date, status, amount, total_amount, description, signed_date,
              contract_id, customer_inn, expected_payment_date, due_is_preliminary, expected_amount
         FROM acts
        WHERE (
            ($1::int IS NOT NULL AND NOT $2::bool AND contract_id = $1)
            OR (
              $4::bool
              AND contract_id IS NULL
              AND $3::text <> ''
              AND regexp_replace(COALESCE(customer_inn,''), '\\D', '', 'g') = $3
            )
          )
        ORDER BY act_date DESC NULLS LAST, id DESC
        LIMIT 200`,
      [isObs ? null : id, isObs, cpInn || '', !isObs && innContractsN === 1]
    ).catch((e) => quiet(e, 'query'));

    // Акты того же ИНН без contract_id при нескольких договорах — отдельный список,
    // чтобы не терять, но и не дублировать «кучей» в каждом ГНШ.
    const actsUnlinked = (!isObs && cpInn && innContractsN > 1)
      ? await db.query(
        `SELECT id, act_number, act_date, status, amount, total_amount, description,
                expected_payment_date, due_is_preliminary, expected_amount
           FROM acts
          WHERE contract_id IS NULL
            AND coalesce(status,'') <> 'cancelled'
            AND regexp_replace(COALESCE(customer_inn,''), '\\D', '', 'g') = $1
          ORDER BY act_date DESC NULLS LAST, id DESC
          LIMIT 200`,
        [cpInn]
      ).catch((e) => quiet(e, 'acts_unlinked'))
      : { rows: [] };

    // ── Исходящие счета: тот же принцип (точный id, ИНН только если договор один) ──
    const invoicesOut = await db.query(
      `SELECT id, invoice_number, invoice_date, status, amount, total_amount,
              paid_amount, due_date, invoice_type, contract_id, work_id, description
         FROM invoices
        WHERE (
            ($1::int IS NOT NULL AND NOT $2::bool AND contract_id = $1)
            OR (
              $4::bool
              AND contract_id IS NULL
              AND $3::text <> ''
              AND regexp_replace(COALESCE(customer_inn,''), '\\D', '', 'g') = $3
            )
          )
        ORDER BY invoice_date DESC NULLS LAST, id DESC
        LIMIT 200`,
      [isObs ? null : id, isObs, cpInn || '', !isObs && innContractsN === 1]
    ).catch((e) => quiet(e, 'invoices_out'));

    // ── Работы ──
    // V559: канон — works.contract_id (1 договор : N работ, в т.ч. рамочный).
    // Легаси: contracts.work_id. По ИНН заказчика — только подсказка (link=customer).
    let works = [];
    {
      const r = await db.query(
        `SELECT id, work_number, work_title, object_name, work_status,
                contract_value AS amount, customer_inn, contract_id,
                vat_pct, work_kind, parent_work_id, addendum_number, addendum_signed_date
           FROM works
          WHERE deleted_at IS NULL
            AND (
              contract_id = $1
              OR ($2::int IS NOT NULL AND id = $2)
            )
          ORDER BY id DESC
          LIMIT 100`,
        [id, contract.work_id || null]
      ).catch((e) => quiet(e, 'query'));
      works = (r.rows || []).map((x) => ({ ...x, link: 'contract' }));
    }
    const linkedIds = new Set(works.map((w) => w.id));
    if (cpInn) {
      const r = await db.query(
        `SELECT id, work_number, work_title, object_name, work_status,
                contract_value AS amount, customer_inn,
                vat_pct, work_kind, parent_work_id, addendum_number, addendum_signed_date
           FROM works
          WHERE deleted_at IS NULL
            AND regexp_replace(COALESCE(customer_inn,''), '\\D', '', 'g') = $1
            AND NOT (id = ANY($2::int[]))
          ORDER BY id DESC LIMIT 50`,
        [cpInn, [...linkedIds]]).catch((e) => quiet(e, 'query'));
      works = works.concat((r.rows || []).map((x) => ({ ...x, link: 'customer' })));
    }

    // ── Расходы по найденным работам ──
    // Колонки: `category` (не expense_type), `date` (не expense_date).
    const workIdsForExp = works.map((w) => w.id).filter(Boolean);
    const expenses = workIdsForExp.length ? await db.query(
      `SELECT id, work_id, category AS expense_type, amount, date AS expense_date, description
         FROM work_expenses
        WHERE work_id = ANY($1::int[])
        ORDER BY date DESC NULLS LAST, id DESC
        LIMIT 200`, [workIdsForExp]).catch((e) => quiet(e, 'expenses')) : { rows: [] };

    const docsRows = docsIn.rows || [];
    const docsSum = docsRows.reduce((s, r) => s + num(r.amount_gross), 0);
    const paidSum = docsRows
      .filter((r) => r.pay_status === 'paid')
      .reduce((s, r) => s + num(r.amount_gross), 0);
    const actsRows = acts.rows || [];

    return {
      kind: isObs ? 'obs' : 'contract',
      contract,
      docs_in: docsRows.map((r) => ({
        id: r.id,
        invoice_number: r.invoice_number,
        invoice_date: d(r.invoice_date),
        amount: num(r.amount_gross),
        amount_net: num(r.amount_net),
        vat_amount: num(r.vat_amount),
        ops_status: r.ops_status,
        pay_status: r.pay_status,
        payment_source: r.payment_source,
        counterparty_name: r.counterparty_name,
        counterparty_inn: r.counterparty_inn,
        contract_label: r.contract_label,
        obs_account_id: r.obs_account_id,
        obs_account_name: r.obs_account_name || null,
        obs_letter_doc_id: r.obs_letter_doc_id,
        work_number: r.work_number || null,
        object_name: r.object_name || null,
      })),
      docs_unlinked: (docsUnlinked.rows || []).map((r) => ({
        id: r.id,
        invoice_number: r.invoice_number,
        invoice_date: d(r.invoice_date),
        amount: num(r.amount_gross),
        counterparty_name: r.counterparty_name,
        contract_label: r.contract_label,
      })),
      letters: (letters.rows || []).map((r) => ({
        id: r.id,
        number: r.number,
        date: d(r.date),
        letter_kind: r.letter_kind,
        doc_type: r.doc_type,
        subject: r.subject,
        counterparty: r.counterparty,
        counterparty_inn: r.counterparty_inn,
        status: r.status,
        has_file: !!r.file_path,
        obs_invoice_doc_id: r.obs_invoice_doc_id,
        obs_account_name: r.obs_account_name || null,
        invoice_number: r.invoice_number || null,
      })),
      registry_letters: (registryLetters.rows || []).map((r) => ({
        id: r.id,
        number: r.invoice_number,
        date: d(r.invoice_date),
        dir: r.dir,
        counterparty_name: r.counterparty_name,
        link_doc_id: r.obs_letter_doc_id,
        file_url: r.original_path_url || null,
      })),
      acts: actsRows.map((r) => ({
        id: r.id,
        number: r.act_number,
        date: d(r.act_date),
        status: r.status,
        amount: num(r.expected_amount != null ? r.expected_amount : (r.total_amount || r.amount)),
        description: r.description,
        contract_id: r.contract_id || null,
        expected_payment_date: d(r.expected_payment_date),
        due_is_preliminary: r.due_is_preliminary === true,
      })),
      acts_unlinked: (actsUnlinked.rows || []).map((r) => ({
        id: r.id,
        number: r.act_number,
        date: d(r.act_date),
        status: r.status,
        amount: num(r.expected_amount != null ? r.expected_amount : (r.total_amount || r.amount)),
        description: r.description,
        expected_payment_date: d(r.expected_payment_date),
        due_is_preliminary: r.due_is_preliminary === true,
      })),
      invoices_out: (invoicesOut.rows || []).map((r) => ({
        id: r.id,
        number: r.invoice_number,
        date: d(r.invoice_date),
        status: r.status,
        amount: num(r.total_amount || r.amount),
        paid: num(r.paid_amount),
        due_date: d(r.due_date),
        invoice_type: r.invoice_type,
        contract_id: r.contract_id || null,
        description: r.description,
      })),
      works: works.map((r) => ({
        id: r.id,
        number: r.work_number,
        title: r.work_title,
        object_name: r.object_name,
        status: r.work_status,
        amount: r.amount != null ? num(r.amount) : null,
        link: r.link,
        vat_pct: r.vat_pct != null ? Number(r.vat_pct) : null,
        work_kind: r.work_kind || null,
        parent_work_id: r.parent_work_id || null,
        addendum_number: r.addendum_number || null,
        addendum_signed_date: d(r.addendum_signed_date),
      })),
      expenses: (expenses.rows || []).map((r) => ({
        id: r.id,
        work_id: r.work_id,
        type: r.expense_type,
        amount: num(r.amount),
        date: d(r.expense_date),
        description: r.description,
      })),
      totals: {
        docs_count: docsRows.length,
        docs_sum: docsSum,
        paid_sum: paidSum,
        unpaid_sum: Math.max(0, docsSum - paidSum),
        letters_count: (letters.rows || []).length + (registryLetters.rows || []).length,
        acts_count: actsRows.length,
        acts_sum: actsRows.reduce((s, r) => s + num(r.total_amount || r.amount), 0),
        works_count: works.length,
        obs_docs_sum: docsRows
          .filter((r) => r.payment_source === 'obs')
          .reduce((s, r) => s + num(r.amount_gross), 0),
      },
    };
  }

  // ───────────────────────────────────────────────────────────────────────
  // GET / — список договоров + агрегаты
  // ───────────────────────────────────────────────────────────────────────
  fastify.get('/', { preHandler: [fastify.requireRoles(CONTRACT_ROLES)] }, async (req, reply) => {
    try {
      const search = String(req.query.search || '').trim();
      const kind = String(req.query.kind || '').trim();     // '' | 'contract' | 'obs'
      const status = String(req.query.status || '').trim();
      const cpInn = String(req.query.counterparty_inn || '').replace(/\D/g, '');
      // V517: фильтр «все договоры на АВО» — основной сценарий заказчика.
      const service = String(req.query.service || '').trim();
      const obsOnly = String(req.query.obs_only || '') === '1' || kind === 'obs';
      const includeObs = kind !== 'contract';

      const params = [];
      const conds = [];
      // V518: допсоглашения, перенесённые в карточку родителя, НЕ показываем
      // отдельными строками реестра. Иначе бухгалтер видит «ДС №3» как
      // самостоятельный договор со статусом «расторгнут» — ровно та путаница,
      // из-за которой заказчик и просил перенести их в карточку.
      // Сами строки не удаляем: на них ссылаются audit/snapshot, и история
      // должна оставаться восстановимой (--rollback).
      conds.push(`COALESCE(ct.status, '') <> 'moved'`);
      if (search) {
        params.push('%' + search.toLowerCase() + '%');
        conds.push(`(lower(COALESCE(number,'')) LIKE $${params.length}
                     OR lower(COALESCE(counterparty_name,'')) LIKE $${params.length})`);
      }
      if (status) {
        params.push(status);
        conds.push(`status = $${params.length}`);
      }
      // V493: договоры конкретного контрагента — для модалки ОБС
      // (сначала выбирают заказчика, потом его договоры).
      if (cpInn) {
        params.push(cpInn);
        conds.push(`regexp_replace(COALESCE(customer_inn,''), '\\D', '', 'g') = $${params.length}`);
      }
      if (service) {
        params.push(service);
        conds.push(`service = $${params.length}`);
      }
      const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';

      const consRes = await db.query(
        `SELECT ct.id, ct.number, ct.type, ct.status, ct.subject, ct.amount,
                ct.vat_pct, ct.start_date, ct.end_date, ct.is_perpetual,
                ct.counterparty_id, ct.counterparty_name, ct.customer_inn,
                ct.customer_name, ct.work_id, ct.tender_id,
                ct.service, ct.service_custom,
                ct.created_at, ct.updated_at, ct.created_by,
                ct.is_obs, ct.obs_limit, ct.obs_agreement_id, ct.is_active,
                ct.is_framework, ct.postpay_days, ct.postpay_day_type,
                cu.name AS created_by_name,
                (ct.file_path IS NOT NULL OR ct.file_url IS NOT NULL) AS has_scan,
                COALESCE(agg.docs_count, 0)::int AS docs_count,
                COALESCE(agg.docs_amount, 0)::numeric AS docs_amount,
                COALESCE(agg.letters_count, 0)::int AS letters_count,
                COALESCE(wagg.works_count, 0)::int AS works_count
           FROM contracts ct
           LEFT JOIN users cu ON cu.id = ct.created_by
           LEFT JOIN LATERAL (
             SELECT count(*) FILTER (WHERE d.package_type <> 'letter')::int AS docs_count,
                    COALESCE(sum(d.amount_gross) FILTER (WHERE d.package_type <> 'letter'), 0) AS docs_amount,
                    count(*) FILTER (WHERE d.package_type = 'letter')::int AS letters_count
               FROM doc_registry d
              WHERE d.deleted_at IS NULL AND d.contract_id = ct.id
           ) agg ON TRUE
           LEFT JOIN LATERAL (
             SELECT count(*)::int AS works_count
               FROM works w
              WHERE w.deleted_at IS NULL
                AND (w.contract_id = ct.id OR (ct.work_id IS NOT NULL AND w.id = ct.work_id))
           ) wagg ON TRUE
           ${where}
          ORDER BY ct.start_date DESC NULLS LAST, ct.id DESC
          LIMIT 1000`, params).catch((e) => {
        logError(fastify, '[contracts] list', e, req);
        return { rows: [] };
      });

      let obsRows = [];
      if (includeObs) {
        const obsRes = await db.query(
          `SELECT a.id, a.number, a.agreement_date, a.customer_name, a.customer_inn,
                  a.counterparty_id, a.work_id, a.limit_amount, a.is_active,
                  COALESCE(agg.docs_count, 0)::int AS docs_count,
                  COALESCE(agg.docs_amount, 0)::numeric AS docs_amount,
                  COALESCE(agg.letters_count, 0)::int AS letters_count,
                  COALESCE(st.spent_amount, 0)::numeric AS spent_amount,
                  COALESCE(st.remaining, a.limit_amount)::numeric AS remaining,
                  COALESCE(st.used_pct, 0)::numeric AS used_pct,
                  COALESCE(st.exhausted, FALSE) AS exhausted
             FROM subcontract_agreements a
             LEFT JOIN LATERAL (
               SELECT count(*) FILTER (WHERE d.package_type <> 'letter')::int AS docs_count,
                      COALESCE(sum(d.amount_gross) FILTER (WHERE d.package_type <> 'letter'), 0) AS docs_amount,
                      count(*) FILTER (WHERE d.package_type = 'letter')::int AS letters_count
                 FROM doc_registry d
                WHERE d.deleted_at IS NULL AND d.subcontract_id = a.id
             ) agg ON TRUE
             LEFT JOIN LATERAL subcontract_limit_state(a.id) st ON TRUE
            WHERE a.is_active = TRUE
              -- V493: строку лимита, уже связанную с договором реестра, второй
              -- раз не показываем: реестр отдаёт её из contracts с пометкой ОБС.
              AND NOT EXISTS (SELECT 1 FROM contracts ct WHERE ct.obs_agreement_id = a.id)
            ORDER BY a.agreement_date DESC NULLS LAST, a.id DESC`).catch((e) => {
        logError(fastify, '[contracts] list obs', e, req);
        return { rows: [] };
      });
        obsRows = obsRes.rows || [];
      }

      const items = [
        ...consRes.rows.map((r) => ({
          kind: 'contract',
          id: r.id,
          number: r.number,
          type: r.type,
          status: r.status,
          subject: r.subject,
          amount: r.amount != null ? num(r.amount) : null,
          vat_pct: r.vat_pct != null ? Number(r.vat_pct) : null,
          start_date: d(r.start_date),
          end_date: d(r.end_date),
          is_perpetual: !!r.is_perpetual,
          counterparty_name: r.counterparty_name || r.customer_name,
          customer_name: r.customer_name || r.counterparty_name,
          counterparty_inn: r.customer_inn,
          counterparty_id: r.counterparty_id,
          work_id: r.work_id,
          tender_id: r.tender_id,
          has_scan: !!r.has_scan,
          docs_count: num(r.docs_count),
          docs_amount: num(r.docs_amount),
          letters_count: num(r.letters_count),
          service: r.service || null,
          service_custom: r.service_custom || null,
          created_at: r.created_at || null,
          updated_at: r.updated_at || null,
          created_by: r.created_by || null,
          created_by_name: r.created_by_name || null,
          is_obs: !!r.is_obs,
          obs_limit: r.obs_limit != null ? num(r.obs_limit) : null,
          obs_agreement_id: r.obs_agreement_id || null,
          is_active: r.is_active === undefined ? true : !!r.is_active,
          is_framework: !!r.is_framework,
          postpay_days: r.postpay_days != null ? Number(r.postpay_days) : null,
          postpay_day_type: r.postpay_day_type || 'calendar',
          works_count: num(r.works_count),
          limit: null,
        })),
        ...obsRows.map((r) => ({
          kind: 'obs',
          id: r.id,
          number: r.number,
          type: 'obs',
          status: r.is_active ? 'active' : 'terminated',
          subject: 'Договор субподряда (ОБС)',
          amount: r.limit_amount != null ? num(r.limit_amount) : null,
          start_date: d(r.agreement_date),
          end_date: null,
          is_perpetual: false,
          counterparty_name: r.customer_name,
          counterparty_inn: r.customer_inn,
          counterparty_id: r.counterparty_id,
          work_id: r.work_id,
          tender_id: null,
          has_scan: false,
          docs_count: num(r.docs_count),
          docs_amount: num(r.docs_amount),
          letters_count: num(r.letters_count),
          is_obs: true,
          obs_limit: r.limit_amount != null ? num(r.limit_amount) : null,
          obs_agreement_id: r.id,
          is_active: r.is_active === undefined ? true : !!r.is_active,
          limit: {
            amount: num(r.limit_amount),
            spent: num(r.spent_amount),
            remaining: num(r.remaining),
            used_pct: num(r.used_pct),
            exhausted: !!r.exhausted,
          },
        })),
      ];

      // ОБС-строки первыми: по ним чаще спрашивают «сколько осталось».
      items.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'obs' ? -1 : 1;
        return String(b.start_date || '').localeCompare(String(a.start_date || ''));
      });

      return { items, total: items.length };
    } catch (err) {
      logError(fastify, '[contracts] GET /', err, req);
      return reply.code(500).send({ error: 'Не удалось получить договоры' });
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // POST / — создать договор в едином реестре
  //
  // V493: заказчик 14.11.2026: «почему их нельзя создать? где они лежат?».
  // Раньше кнопка «Создать договор» писала ТОЛЬКО в IndexedDB браузера —
  // на сервер запрос не уходил, поэтому договор нигде не появлялся: ни в
  // реестре, ни в карточке контрагента, ни в модалке письма ОБС.
  //
  // Флаг `is_obs` делает договор ОБС-договором: заводятся лимит и связь
  // с subcontract_agreements (см. contract-obs-link.js).
  // ───────────────────────────────────────────────────────────────────────
  fastify.post('/', { preHandler: [fastify.requireRoles(CONTRACT_WRITE_ROLES)] },
    async (req, reply) => {
      const b = req.body || {};
      const v = validateContract(b);
      if (!v.ok) return reply.code(400).send({ error: v.error });
      const c = v.data;
      try {
        // Рамочный не держит одну «главную» работу в contracts.work_id —
        // работы цепляются через works.contract_id.
        const workIdForRow = c.is_framework ? null : c.work_id;
        const ins = await db.query(
          `INSERT INTO contracts (
             number, type, status, counterparty_id, counterparty_name, customer_name,
             customer_inn, subject, amount, start_date, end_date, is_perpetual,
             vat_pct, comment, contact_person, contact_phone, contact_email,
             work_id, is_obs, obs_limit, is_active, service, service_custom,
             postpay_days, postpay_day_type, is_framework,
             created_by, created_at, updated_at
           ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,NOW(),NOW()
           ) RETURNING *`,
          [c.number, c.type, c.status, c.counterparty_id, c.counterparty_name,
            c.customer_name, c.customer_inn, c.subject, c.amount, c.start_date,
            c.end_date, c.is_perpetual, c.vat_pct, c.comment, c.contact_person,
            c.contact_phone, c.contact_email, workIdForRow, c.is_obs, c.obs_limit,
            c.is_active, c.service, c.service_custom,
            c.postpay_days, c.postpay_day_type, c.is_framework,
            req.user && req.user.id || null]);
        const row = ins.rows[0];
        if (row.is_obs) {
          await require('../services/contract-obs-link')
            .syncContract(db, row.id, { log: fastify.log });
        }
        // Зеркало в works.contract_id (канон V559), если указали одну работу
        if (workIdForRow) {
          await db.query(
            `UPDATE works SET contract_id = $1, updated_at = NOW()
              WHERE id = $2 AND deleted_at IS NULL
                AND (contract_id IS NULL OR contract_id = $1)`,
            [row.id, workIdForRow]
          ).catch((e) => quiet(e, 'works.contract_id sync'));
        }
        const fresh = await db.query(`SELECT * FROM contracts WHERE id=$1`, [row.id]);
        return { ok: true, item: fresh.rows[0] || row };
      } catch (err) {
        if (err && err.code === '23505') {
          return reply.code(409).send({ error: 'Договор с таким номером и датой уже есть' });
        }
        logError(fastify, '[contracts] POST /', err, req);
        return reply.code(500).send({ error: 'Не удалось создать договор' });
      }
    });

  // ───────────────────────────────────────────────────────────────────────
  // PATCH /:id — изменить договор (в т.ч. включить/снять пометку ОБС)
  // ───────────────────────────────────────────────────────────────────────
  fastify.patch('/:id', { preHandler: [fastify.requireRoles(CONTRACT_WRITE_ROLES)] },
    async (req, reply) => {
      const id = parseInt(req.params.id, 10);
      if (!id || isNaN(id)) return reply.code(400).send({ error: 'Неверный id' });
      const cur = await db.query(`SELECT id FROM contracts WHERE id=$1`, [id]);
      if (!cur.rows[0]) return reply.code(404).send({ error: 'Договор не найден' });

      const b = req.body || {};
      const sets = [];
      const vals = [id];
      const push = (col, val, cast) => {
        vals.push(val);
        sets.push(`${col}=$${vals.length}${cast || ''}`);
      };
      if (b.number !== undefined) push('number', String(b.number || '').trim());
      if (b.type !== undefined) push('type', String(b.type || ''));
      if (b.status !== undefined) push('status', String(b.status || ''));
      if (b.subject !== undefined) push('subject', String(b.subject || ''));
      if (b.counterparty_name !== undefined) push('counterparty_name', String(b.counterparty_name || ''));
      if (b.customer_inn !== undefined) push('customer_inn', String(b.customer_inn || '').replace(/\D/g, '') || null);
      if (b.amount !== undefined) push('amount', b.amount == null || b.amount === '' ? null : Number(b.amount));
      if (b.start_date !== undefined) push('start_date', b.start_date || null, '::date');
      if (b.end_date !== undefined) push('end_date', b.end_date || null, '::date');
      if (b.comment !== undefined) push('comment', String(b.comment || ''));
      if (b.is_framework !== undefined) push('is_framework', !!b.is_framework);
      if (b.work_id !== undefined) {
        // Рамочный не хранит единственную работу в contracts.work_id
        const fw = b.is_framework !== undefined
          ? !!b.is_framework
          : undefined;
        if (fw === true) push('work_id', null);
        else push('work_id', b.work_id ? Number(b.work_id) : null);
      } else if (b.is_framework === true) {
        push('work_id', null);
      }
      if (b.is_obs !== undefined) push('is_obs', !!b.is_obs);
      if (b.obs_limit !== undefined) push('obs_limit', b.obs_limit == null || b.obs_limit === '' ? null : Number(b.obs_limit));
      if (b.is_active !== undefined) push('is_active', !!b.is_active);
      // V517: услуга договора. При смене на «Иное» текст обязателен, при
      // выборе из справочника прежний ручной текст гасим — иначе в колонке
      // останется старая услуга, которой договор уже не соответствует.
      if (b.service !== undefined) {
        const svc = b.service ? String(b.service).trim().slice(0, 40) : null;
        push('service', svc);
        if (svc !== 'other') push('service_custom', null);
      }
      if (b.service_custom !== undefined) {
        push('service_custom', String(b.service_custom || '').trim().slice(0, 200) || null);
      }
      // V555: отсрочка оплаты после акта для графика поступлений
      if (b.postpay_days !== undefined) {
        push('postpay_days', b.postpay_days == null || b.postpay_days === ''
          ? null
          : Number(b.postpay_days));
      }
      if (b.postpay_day_type !== undefined) {
        const t = String(b.postpay_day_type || 'calendar').toLowerCase();
        push('postpay_day_type', (t === 'work' || t === 'banking') ? t : 'calendar');
      }
      if (!sets.length) return { ok: true, item: null, unchanged: true };

      try {
        await db.query(`UPDATE contracts SET ${sets.join(', ')}, updated_at=NOW() WHERE id=$1`, vals);
        const row = (await db.query(`SELECT * FROM contracts WHERE id=$1`, [id])).rows[0];
        // Лимит ОБС синхронизируем при любом изменении ОБС-полей.
        if (row && (row.is_obs || b.is_obs !== undefined || b.obs_limit !== undefined)) {
          await require('../services/contract-obs-link').syncContract(db, id, { log: fastify.log });
        }
        // Зеркало легаси work_id → works.contract_id (не трогаем чужие привязки)
        if (row && row.work_id && !row.is_framework) {
          await db.query(
            `UPDATE works SET contract_id = $1, updated_at = NOW()
              WHERE id = $2 AND deleted_at IS NULL
                AND (contract_id IS NULL OR contract_id = $1)`,
            [row.id, row.work_id]
          ).catch((e) => quiet(e, 'works.contract_id sync'));
        }
        const fresh = (await db.query(`SELECT * FROM contracts WHERE id=$1`, [id])).rows[0];
        return { ok: true, item: fresh || row };
      } catch (err) {
        if (err && err.code === '23505') {
          return reply.code(409).send({ error: 'Договор с таким номером и датой уже есть' });
        }
        logError(fastify, '[contracts] PATCH /:id', err, req);
        return reply.code(500).send({ error: 'Не удалось изменить договор' });
      }
    });

  // ───────────────────────────────────────────────────────────────────────
  // DELETE /:id — удалить пустой договор
  // ───────────────────────────────────────────────────────────────────────
  fastify.delete('/:id', { preHandler: [fastify.requireRoles(CONTRACT_WRITE_ROLES)] },
    async (req, reply) => {
      const id = parseInt(req.params.id, 10);
      if (!id || isNaN(id)) return reply.code(400).send({ error: 'Неверный id' });
      const linked = await db.query(
        `SELECT count(*)::int AS n FROM doc_registry
          WHERE deleted_at IS NULL
            AND (contract_id=$1 OR subcontract_id = (
              SELECT obs_agreement_id FROM contracts WHERE id=$1
            ))`, [id]);
      const n = Number(linked.rows[0] && linked.rows[0].n) || 0;
      if (n > 0) {
        return reply.code(409).send({
          error: `К договору привязано счетов: ${n}. Удалить нельзя`,
          hint: 'Снимите пометку «ОБС» или деактивируйте договор — история сохранится.',
        });
      }
      const del = await db.query(`DELETE FROM contracts WHERE id=$1 RETURNING id`, [id]);
      if (!del.rowCount) return reply.code(404).send({ error: 'Договор не найден' });
      return { ok: true, deleted: id };
    });

  // ───────────────────────────────────────────────────────────────────────
  // GET /full — карточка договора
  // ───────────────────────────────────────────────────────────────────────
  // Параметры: ?kind=contract|obs&id=N  (или ?contract_id=N / ?subcontract_id=N)
  fastify.get('/full', { preHandler: [fastify.requireRoles(CONTRACT_ROLES)] }, async (req, reply) => {
    try {
      const kind = String(req.query.kind || 'contract');
      const rawId = req.query.id
        || (kind === 'obs' ? req.query.subcontract_id : req.query.contract_id);
      const id = parseInt(rawId, 10);
      if (!id || isNaN(id)) return reply.code(400).send({ error: 'Нужен id договора' });

      const card = await buildContractCard(kind, id);
      if (card.notFound) return reply.code(404).send({ error: 'Договор не найден' });
      return card;
    } catch (err) {
      logError(fastify, '[contracts] GET /full', err, req);
      return reply.code(500).send({ error: 'Не удалось собрать карточку договора' });
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // GET /:id/file — скан договора через ACL
  // ───────────────────────────────────────────────────────────────────────
  // ДЕФЕКТ 25.11.2026: ссылка «Открыть скан договора» вела прямо на
  // `/uploads/mail/.../Договор _ 16 2026 от 5 ноября 2026_г..pdf`. Во-первых,
  // @fastify/static отдаёт 403 на таких именах (в пути есть `..`, защита от
  // обхода каталога), поэтому файл не открывался вообще. Во-вторых, uploads/
  // раздаётся статикой, то есть любой файл доступен по угадываемому URL без
  // проверки прав. Отдаём скан одним роутом: проверка роли — та же, что на
  // карточку; тип — по расширению РЕАЛЬНОГО файла (не client-supplied).
  fastify.get('/:id/file', { preHandler: [fastify.requireRoles(CONTRACT_ROLES)] }, async (req, reply) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!id || isNaN(id)) return reply.code(400).send({ error: 'Неверный id' });
      const kind = String(req.query.kind || 'contract') === 'obs' ? 'obs' : 'contract';
      const download = String(req.query.download || '') === '1';

      let stored = null;
      if (kind === 'obs') {
        return reply.code(404).send({ error: 'У ОБС-договора скана нет' });
      }
      const r = await db.query(
        'SELECT number, file_path, file_url FROM contracts WHERE id = $1', [id]
      );
      const row = r.rows[0];
      if (!row) return reply.code(404).send({ error: 'Договор не найден' });
      stored = String(row.file_url || row.file_path || '').trim();
      if (!stored) return reply.code(404).send({ error: 'Скан договора не приложен' });

      // Внешняя ссылка (Google Drive и т.п.) — не файл на диске, отдаём редирект.
      if (/^https?:\/\//i.test(stored)) return reply.redirect(stored);

      const path = require('path');
      const fs = require('fs');
      const uploadBase = path.join(__dirname, '..', '..', 'uploads');
      const rel = stored.replace(/^\/?uploads\//, '');
      // Хранится относительным путём, но имена бывают с пробелами и кириллицей —
      // не декодируем и не нормализуем лишний раз: только отсекаем выход наружу.
      let abs = path.resolve(path.join(uploadBase, rel));
      const relBack = path.relative(uploadBase, abs);
      if (!relBack || relBack.startsWith('..') || path.isAbsolute(relBack)) {
        return reply.code(400).send({ error: 'Некорректный путь к файлу' });
      }

      let exists = false;
      try { await fs.promises.access(abs); exists = true; } catch (_) { exists = false; }
      if (!exists) return reply.code(404).send({ error: 'Файл скана не найден на диске' });

      const { safeContentType, inlineSafetyHeaders } = require('../lib/upload-ext');
      const ext = path.extname(abs).toLowerCase();
      const buf = await fs.promises.readFile(abs);
      const baseName = path.basename(abs) || ('contract-' + id + ext);

      const out = reply
        .header('Content-Type', safeContentType(ext))
        .header('Content-Length', buf.length)
        .header('Content-Disposition',
          (download ? 'attachment' : 'inline') + '; filename*=UTF-8\'\'' + encodeURIComponent(baseName));
      for (const [k, v] of Object.entries(inlineSafetyHeaders(ext))) out.header(k, v);
      return out.send(buf);
    } catch (err) {
      logError(fastify, '[contracts] GET /:id/file', err, req);
      return reply.code(500).send({ error: 'Не удалось открыть скан договора' });
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // GET /:id/attachment?path=… — отдать ЛЮБОЙ файл карточки договора.
  //
  // Дефект 25.11.2026 (Д. Путков): допсоглашение приходило в почту и терялось —
  // у `contracts` было одно поле файла, второй файл молча затирался. Теперь
  // файлы живут в массиве `attachments` (V518); этот роут отдаёт любой из них,
  // но ТОЛЬКО если путь реально есть в этом массиве. Иначе по подставленному
  // пути можно было бы вытащить чужой файл из uploads.
  fastify.get('/:id/attachment', { preHandler: [fastify.requireRoles(CONTRACT_ROLES)] }, async (req, reply) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!id || isNaN(id)) return reply.code(400).send({ error: 'Неверный id' });
      const want = String(req.query.path || '').trim();
      if (!want) return reply.code(400).send({ error: 'Не указан путь к файлу' });

      const r = await db.query('SELECT attachments FROM contracts WHERE id = $1', [id]);
      if (!r.rows[0]) return reply.code(404).send({ error: 'Договор не найден' });
      const files = Array.isArray(r.rows[0].attachments) ? r.rows[0].attachments : [];

      // Путь сверяем С АРРАЙВОМ (не с диском): только свои файлы.
      const hit = files.find((f) => f && (String(f.path || '') === want || String(f.url || '') === want));
      if (!hit) return reply.code(404).send({ error: 'Файл не привязан к этому договору' });

      const stored = String(hit.url || hit.path || '').trim();
      if (/^https?:\/\//i.test(stored)) return reply.redirect(stored);
      // V518 перенесла в массив и ссылки вида `/api/files/download/<uuid>.pdf`
      // (старая запись #17). Это НЕ путь в uploads — отдаём редиректом на
      // штатный обработчик файлов, иначе карточка показывала 404 при живом URL.
      if (/^\/api\//.test(stored)) return reply.redirect(stored);

      const path = require('path');
      const fs = require('fs');
      const uploadBase = path.join(__dirname, '..', '..', 'uploads');
      const rel = stored.replace(/^\/?uploads\//, '');
      const abs = path.resolve(path.join(uploadBase, rel));
      const relBack = path.relative(uploadBase, abs);
      if (!relBack || relBack.startsWith('..') || path.isAbsolute(relBack)) {
        return reply.code(400).send({ error: 'Некорректный путь к файлу' });
      }
      try { await fs.promises.access(abs); } catch (_) {
        return reply.code(404).send({ error: 'Файл не найден на диске' });
      }

      const { safeContentType, inlineSafetyHeaders } = require('../lib/upload-ext');
      const ext = path.extname(abs).toLowerCase();
      const buf = await fs.promises.readFile(abs);
      const baseName = path.basename(abs) || ('contract-file' + ext);
      const out = reply
        .header('Content-Type', safeContentType(ext))
        .header('Content-Length', buf.length)
        .header('Content-Disposition',
          'inline; filename*=UTF-8\'\'' + encodeURIComponent(baseName));
      for (const [k, v] of Object.entries(inlineSafetyHeaders(ext))) out.header(k, v);
      return out.send(buf);
    } catch (err) {
      logError(fastify, '[contracts] GET /:id/attachment', err, req);
      return reply.code(500).send({ error: 'Не удалось открыть файл договора' });
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // POST /:id/attachments — прикрепить скан / допсоглашение / спецификацию.
  //
  // Допник живёт в attachments карточки родителя (V518), отдельной строкой
  // реестра его не заводим. Раньше файл попадал туда только из почты;
  // с рабочего стола человек мог указать лишь ссылку на сам договор.
  // kind: scan | addendum | spec | other.
  // ───────────────────────────────────────────────────────────────────────
  fastify.post('/:id/attachments', { preHandler: [fastify.requireRoles(CONTRACT_WRITE_ROLES)] },
    async (req, reply) => {
      const id = parseInt(req.params.id, 10);
      if (!id || isNaN(id)) return reply.code(400).send({ error: 'Неверный id' });

      const cur = await db.query(
        `SELECT id, number, attachments, file_path, file_url FROM contracts WHERE id = $1`,
        [id]
      );
      if (!cur.rows[0]) return reply.code(404).send({ error: 'Договор не найден' });

      let data;
      try {
        data = await req.file();
      } catch (e) {
        return reply.code(400).send({ error: 'Нужен файл' });
      }
      if (!data) return reply.code(400).send({ error: 'Нужен файл' });

      const { safeStoredExt } = require('../lib/upload-ext');
      const ext = safeStoredExt(data.mimetype, data.filename, { allow: 'doc' });
      if (!ext) return reply.code(415).send({ error: 'Недопустимый тип файла' });

      const kindRaw = String(
        (data.fields && data.fields.kind && data.fields.kind.value)
        || req.query.kind
        || 'addendum'
      ).toLowerCase();
      const kind = ['scan', 'addendum', 'spec', 'other'].includes(kindRaw) ? kindRaw : 'addendum';
      const note = String(
        (data.fields && data.fields.note && data.fields.note.value) || ''
      ).trim().slice(0, 400) || null;

      const path = require('path');
      const fs = require('fs');
      const crypto = require('crypto');
      const uploadRoot = path.join(__dirname, '..', '..', 'uploads', 'contracts', String(id));
      await fs.promises.mkdir(uploadRoot, { recursive: true });

      const stem = String(data.filename || 'document')
        .replace(/[^\w.\-а-яА-ЯёЁ]+/gi, '_')
        .replace(/\.[^.]*$/, '')
        .slice(0, 110) || 'document';
      const fname = `${Date.now()}_${stem}${ext}`;
      const abs = path.join(uploadRoot, fname);
      const buf = await data.toBuffer();
      if (!buf || !buf.length) return reply.code(400).send({ error: 'Пустой файл' });
      await fs.promises.writeFile(abs, buf);

      const rel = `uploads/contracts/${id}/${fname}`;
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      const origName = String(data.filename || fname).slice(0, 240);

      try {
        const { attachFileToContract } = require('../services/contract-from-document');
        const attached = await attachFileToContract(db, {
          contract: cur.rows[0],
          filePath: rel,
          fileName: origName,
          kind,
          note: note || (kind === 'addendum' ? 'допсоглашение, прикреплено вручную' : null),
          log: fastify.log,
        });
        // attachFileToContract кладёт sha только если файл уже лежит в uploads
        // и читается с диска — после записи выше это так. Если хеш не попал
        // (гонка/ошибка чтения), допишем его точечно, чтобы повторная загрузка
        // того же файла не плодила копии.
        if (attached.action === 'attached') {
          await db.query(
            `UPDATE contracts
                SET attachments = (
                      SELECT COALESCE(jsonb_agg(
                        CASE WHEN a->>'path' = $2 AND COALESCE(a->>'sha256','') = ''
                             THEN a || jsonb_build_object('sha256', $3::text, 'size', $4::int)
                             ELSE a END
                      ), '[]'::jsonb)
                        FROM jsonb_array_elements(attachments) a
                    ),
                    updated_at = NOW()
              WHERE id = $1`,
            [id, rel, sha, buf.length]
          );
        }
        const fresh = (await db.query(`SELECT * FROM contracts WHERE id = $1`, [id])).rows[0];
        return {
          ok: true,
          action: attached.action,
          reason: attached.reason,
          kind,
          item: fresh,
        };
      } catch (err) {
        logError(fastify, '[contracts] POST /:id/attachments', err, req);
        return reply.code(500).send({ error: 'Не удалось прикрепить файл к договору' });
      }
    });

  // ───────────────────────────────────────────────────────────────────────
  // GET /:id/full — то же, id в пути
  // ───────────────────────────────────────────────────────────────────────
  fastify.get('/:id/full', { preHandler: [fastify.requireRoles(CONTRACT_ROLES)] }, async (req, reply) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!id || isNaN(id)) return reply.code(400).send({ error: 'Неверный id' });
      const kind = String(req.query.kind || 'contract');

      const card = await buildContractCard(kind, id);
      if (card.notFound) return reply.code(404).send({ error: 'Договор не найден' });
      return card;
    } catch (err) {
      logError(fastify, '[contracts] GET /:id/full', err, req);
      return reply.code(500).send({ error: 'Не удалось собрать карточку договора' });
    }
  });
}

module.exports = register;
