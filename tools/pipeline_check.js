'use strict';
/**
 * ЧЕК-ЛИСТ КОНВЕЙЕРА СЧЕТОВ — одна команда вместо переписки в чате.
 * ═══════════════════════════════════════════════════════════════════════════
 * Запуск:  cd /var/www/asgard-crm && node tools/pipeline_check.js
 *          (на проде; на локальном ПК читает локальную БД)
 *
 * Что проверяет (каждый пункт — PASS/FAIL с числом, не «выглядит ок»):
 *   1. Почта:   письма за 24ч, вложения без разбора, цитаты без заявок
 *   2. Счета:   дубли по номеру+сумме, наш ИНН как контрагент, счета без файла
 *   3. Позиции: заявки в очереди без позиций, расхождение суммы позиций и счёта
 *   4. НДС:     vat >= суммы, has_vat без суммы, ставки вне НК РФ
 *   5. Договоры: счета с несуществующим договором, договоры-мусор, дубли
 *   6. Согласование: «Добро» без применённой заявки, зависшие grant
 *   7. Расходы: расходы-дубли по одному счёту, счета в оплате без объекта
 *   8. Роли:    карточки в очереди директора полные, инициатор у каждой заявки
 *
 * Код выхода: 1 если есть FAIL — можно ставить в cron/CI.
 */

const ROOT = __dirname + '/..';
process.chdir(ROOT);
require(ROOT + '/node_modules/dotenv').config({ path: ROOT + '/.env' });
const { Client } = require(ROOT + '/node_modules/pg');

const OWN_INN = '7736244785';   // ООО «Асгард-Сервис»
const VAT_OK = [0, 5, 7, 10, 20, 22];

let pass = 0, fail = 0, warn = 0;
const rows = [];

function ok(section, name, detail) {
  pass++; rows.push({ section, verdict: 'PASS', name, detail: detail || '' });
}
function bad(section, name, detail) {
  fail++; rows.push({ section, verdict: 'FAIL', name, detail: detail || '' });
}
function note(section, name, detail) {
  warn++; rows.push({ section, verdict: 'WARN', name, detail: detail || '' });
}

(async () => {
  const c = new Client({
    // DB_NAME/DB_HOST/… учитываем, чтобы гонять проверку на КЛОНЕ, а не только
    // на проде. Раньше был жёстко прописан asgard_crm — локально скрипт падал
    // «database does not exist», и проверить правки до выкатки было нельзя.
    connectionString: process.env.DATABASE_URL
      || `postgres://${process.env.DB_USER || 'asgard'}:${process.env.DB_PASSWORD || '123456789'}`
        + `@${process.env.DB_HOST || 'localhost'}:${process.env.DB_PORT || 5432}`
        + `/${process.env.DB_NAME || 'asgard_crm'}`
  });
  await c.connect();
  const q = (s, p) => c.query(s, p).then((r) => r.rows);
  const one = async (s, p) => (await q(s, p))[0] || {};

  // ═══ 1. ПОЧТА ══════════════════════════════════════════════════════════
  const mails = await one(`SELECT count(*)::int n FROM emails WHERE email_date > NOW() - INTERVAL '24 hours'`);
  const crmCopy = await one(`SELECT count(*)::int n FROM emails
      WHERE email_date > NOW() - INTERVAL '24 hours' AND from_email = 'crm@asgard-service.com'`);
  const inbound = mails.n - crmCopy.n;
  ok('1. Почта', 'письма за 24ч разобраны', `всего ${mails.n}, из них рассылки CRM ${crmCopy.n}, по делу ${inbound}`);

  // Вложения-счета, до которых не дошёл разбор.
  // D-354: файл мог быть прикреплён НЕ через intake, а как вложение к строке
  // (`doc_registry.attachments`) — например, когда OCR падал и письмо разобрали
  // вручную. Это не «потеря», поэтому учитываем оба места.
  //
  // V501 (19.11.2026): «нет записи в intake» ≠ «файл потерян».
  //
  // 26.11.2026 (жалоба: «PDF без разбора — 4: ТЗ/ТУ/ПЗ»). Здесь была логическая
  // ошибка: разобранным считался только rejected с `closing_*`. А `rejected` с
  // причиной `not_invoice:*` — это ТОЖЕ осознанное решение intake: файл открыли,
  // прочитали и признали «не счёт» (ТЗ, ТУ, ПЗ, запрос КП, договор, накладная).
  // Такие документы каждый день оседали в FAIL, хотя разбирать их не нужно —
  // и настоящие потери тонули среди этого шума.
  //
  // Правило: любой rejected С НЕПУСТОЙ ПРИЧИНОЙ = обработан. Красный флаг
  // остаётся только там, где причины нет (intake упал молча) или файл вообще
  // нигде не упомянут.
  const lostAtt = await q(`
      SELECT e.id email_id, a.id att, a.filename, a.mime_type
        FROM emails e JOIN email_attachments a ON a.email_id = e.id
       WHERE e.email_date > NOW() - INTERVAL '24 hours'
         AND COALESCE(e.direction, 'inbound') = 'inbound'
         AND a.mime_type = 'application/pdf'
         AND NOT EXISTS (
           SELECT 1 FROM doc_email_intake i
            WHERE i.attachment_id = a.id
              -- rejected с ЛЮБОЙ разобранной причиной — файл обработан,
              -- просто это не счёт (ТЗ/договор/акт/наше исходящее).
              AND (i.status <> 'rejected'
                   OR COALESCE(TRIM(i.error), '') <> '')
         )
         AND NOT EXISTS (
           SELECT 1 FROM doc_registry d
            WHERE d.deleted_at IS NULL
              AND jsonb_array_length(COALESCE(d.attachments,'[]'::jsonb)) > 0
              AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(COALESCE(d.attachments,'[]'::jsonb)) x
                 WHERE x->>'attachment_id' = a.id::text
                    OR x->>'path' = a.file_path)
         )
         -- 26.11.2026: файлы с нейтральным именем (2790.pdf), которые внутри
         -- оказались НАШИМ письмом в ОБС, intake помечает own_document:letterhead.
         -- Такая запись уже есть — файл обработан, отдельный фильтр по имени
         -- больше не нужен. Фильтры по «ТЗ/ТУ/ПЗ» УБРАНЫ намеренно: по имени
         -- легко пропустить настоящий счёт (контрагент вправе назвать файл
         -- «счёт ТЗ-123.pdf»). Признак обработки — только запись intake.
       `);
  if (!lostAtt.length) ok('1. Почта', 'все PDF прошли разбор', 'вложений без intake: 0');
  else bad('1. Почта', 'PDF без разбора', `${lostAtt.length}: ` + lostAtt.map((x) => `#${x.email_id}/att${x.att}`).join(', '));

  // Цитаты без заявок (D-345): строка есть, оплаты нет — это норма, но считаем.
  const quotes = await one(`
      SELECT count(*)::int n FROM doc_registry
       WHERE deleted_at IS NULL AND created_at > NOW() - INTERVAL '24 hours'
         AND COALESCE(incomplete_reasons,'{}'::text[]) && ARRAY['quote_only_reply']::text[]`);
  if (quotes.n) note('1. Почта', 'письма-цитаты на ручном разборе', `${quotes.n} — заявка не создана (правильно, нужен оригинал)`);
  else ok('1. Почта', 'писем-цитат нет', '');

  // ═══ 2. СЧЕТА ══════════════════════════════════════════════════════════
  // Дубли: номер + сумма + дата, одинаковый контрагент — реальный дубль.
  const dupDocs = await q(`
      SELECT invoice_number, amount_gross, invoice_date, count(*)::int n, array_agg(id ORDER BY id) ids
        FROM doc_registry
       WHERE deleted_at IS NULL AND dir='in'
         AND invoice_number IS NOT NULL AND trim(invoice_number) <> ''
         AND invoice_number !~ '^[-–—._ /\\\\|]+$'
         AND invoice_date IS NOT NULL
       GROUP BY 1,2,3 HAVING count(*) > 1 ORDER BY 4 DESC LIMIT 10`);
  if (!dupDocs.length) ok('2. Счета', 'дублей по номеру+сумме+дате нет', '0 пар');
  else bad('2. Счета', 'ДУБЛИ счетов', dupDocs.map((d) => `${d.invoice_number}/${d.amount_gross} → ${d.ids.join(',')}`).join('; '));

  // ═══════════════════════════════════════════════════════════════════════
  // D-399 (08.11.2026): ДУБЛЬ, У КОТОРОГО ОДНА СТРОКА БЕЗ НОМЕРА.
  // ═══════════════════════════════════════════════════════════════════════
  // Запрос выше группирует по `invoice_number`, поэтому `NULL` не попадает
  // ни в одну группу: пара «настоящий счёт + фантом без номера» была невидима.
  //
  // Реальный случай на проде: #2197 (ООО «ИНТЕРНЕТ РЕШЕНИЯ», 3346 ₽, номер
  // 0212923137-0058, владелец Тумаева) и #2199 (та же сумма и дата, БЕЗ номера,
  // без файла, владелец Яковлев) — создан из ответа в треде. Чек-лист показывал
  // «дублей нет», хотя в реестре висели две строки на один счёт.
  //
  // Ищем пары: одинаковая сумма + одинаковая дата счёта, у одной номер есть,
  // у другой нет. Номер у «фантома» отсутствует — значит подтвердить, что это
  // ДРУГОЙ счёт, нечем, а сумма и дата совпадают. Это тревожный сигнал,
  // а не приговор: показываем пару, решение принимает человек.
  const dupNoNumber = await q(`
      SELECT a.id AS phantom_id, b.id AS real_id,
             a.amount_gross, a.invoice_date,
             COALESCE(b.invoice_number, '-') AS real_number,
             a.doc_owner_id AS phantom_owner, b.doc_owner_id AS real_owner,
             a.payment_invoice_id AS phantom_pi,
             (a.original_path_url IS NULL
              AND jsonb_array_length(COALESCE(a.attachments,'[]'::jsonb)) = 0) AS phantom_no_file
        FROM doc_registry a
        JOIN doc_registry b
          ON b.deleted_at IS NULL AND b.dir = 'in' AND b.package_type <> 'letter'
         AND b.amount_gross = a.amount_gross
         AND b.invoice_date IS NOT DISTINCT FROM a.invoice_date
         AND b.id <> a.id
         AND COALESCE(trim(b.invoice_number), '') <> ''
       WHERE a.deleted_at IS NULL AND a.dir = 'in' AND a.package_type <> 'letter'
         AND COALESCE(trim(a.invoice_number), '') = ''
         AND a.amount_gross > 0
       ORDER BY a.id DESC
       LIMIT 10`);
  if (!dupNoNumber.length) {
    ok('2. Счета', 'нет пар «счёт без номера ↔ счёт с номером»', 'проверено по сумме и дате');
  } else {
    bad('2. Счета', 'ДУБЛЬ: строка без номера при наличии счёта с номером',
      dupNoNumber.map((d) => `#${d.phantom_id} (б/н${d.phantom_no_file ? ', без файла' : ''}) ↔ ` +
        `#${d.real_id} (№${d.real_number}) на ${d.amount_gross}`).join('; '));
  }

  const ownAsCp = await one(`SELECT count(*)::int n FROM doc_registry
      WHERE deleted_at IS NULL AND counterparty_inn = $1`, [OWN_INN]);
  if (!ownAsCp.n) ok('2. Счета', 'наш ИНН не фигурирует как контрагент', `0 строк`);
  else bad('2. Счета', 'НАШ ИНН как контрагент', `${ownAsCp.n} строк — ложные поставщики`);

  // D-354: «файл есть» = путь в original_path_url ИЛИ файл в attachments
  // (ручной разбор прикрепляет именно туда).
  const noFile = await q(`SELECT id, invoice_number, counterparty_name, payment_invoice_id, incomplete_reasons
        FROM doc_registry
       WHERE deleted_at IS NULL AND dir='in' AND payment_invoice_id IS NOT NULL
         AND (original_path_url IS NULL OR original_path_url='')
         AND jsonb_array_length(COALESCE(attachments,'[]'::jsonb)) = 0
         AND NOT (COALESCE(incomplete_reasons,'{}'::text[]) && ARRAY['no_scan']::text[])`);
  if (!noFile.length) ok('2. Счета', 'у счетов в оплате есть файл (или помечен no_scan)', '0 без файла');
  else bad('2. Счета', 'счета в оплате БЕЗ файла и без пометки', noFile.map((x) => `#${x.id}`).join(', '));

  // ═══ 3. ПОЗИЦИИ ════════════════════════════════════════════════════════
  const noItems = await q(`
      SELECT pi.id, pi.amount, pi.supplier_name
        FROM payment_invoices pi
       WHERE pi.status IN ('awaiting_dir','pending_payment')
         AND jsonb_array_length(COALESCE(pi.line_items_json,'[]'::jsonb)) = 0`);
  if (!noItems.length) ok('3. Позиции', 'у всех заявок в работе есть позиции', '0 без позиций');
  else note('3. Позиции', 'заявки без позиций', noItems.map((x) => `#${x.id} (${x.amount})`).join(', '));

  // Расхождение суммы позиций и счёта больше 1 копейки.
  // Важно: OCR часто кладёт в line_items суммы БЕЗ НДС, а pi.amount — С НДС.
  // Считаем совпадением любой из вариантов: items≈gross ИЛИ items≈net (amount−vat).
  // Иначе вечный шум по нормальным счетам (напр. 477090 без НДС vs 510486.30 с НДС).
  // Сумма позиций — тем же правилом, что прод-гейт invoice-items-check
  // (sum/amount/total/total_price или quantity×unit_price). Раньше SQL брал
  // только l->>'sum' → ложный FAIL при 0 vs amount (#373–375: сумма в unit_price).
  const { sumLines: sumInvoiceLines } = require('../src/services/invoice-items-check');
  const itemDriftRows = await q(`
      SELECT pi.id, pi.amount, COALESCE(pi.vat_amount,0) AS vat_amount, pi.line_items_json
        FROM payment_invoices pi
       WHERE pi.status IN ('awaiting_dir','pending_payment')
         AND jsonb_array_length(COALESCE(pi.line_items_json,'[]'::jsonb)) > 0`);
  const drifted = itemDriftRows.filter((x) => {
    const items = sumInvoiceLines(x.line_items_json);
    x.items_sum = items;
    const gross = Number(x.amount);
    const net = gross - Number(x.vat_amount || 0);
    return Math.abs(items - gross) > 0.01 && Math.abs(items - net) > 0.01;
  });
  if (!drifted.length) ok('3. Позиции', 'сумма позиций = сумме счёта', `проверено ${itemDriftRows.length} заявок (gross или net)`);
  else {
    // С 10.11.2026 это FAIL, не warning: такие заявки нельзя согласовывать/оплачивать
    // (гейт invoice-items-check), иначе бухгалтерия работает по дырявой номенклатуре.
    bad('3. Позиции', 'сумма позиций ≠ сумме счёта', drifted.map((x) => `#${x.id}: ${x.items_sum} vs ${x.amount}`).join('; '));
  }

  // ═══ 3b. ДОСТАВКА ══════════════════════════════════════════════════════
  // V483: заявки в работе, где про доставку ничего не известно. Это WARN, а не
  // FAIL: отсутствие упоминания доставки в счёте — нормальный случай, просто
  // бухгалтерия должна уточнить, за чей счёт. Плашку «доставка?» видит человек.
  const noDelivery = await q(`
      SELECT pi.id, pi.amount, pi.supplier_name
        FROM payment_invoices pi
       WHERE pi.status IN ('awaiting_dir','pending_payment')
         AND pi.delivery_payer IS NULL`);
  if (!noDelivery.length) ok('3b. Доставка', 'у всех заявок в работе указано, за чей счёт доставка', '0 неуточнённых');
  else note('3b. Доставка', 'заявки с неуточнённой доставкой',
    noDelivery.map((x) => `#${x.id} (${x.amount})`).join(', '));

  // ═══ 4. НДС ════════════════════════════════════════════════════════════
  const vatGtGross = await one(`SELECT count(*)::int n FROM doc_registry
      WHERE deleted_at IS NULL AND amount_gross > 0 AND vat_amount > amount_gross + 0.01`);
  if (!vatGtGross.n) ok('4. НДС', 'НДС не больше суммы', '0 нарушений');
  else bad('4. НДС', 'НДС больше суммы', `${vatGtGross.n} документов`);

  const vatEqGross = await one(`SELECT count(*)::int n FROM doc_registry
      WHERE deleted_at IS NULL AND has_vat=true AND amount_gross > 0
        AND abs(vat_amount - amount_gross) < 0.01`);
  if (!vatEqGross.n) ok('4. НДС', 'НДС ≠ всей сумме', '0');
  else bad('4. НДС', 'НДС равен всей сумме', `${vatEqGross.n} — двойной НДС`);

  const vatPi = await one(`SELECT count(*)::int n FROM payment_invoices
      WHERE vat_amount > 0 AND abs(vat_amount - amount) < 0.01`);
  if (!vatPi.n) ok('4. НДС', 'в заявках НДС корректен', '0');
  else bad('4. НДС', 'в заявках НДС = сумме', `${vatPi.n}`);

  const oddRate = await q(`SELECT id, vat_rate FROM doc_registry
      WHERE deleted_at IS NULL AND vat_rate IS NOT NULL
        AND round(vat_rate * 100) NOT IN (${VAT_OK.join(',')}) LIMIT 5`);
  if (!oddRate.length) ok('4. НДС', 'ставки в пределах НК РФ', `допустимо: ${VAT_OK.join('/')}%`);
  else note('4. НДС', 'нестандартные ставки', oddRate.map((x) => `#${x.id}: ${x.vat_rate}`).join(', '));

  // ═══ 5. ДОГОВОРЫ ═══════════════════════════════════════════════════════
  const brokenLink = await one(`SELECT count(*)::int n FROM doc_registry d
      WHERE d.deleted_at IS NULL AND d.contract_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM contracts c WHERE c.id = d.contract_id)`);
  if (!brokenLink.n) ok('5. Договоры', 'ссылки на договоры целы', '0 битых');
  else bad('5. Договоры', 'битые ссылки на договоры', `${brokenLink.n}`);

  // Договоры-мусор: номер, в котором НЕТ ни одной цифры и он не похож на номер
  // («+», «да», «ещё нет», «Услуги гостиницы»). Короткие ЧИСЛОВЫЕ номера
  // («1», «42») — законные номера договоров у ИП, их мусором не считаем.
  const junkContract = await q(`
      SELECT c.id, c.number, count(d.id)::int n
        FROM contracts c JOIN doc_registry d ON d.contract_id = c.id AND d.deleted_at IS NULL
       WHERE coalesce(c.number,'') !~ '[0-9]'
         AND length(trim(coalesce(c.number,''))) > 0
       GROUP BY 1,2 ORDER BY 3 DESC LIMIT 5`);
  if (!junkContract.length) ok('5. Договоры', 'нет документов на договорах без номера', '');
  else note('5. Договоры', 'документы на договорах без цифр в номере',
    junkContract.map((x) => `#${x.id} «${x.number}» ×${x.n}`).join('; '));

  /* 06.12.2026 (заказчик): «например договора… возможно половина не нужно указывать».
     Проверка называлась «счета в оплате без договора» и показывала 102 — но
     почти все они с contract_mode='none'/'once'/'general', то есть договор-
     основание им и не положен (разовая закупка, оферта, счёт без рамочного
     договора). Требовать договор у каждой такой строки — значит рисовать
     постоянный фон из «недостатков», за которым не видно настоящих.

     Реальный дефект — когда карточка САМА заявила «работаем по договору»
     (contract_mode='linked'), а ссылки на договор нет: тогда теряется основание
     платежа. Это и считаем. */
  const linkedNoRef = await one(`SELECT count(*)::int n FROM doc_registry
      WHERE deleted_at IS NULL AND dir='in' AND payment_invoice_id IS NOT NULL
        AND contract_mode = 'linked' AND contract_id IS NULL`);
  if (!linkedNoRef.n) {
    ok('5. Договоры', 'нет карточек «по договору» без ссылки на договор', '0');
  } else {
    bad('5. Договоры', 'карточка «по договору», а договор не привязан', `${linkedNoRef.n} — теряется основание платежа`);
  }
  // Справочно, НЕ как недостаток: сколько счетов вообще без рамочного договора.
  // Это нормальный режим работы (разовые закупки), поэтому отметка без тревоги.
  const noContract = await one(`SELECT count(*)::int n FROM doc_registry
      WHERE deleted_at IS NULL AND dir='in' AND payment_invoice_id IS NOT NULL
        AND contract_id IS NULL AND contract_mode IS DISTINCT FROM 'linked'`);
  note('5. Договоры', 'счета без рамочного договора (норма — разовые закупки)', `${noContract.n}`);

  // ═══ 6. СОГЛАСОВАНИЕ ═══════════════════════════════════════════════════
  // 25.11.2026: «Добро» гасится по TTL 72ч, НО только когда заявки в треде нет.
  // 30.11.2026: это же правило теперь в expireStaleGrants — иначе согласие
  // директора по живому счёту сгорало бы по таймеру, и заявка уходила в архив.
  // Проверка должна считать ровно так же, иначе ложный FAIL: гейт требовал
  // погашения, а сервис намеренно оставлял grant живым.
  const stuckGrant = await one(`
    SELECT count(*)::int n
      FROM doc_approval_grant g
     WHERE g.applied_at IS NULL
       AND g.action = 'approve'
       AND g.created_at <= NOW() - INTERVAL '72 hours'
       AND NOT EXISTS (
         SELECT 1 FROM emails e
           JOIN payment_invoices pi ON pi.source_email_id = e.id
          WHERE e.thread_id = g.thread_key
            AND pi.status = 'awaiting_dir'
       )`);
  if (!stuckGrant.n) ok('6. Согласование', 'нет просроченных «Добро»', '0');
  else bad('6. Согласование', 'висят «Добро» старше 72ч', `${stuckGrant.n} — должны гаситься`);

  const pendingGrants = await one(`SELECT count(*)::int n FROM doc_approval_grant WHERE applied_at IS NULL`);
  note('6. Согласование', 'активных отложенных «Добро»', `${pendingGrants.n} (ждут появления заявки)`);

  // 25.11.2026: «Добро есть — а мы не отметили». Класс дефекта: согласие
  // директора пришло письмом, но заявка осталась в очереди. Проверяем строго:
  // неприменённое «Добро» + заявка в том же треде ВСЁ ЕЩЁ awaiting_dir.
  // «Добро» без заявки вообще (акт как основание оплаты) — это не потеря,
  // такие считаем отдельным предупреждением.
  const dobros = await q(`
      SELECT g.id, g.email_id, g.created_at::date AS d,
             left(coalesce(e.subject,''), 60) AS subject,
             e.thread_id,
             (SELECT count(*)::int FROM payment_invoices pi
                JOIN emails se ON se.id = pi.source_email_id
               WHERE se.thread_id = e.thread_id
                 AND pi.status = 'awaiting_dir') AS waiting
        FROM doc_approval_grant g
        LEFT JOIN emails e ON e.id = g.email_id
       WHERE g.action = 'approve'
         AND (g.applied_ids IS NULL OR g.applied_ids = '{}')
         AND g.created_at > NOW() - INTERVAL '30 days'
       ORDER BY g.id DESC LIMIT 40`);
  const lostDobro = dobros.filter((g) => Number(g.waiting) > 0);
  const orphanDobro = dobros.filter((g) => !Number(g.waiting));
  if (!lostDobro.length) {
    ok('6. Согласование', '«Добро» не потеряно — очереди директора без решения нет', '0');
  } else {
    bad('6. Согласование', '«Добро» есть, а заявка ждёт директора',
      lostDobro.map((g) => `grant#${g.id}/email${g.email_id} (${String(g.d).slice(0, 10)})`).join(', '));
  }
  if (orphanDobro.length) {
    note('6. Согласование', '«Добро» без своей заявки',
      `${orphanDobro.length}: ` + orphanDobro.slice(0, 6).map((g) => `grant#${g.id}`).join(', ')
      + ' (акт/счёт не создавали заявку — проверяет инициатор)');
  }

  const queue = await q(`SELECT id, amount, supplier_name, created_at FROM payment_invoices
       WHERE status='awaiting_dir' ORDER BY created_at`);
  ok('6. Согласование', 'очередь директора', `${queue.length} заявок на ${queue.reduce((s, x) => s + Number(x.amount), 0).toLocaleString('ru-RU')} ₽`);

  const old = queue.filter((x) => Date.now() - new Date(x.created_at).getTime() > 48 * 3600 * 1000);
  if (!old.length) ok('6. Согласование', 'нет заявок старше 48ч в очереди', '');
  else note('6. Согласование', 'заявки ждут >48ч', old.map((x) => `#${x.id}`).join(', '));

  // ═══ 7. РАСХОДЫ ════════════════════════════════════════════════════════
  // Двойной расход = одна работа + одна сумма + ОДИН И ТОТ ЖЕ номер документа.
  // ВАЖНО (22.10.2026): проверка «работа + сумма» давала ложные срабатывания.
  // У ГК «Якуттрансарго» семь РАЗНЫХ счетов по 42 000 ₽ (номера 628, 638, 1045,
  // 1233, 1282, 1287, 1298) — это разные перевозки по одинаковому тарифу.
  // Сравнивать без номера документа нельзя: получим вечный шум и перестанем
  // замечать реальные дубли.
  const dupExp = await q(`
      SELECT work_id, amount, lower(trim(coalesce(doc_number,''))) dn,
             count(*)::int n, array_agg(id ORDER BY id) ids
        FROM work_expenses
       WHERE COALESCE(status,'') <> 'rejected' AND work_id IS NOT NULL
         AND source_key LIKE 'doc_registry:%'
         AND coalesce(doc_number,'') <> ''
       GROUP BY work_id, amount, lower(trim(coalesce(doc_number,'')))
      HAVING count(*) > 1`);
  if (!dupExp.length) ok('7. Расходы', 'нет двойных расходов по одному счёту', '0 пар (сверка по номеру документа)');
  else note('7. Расходы', 'ДВОЙНОЙ расход по одному документу',
    dupExp.slice(0, 5).map((x) => `раб.${x.work_id}/${x.amount}/№${x.dn}: ${x.ids.join(',')}`).join('; '));

  const expTot = await one(`SELECT count(*)::int n, COALESCE(SUM(amount),0)::float8 s
      FROM work_expenses WHERE COALESCE(status,'') <> 'rejected'`);
  ok('7. Расходы', 'расходы по объектам', `${expTot.n} на ${Number(expTot.s).toLocaleString('ru-RU')} ₽`);

  // Только spend_kind='work': офис/склад/прочее без объекта — норма (не проектный расход).
  // Раньше в note попадали и other/warehouse → шум из десятков «непроектных» счетов.
  //
  // 06.12.2026 (заказчик): «она просит работу даже для офисных расходов…
  // проверь весь список, возможно половина не нужно указывать».
  //
  // Нашлось два слоя шума:
  //   1) карточки, где spend_kind стала 'work' ОШИБОЧНО — при оплате
  //      upsertFromPaymentInvoice не переносил вид расхода, и колонка получала
  //      DEFAULT 'work'. Так офисные #2132 и #2372 попали в этот список;
  //   2) кроме spend_kind надо уважать purpose_*: расход «на Асгард» или
  //      «расходники» объекту не принадлежит by design.
  // Теперь условие то же, что в реестре и в кроне напоминаний.
  const noWork = await q(`SELECT d.id, d.amount_gross, d.spend_kind, pi.spend_kind AS pay_kind
       FROM doc_registry d
       LEFT JOIN payment_invoices pi ON pi.id = d.payment_invoice_id
       WHERE d.deleted_at IS NULL AND d.dir='in' AND d.payment_invoice_id IS NOT NULL
         AND d.work_id IS NULL AND COALESCE(d.spend_kind,'') = 'work'
         AND COALESCE(d.purpose_asgard,false)=false AND COALESCE(d.purpose_consumables,false)=false
         -- если заявка прямо говорит «не работа» — это не наш случай, даже когда
         -- в карточке остался старый 'work'
         AND COALESCE(pi.spend_kind,'work') = 'work'`);
  if (!noWork.length) ok('7. Расходы', 'у проектных счетов есть объект', '0');
  else note('7. Расходы', 'счета spend=work без объекта (не упадут в проект)', noWork.map((x) => `#${x.id}`).join(', '));

  // ═══ 8. РОЛИ / КАРТОЧКИ ═════════════════════════════════════════════════
  const incomplete = await q(`
      SELECT pi.id,
             jsonb_array_length(COALESCE(pi.line_items_json,'[]'::jsonb)) items,
             (pi.file_path IS NOT NULL OR pi.file_name IS NOT NULL) has_file,
             d.doc_owner_id, d.counterparty_inn
        FROM payment_invoices pi LEFT JOIN doc_registry d ON d.id = pi.doc_registry_id
       WHERE pi.status IN ('awaiting_dir','pending_payment')`);
  const broken = incomplete.filter((x) => !x.items || !x.has_file);
  if (!broken.length) ok('8. Роли', 'карточки полные (файл + позиции)', `проверено ${incomplete.length}`);
  else bad('8. Роли', 'карточки неполные', broken.map((x) => `#${x.id} (позиций ${x.items}, файл ${x.has_file ? 'да' : 'НЕТ'})`).join('; '));

  const noOwner = incomplete.filter((x) => !x.doc_owner_id);
  /* 06.12.2026 (заказчик): «возможно половина не нужно указывать».
     Пустой doc_owner_id — не дефект: напоминания и уведомления берут
     COALESCE(doc_owner_id, pm_id, created_by) (см. no-object-reminder-cron,
     reminder-cron), то есть при пустом ответственном письмо уходит инициатору
     и не теряется. Отмечаем справочно, без тревоги. */
  if (!noOwner.length) ok('8. Роли', 'у всех заявок явно указан ответственный', '0');
  else note('8. Роли', 'ответственный не задан (уведомления идут инициатору)', noOwner.map((x) => `#${x.id}`).join(', '));

  // Заявки без связанного документа реестра — инициатор не увидит реквизитов
  // и расхода по объекту не будет. Считаем отдельно: это дефект связи, а не данных.
  //
  // 06.12.2026 (заказчик): «возможно половина не нужно указывать».
  // Черновик (status='draft') — рабочая заготовка инициатора: он ещё не отправлен,
  // строки реестра у него законно нет (она создаётся при согласовании). Раньше
  // в список попадали 12 черновиков из 17 — шум, за которым не видно двух
  // реальных дефектов (#492 и #524/#527/#528 уже на согласовании).
  const noDoc = await q(`SELECT id, supplier_name, created_by, status FROM payment_invoices
       WHERE doc_registry_id IS NULL AND status IN ('awaiting_dir','pending_payment')`);
  if (!noDoc.length) ok('8. Роли', 'у всех отправленных заявок связан документ реестра', '0');
  else note('8. Роли', 'заявки на согласовании без документа реестра',
    noDoc.map((x) => `#${x.id}`).join(', '));

  // ═══ ИТОГ ══════════════════════════════════════════════════════════════
  console.log('\n══════════════════════════════════════════════════════════════════════');
  console.log('  ЧЕК-ЛИСТ КОНВЕЙЕРА СЧЕТОВ  ·  ' + new Date().toISOString().slice(0, 16).replace('T', ' '));
  console.log('══════════════════════════════════════════════════════════════════════\n');
  let cur = '';
  for (const r of rows) {
    if (r.section !== cur) { cur = r.section; console.log(`\n${cur}`); }
    const mark = r.verdict === 'PASS' ? '✓' : r.verdict === 'FAIL' ? '✗' : '!';
    console.log(`  ${mark} ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
  }
  console.log('\n──────────────────────────────────────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}   предупреждений: ${warn}`);
  console.log(fail === 0
    ? '  ИТОГ: конвейер в порядке, можно работать.'
    : '  ИТОГ: ЕСТЬ ПРОБЛЕМЫ — см. ✗ выше.');
  console.log('══════════════════════════════════════════════════════════════════════\n');

  await c.end();
  if (fail) process.exitCode = 1;
})().catch((e) => { console.error('ОШИБКА ПРОВЕРКИ:', e.message); process.exit(1); });
