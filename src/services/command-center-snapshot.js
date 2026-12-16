'use strict';

/**
 * Снимок «Чертог» для Android TV / command-center-tv.
 * Канон группировки — как в prototypes/command-center/_pull_via_ssh.js.
 */

const JUNK = '^(Demo|AUDIT|BP-Test|\\[?демо|test\\y|тест\\y)';
const APP_FLOWS = ['application', 'pre_tender', 'work'];
const TRUNCS = ['week', 'month', 'year'];

function shortName(full) {
  const s = String(full || '').trim();
  if (!s || s === '?') return s || '?';
  const parts = s.split(/\s+/);
  if (parts.length === 1) return parts[0];
  const [a, b, c] = parts;
  if (c) return `${a} ${b[0]}. ${c[0]}.`;
  return `${a} ${b[0]}.`;
}

function appsFunnel(raw) {
  const n = (k) => Number(raw[k] || 0);
  return {
    market: n('new'),
    claim: n('calc') + n('approval') + n('kp_prep'),
    tkp: n('sent'),
    ask: n('addendum'),
    won: n('win'),
    reject: n('lose') + n('trash'),
    contract: n('work'),
    done: n('done'),
    _raw: raw
  };
}

function presenceFromRows(rows) {
  const who = { office: [], remote: [], trip: [], meet: [], onsite: [] };
  let office = 0; let remote = 0; let trip = 0; let meet = 0; let onsite = 0;
  for (const row of rows) {
    const name = shortName(row.name || '?');
    let code = String(row.code || '').trim().toLowerCase();
    if (!['оф', 'уд', 'км', 'пг', 'об'].includes(code)) {
      const m = code.match(/\b(оф|уд|км|пг|об)\b/);
      code = m ? m[1] : '';
    }
    if (!code) continue;
    if (code === 'оф') { office++; who.office.push(name); }
    else if (code === 'уд') { remote++; who.remote.push(name); }
    else if (code === 'км') { trip++; who.trip.push(name); }
    else if (code === 'пг') { meet++; who.meet.push(name); }
    else if (code === 'об') { onsite++; who.onsite.push(name); }
  }
  return {
    office, remote, trip, meet, onsite,
    transit: trip,
    total: office + remote + trip + meet + onsite,
    staffAll: rows.length,
    who
  };
}

async function topPairs(db, sql, params = []) {
  const { rows } = await db.query(sql, params);
  return rows.map((r) => ({
    n: shortName(r.name),
    v: r.v == null ? r.n : (typeof r.v === 'number' ? r.v : r.v)
  }));
}

async function buildCommandCenterSnapshot(db) {
  const junkRe = JUNK;

  const { rows: tenderNowRows } = await db.query(`
    SELECT registry_status AS k, COUNT(*)::int AS n
    FROM tenders
    WHERE archived_at IS NULL AND deleted_at IS NULL
      AND COALESCE(TRIM(tender_title),'') <> ''
      AND tender_title !~* $1
    GROUP BY 1
  `, [junkRe]);
  const tenderNow = Object.fromEntries(tenderNowRows.map((r) => [r.k, r.n]));

  const funnel = {};
  const tops = {};

  for (const trunc of TRUNCS) {
    const { rows: [closed] } = await db.query(`
      SELECT
        COUNT(*) FILTER (
          WHERE registry_status='выиграли'
            AND COALESCE(won_at, result_at, last_status_change_at, updated_at)::date
                >= date_trunc($1, CURRENT_DATE)
        )::int AS win,
        COUNT(*) FILTER (
          WHERE registry_status='проиграли'
            AND COALESCE(lost_at, result_at, last_status_change_at, updated_at)::date
                >= date_trunc($1, CURRENT_DATE)
        )::int AS lose,
        COUNT(*) FILTER (
          WHERE registry_status='отмена'
            AND COALESCE(archived_at, last_status_change_at, updated_at)::date
                >= date_trunc($1, CURRENT_DATE)
        )::int AS cancel
      FROM tenders
      WHERE archived_at IS NULL AND deleted_at IS NULL
        AND COALESCE(TRIM(tender_title),'') <> ''
        AND tender_title !~* $2
    `, [trunc, junkRe]);

    funnel[trunc] = {
      review: tenderNow['рассмотрение'] || 0,
      prep: tenderNow['готовим'] || 0,
      submit: tenderNow['подались'] || 0,
      win: closed?.win || 0,
      lose: closed?.lose || 0,
      cancel: closed?.cancel || 0,
      _open: tenderNow
    };

    tops[trunc] = {
      createdBy: await topPairs(db, `
        SELECT COALESCE(NULLIF(TRIM(u.name),''), u.login, '?') AS name, COUNT(*)::int AS n
        FROM tenders t JOIN users u ON u.id = t.created_by
        WHERE t.archived_at IS NULL AND t.deleted_at IS NULL
          AND COALESCE(TRIM(t.tender_title),'') <> '' AND t.tender_title !~* $2
          AND t.created_at >= date_trunc($1, CURRENT_DATE)
        GROUP BY 1 ORDER BY 2 DESC LIMIT 3
      `, [trunc, junkRe]),
      submittedBy: await topPairs(db, `
        SELECT COALESCE(NULLIF(TRIM(u.name),''), u.login, '?') AS name, COUNT(*)::int AS n
        FROM tenders t JOIN users u ON u.id = COALESCE(t.created_by, t.created_by_user_id)
        WHERE t.archived_at IS NULL AND t.deleted_at IS NULL
          AND COALESCE(TRIM(t.tender_title),'') <> '' AND t.tender_title !~* $2
          AND t.registry_status IN ('подались','выиграли','проиграли')
          AND COALESCE(t.submitted_at, t.last_status_change_at, t.updated_at) >= date_trunc($1, CURRENT_DATE)
        GROUP BY 1 ORDER BY 2 DESC LIMIT 3
      `, [trunc, junkRe]),
      wonBy: await topPairs(db, `
        SELECT COALESCE(NULLIF(TRIM(u.name),''), u.login, '?') AS name, COUNT(*)::int AS n
        FROM tenders t
        LEFT JOIN users u ON u.id = COALESCE(t.work_assigned_pm_id, t.responsible_pm_id, t.created_by)
        WHERE t.archived_at IS NULL AND t.deleted_at IS NULL
          AND COALESCE(TRIM(t.tender_title),'') <> '' AND t.tender_title !~* $2
          AND t.registry_status='выиграли'
          AND COALESCE(t.won_at, t.result_at, t.last_status_change_at, t.updated_at)::date
              >= date_trunc($1, CURRENT_DATE)
        GROUP BY 1 ORDER BY 2 DESC LIMIT 3
      `, [trunc, junkRe]),
      calcBy: [],
      dutyBy: []
    };
  }

  tops.month.calcBy = await topPairs(db, `
    SELECT COALESCE(NULLIF(TRIM(u.name),''), u.login, '?') AS name, COUNT(*)::int AS n
    FROM tender_rp_reviews tr
    JOIN users u ON u.id = tr.calculator_user_id
    WHERE tr.updated_at >= date_trunc('month', CURRENT_DATE)
      AND tr.calculator_user_id IS NOT NULL
    GROUP BY 1 ORDER BY 2 DESC LIMIT 3
  `).catch(() => []);

  tops.month.dutyBy = await topPairs(db, `
    SELECT COALESCE(NULLIF(TRIM(u.name),''), u.login, '?') AS name,
           (COUNT(DISTINCT d.duty_date)::text || 'д') AS v
    FROM pm_duty_days d
    JOIN users u ON u.id = d.user_id
    WHERE d.duty_date >= date_trunc('month', CURRENT_DATE)::date
    GROUP BY 1 ORDER BY COUNT(DISTINCT d.duty_date) DESC LIMIT 3
  `).catch(() => []);

  const { rows: deadT } = await db.query(`
    SELECT
      LEFT(regexp_replace(COALESCE(NULLIF(TRIM(t.tender_title),''),'без названия'), E'[\\n\\r\\t]+', ' ', 'g'), 80) AS title,
      LEFT(regexp_replace(COALESCE(NULLIF(TRIM(t.customer_name),''), t.registry_status, ''), E'[\\n\\r\\t]+', ' ', 'g'), 40) AS meta,
      (CURRENT_DATE - t.docs_deadline::date)::int AS days
    FROM tenders t
    LEFT JOIN tender_rp_reviews tr ON tr.tender_id = t.id
    WHERE t.archived_at IS NULL AND t.deleted_at IS NULL
      AND t.registry_status IN ('рассмотрение','готовим')
      AND COALESCE(TRIM(t.tender_title),'') <> ''
      AND t.tender_title !~* $1
      AND COALESCE(tr.is_final, false) = false
      AND t.docs_deadline IS NOT NULL
      AND t.docs_deadline::date >= CURRENT_DATE - INTERVAL '14 days'
      AND t.docs_deadline::date <= CURRENT_DATE + INTERVAL '14 days'
    ORDER BY t.docs_deadline ASC NULLS LAST
    LIMIT 6
  `, [junkRe]).catch(() => ({ rows: [] }));

  const { rows: appsRawRows } = await db.query(`
    SELECT v3_column AS k, COUNT(*)::int AS n
    FROM v_unified_kanban_cards
    WHERE flow_type = ANY($1::text[])
      AND (is_closed = FALSE OR current_main_status IN ('trash','done','win','work')
           OR v3_column = ANY(ARRAY['trash','done','win','work','lose']))
    GROUP BY 1
  `, [APP_FLOWS]);
  const appsRaw = Object.fromEntries(appsRawRows.map((r) => [r.k, r.n]));

  const { rows: appsDead } = await db.query(`
    SELECT
      LEFT(regexp_replace(COALESCE(NULLIF(TRIM(pt.customer_name),''), NULLIF(TRIM(ia.source_name),''),
           NULLIF(TRIM(ia.subject),''), 'Заявка #'||c.entity_id::text), E'[\\n\\r\\t]+', ' ', 'g'), 70) AS title,
      LEFT(regexp_replace(COALESCE(NULLIF(TRIM(u.name),''), c.v3_column, ''), E'[\\n\\r\\t]+', ' ', 'g'), 40) AS meta,
      (CURRENT_DATE - COALESCE(pt.work_deadline, ia.created_at::date)::date)::int AS days
    FROM v_unified_kanban_cards c
    LEFT JOIN pre_tender_requests pt ON c.entity_kind='pre_tender' AND pt.id=c.entity_id
    LEFT JOIN inbox_applications ia ON c.entity_kind='inbox_application' AND ia.id=c.entity_id
    LEFT JOIN users u ON u.id = c.owner_user_id
    WHERE c.flow_type = ANY(ARRAY['application','pre_tender'])
      AND c.is_closed = FALSE
      AND c.v3_column = ANY(ARRAY['new','calc','approval','kp_prep','addendum'])
      AND COALESCE(pt.work_deadline, ia.created_at::date) IS NOT NULL
      AND COALESCE(pt.work_deadline, ia.created_at::date) >= CURRENT_DATE - INTERVAL '30 days'
      AND COALESCE(pt.work_deadline, ia.created_at::date) <= CURRENT_DATE + INTERVAL '3 days'
    ORDER BY COALESCE(pt.work_deadline, ia.created_at::date) ASC
    LIMIT 6
  `).catch(() => ({ rows: [] }));

  const appsTops = {};
  for (const trunc of TRUNCS) {
    appsTops[trunc] = {
      claimBy: await topPairs(db, `
        SELECT COALESCE(NULLIF(TRIM(u.name),''), '?') AS name, COUNT(*)::int AS n
        FROM personal_kanban_card_history h
        JOIN personal_kanban_cards c ON c.id = h.card_id
        JOIN users u ON u.id = COALESCE(h.moved_by, c.owner_user_id)
        WHERE c.flow_type = ANY($2::text[])
          AND h.moved_at >= date_trunc($1, CURRENT_DATE)
          AND pk_v3_column(c.flow_type, h.from_main_status) = 'new'
          AND pk_v3_column(c.flow_type, h.to_main_status)
              = ANY(ARRAY['calc','approval','kp_prep','addendum','work','sent','win','done'])
        GROUP BY 1 ORDER BY 2 DESC LIMIT 3
      `, [trunc, APP_FLOWS]).catch(() => []),
      tkpBy: await topPairs(db, `
        SELECT COALESCE(NULLIF(TRIM(u.name),''), '?') AS name, COUNT(*)::int AS n
        FROM personal_kanban_card_history h
        JOIN personal_kanban_cards c ON c.id = h.card_id
        JOIN users u ON u.id = COALESCE(h.moved_by, c.owner_user_id)
        WHERE c.flow_type = ANY($2::text[])
          AND h.moved_at >= date_trunc($1, CURRENT_DATE)
          AND pk_v3_column(c.flow_type, h.to_main_status) = 'sent'
          AND COALESCE(pk_v3_column(c.flow_type, h.from_main_status),'') IS DISTINCT FROM 'sent'
        GROUP BY 1 ORDER BY 2 DESC LIMIT 3
      `, [trunc, APP_FLOWS]).catch(() => []),
      wonBy: await topPairs(db, `
        SELECT COALESCE(NULLIF(TRIM(u.name),''), '?') AS name, COUNT(DISTINCT x.card_id)::int AS n
        FROM (
          SELECT h.card_id, COALESCE(w.pm_id, c.owner_user_id) AS uid
          FROM personal_kanban_card_history h
          JOIN personal_kanban_cards c ON c.id = h.card_id
          LEFT JOIN works w ON c.entity_kind='work' AND w.id=c.entity_id
          WHERE c.flow_type = 'work'
            AND h.moved_at >= date_trunc($1, CURRENT_DATE)
            AND COALESCE(NULLIF(TRIM(h.from_main_status),''), '') = ''
          UNION
          SELECT h.card_id, COALESCE(h.moved_by, c.owner_user_id) AS uid
          FROM personal_kanban_card_history h
          JOIN personal_kanban_cards c ON c.id = h.card_id
          WHERE c.flow_type = ANY(ARRAY['application','pre_tender'])
            AND h.moved_at >= date_trunc($1, CURRENT_DATE)
            AND pk_v3_column(c.flow_type, h.to_main_status) = ANY(ARRAY['work','win','done'])
            AND COALESCE(pk_v3_column(c.flow_type, h.from_main_status),'') NOT IN ('work','win','done')
        ) x
        JOIN users u ON u.id = x.uid
        WHERE COALESCE(u.name,'') NOT ILIKE '%Администратор%'
        GROUP BY 1 ORDER BY 2 DESC LIMIT 3
      `, [trunc]).catch(() => [])
    };
  }

  const calls = { periods: {}, top: {}, bars: [], feed: [] };
  for (const trunc of TRUNCS) {
    const { rows: [c] } = await db.query(`
      SELECT
        COUNT(*) FILTER (WHERE direction='inbound')::int AS inbound,
        COUNT(*) FILTER (WHERE direction='inbound' AND ai_is_target IS TRUE)::int AS target,
        COUNT(*) FILTER (
          WHERE direction='inbound'
            AND (status IN ('missed','noanswer','abandoned') OR call_type='missed')
        )::int AS missed
      FROM call_history
      WHERE COALESCE(started_at, created_at) >= date_trunc($1, CURRENT_DATE)
    `, [trunc]);
    calls.periods[trunc] = {
      inbound: c?.inbound || 0,
      target: c?.target || 0,
      missed: c?.missed || 0
    };
    calls.top[trunc] = await topPairs(db, `
      SELECT COALESCE(NULLIF(TRIM(u.name),''), '?') AS name, COUNT(*)::int AS n
      FROM call_history ch
      JOIN users u ON u.id = COALESCE(NULLIF(ch.answered_by,0), ch.user_id)
      WHERE ch.direction = 'inbound'
        AND COALESCE(ch.started_at, ch.created_at) >= date_trunc($1, CURRENT_DATE)
      GROUP BY 1 ORDER BY 2 DESC LIMIT 3
    `, [trunc]).catch(() => []);
  }

  const { rows: bars } = await db.query(`
    SELECT EXTRACT(MONTH FROM COALESCE(started_at, created_at))::int AS m,
      COUNT(*) FILTER (WHERE direction='inbound')::int AS inbound,
      COUNT(*) FILTER (WHERE direction='inbound' AND ai_is_target IS TRUE)::int AS target
    FROM call_history
    WHERE COALESCE(started_at, created_at) >= date_trunc('year', CURRENT_DATE)
    GROUP BY 1 ORDER BY 1
  `).catch(() => ({ rows: [] }));
  calls.bars = bars;

  const { rows: feed } = await db.query(`
    SELECT
      ch.id,
      LEFT(regexp_replace(COALESCE(NULLIF(TRIM(ch.ai_summary),''), NULLIF(TRIM(ch.from_number),''), 'звонок'),
           E'[\\n\\r\\t]+', ' ', 'g'), 70) AS title,
      COALESCE(to_char(ch.started_at AT TIME ZONE 'Europe/Moscow', 'DD.MM HH24:MI'), '') AS at,
      COALESCE(ch.status,'') AS status,
      COALESCE(ch.call_type,'') AS call_type,
      (ch.ai_is_target IS TRUE) AS ai_is_target,
      LEFT(COALESCE(NULLIF(TRIM(u.name),''), ''), 40) AS who
    FROM call_history ch
    LEFT JOIN users u ON u.id = COALESCE(NULLIF(ch.answered_by,0), ch.user_id)
    WHERE ch.direction = 'inbound'
      AND COALESCE(ch.started_at, ch.created_at) >= CURRENT_DATE - interval '14 days'
      AND (
        ch.ai_is_target IS TRUE
        OR ch.status IN ('missed','noanswer','abandoned')
        OR ch.call_type = 'missed'
      )
    ORDER BY COALESCE(ch.started_at, ch.created_at) DESC
    LIMIT 18
  `).catch(() => ({ rows: [] }));
  calls.feed = feed.map((r) => ({
    id: r.id,
    title: r.title,
    at: r.at,
    who: r.who ? shortName(r.who) : '',
    status: r.status,
    call_type: r.call_type,
    ai_is_target: !!r.ai_is_target,
    missed: /miss|noanswer|abandon/i.test(r.status) || r.call_type === 'missed'
  }));

  const { rows: staffRows } = await db.query(`
    SELECT
      COALESCE(NULLIF(TRIM(sp.fio),''), NULLIF(TRIM(s.name),''), NULLIF(TRIM(u.name),''), '?') AS name,
      LOWER(TRIM(COALESCE(NULLIF(TRIM(sp.status_code),''), NULLIF(TRIM(sp.status),''), ''))) AS code
    FROM staff_plan sp
    LEFT JOIN staff s ON s.id = sp.staff_id
    LEFT JOIN users u ON u.id = s.user_id
    WHERE sp.date = CURRENT_DATE
    ORDER BY 1
  `).catch(() => ({ rows: [] }));

  return {
    pulledAt: new Date().toISOString(),
    source: 'live-db',
    note: 'Живой снимок command-center-tv',
    funnel,
    tops,
    deadlines: deadT,
    apps: {
      funnelNow: appsFunnel(appsRaw),
      dead: appsDead,
      tops: appsTops
    },
    calls,
    presence: presenceFromRows(staffRows),
    grouping: {
      tenders: 'registry_status open=срез; win/lose/cancel за период',
      apps: 'COLS→TV: new; calc+approval+kp_prep; sent; addendum; win; lose+trash; work; done',
      presence: 'staff_plan today; оф/уд/км|пг/об',
      calls: 'call_history inbound; target=ai_is_target; missed=status|call_type'
    }
  };
}

/**
 * Дельта событий для баннеров ТВ.
 * since — ISO timestamp; возвращает cursor = now.
 */
async function buildCommandCenterEvents(db, sinceIso) {
  const since = sinceIso ? new Date(sinceIso) : new Date(Date.now() - 3 * 60 * 1000);
  const sinceSafe = Number.isNaN(since.getTime())
    ? new Date(Date.now() - 3 * 60 * 1000)
    : since;
  const events = [];
  const cursor = new Date().toISOString();

  // Тендеры: недавние смены статуса
  try {
    const { rows } = await db.query(`
      SELECT t.id, t.tender_title, t.customer_name, t.registry_status,
             COALESCE(t.submission_price, t.tender_price)::float AS price,
             COALESCE(NULLIF(TRIM(u.name),''), '?') AS who,
             COALESCE(t.won_at, t.lost_at, t.last_status_change_at, t.updated_at) AS at
      FROM tenders t
      LEFT JOIN users u ON u.id = COALESCE(t.work_assigned_pm_id, t.responsible_pm_id, t.created_by)
      WHERE t.archived_at IS NULL AND t.deleted_at IS NULL
        AND COALESCE(TRIM(t.tender_title),'') <> ''
        AND COALESCE(t.won_at, t.lost_at, t.last_status_change_at, t.updated_at) > $1
        AND t.registry_status IN ('выиграли','проиграли','подались','готовим')
      ORDER BY COALESCE(t.won_at, t.lost_at, t.last_status_change_at, t.updated_at) ASC
      LIMIT 12
    `, [sinceSafe.toISOString()]);
    for (const r of rows) {
      const st = r.registry_status;
      if (st === 'выиграли') {
        events.push({
          id: `t-win-${r.id}-${r.at}`,
          src: 'tenders', from: 'submit', to: 'win', tone: 'win', bump: +1,
          kicker: 'ᚦ Слава похода',
          head: String(r.tender_title || '').slice(0, 72),
          detail: [r.price ? `${Math.round(r.price / 1e6 * 10) / 10} млн ₽` : null, r.customer_name]
            .filter(Boolean).join(' · '),
          who: `скальд · <b>${shortName(r.who)}</b>`,
          hold: 1400, sound: 'win'
        });
      } else if (st === 'проиграли') {
        events.push({
          id: `t-lose-${r.id}-${r.at}`,
          src: 'tenders', from: 'submit', to: 'lose', tone: 'lose', bump: +1, drain: -1,
          kicker: 'ᚾ Пали в поле',
          head: String(r.tender_title || '').slice(0, 72),
          detail: 'Поход закрыт не в нашу пользу',
          who: `скальд · <b>${shortName(r.who)}</b>`,
          hold: 1400, sound: 'lose'
        });
      } else if (st === 'подались') {
        events.push({
          id: `t-sub-${r.id}-${r.at}`,
          src: 'tenders', from: 'prep', to: 'submit', tone: 'info', bump: +1, drain: -1,
          kicker: 'ᚱ В бой',
          head: String(r.tender_title || '').slice(0, 72),
          detail: 'Дружина вышла на поле',
          who: `скальд · <b>${shortName(r.who)}</b>`,
          hold: 1400, sound: 'app'
        });
      } else if (st === 'готовим') {
        events.push({
          id: `t-prep-${r.id}-${r.at}`,
          src: 'tenders', from: 'prep', to: 'prep', tone: 'info', bump: +1,
          kicker: 'ᚲ Новый поход',
          head: String(r.tender_title || '').slice(0, 72),
          detail: 'Карточка вписана в свиток',
          who: `скальд · <b>${shortName(r.who)}</b>`,
          hold: 1400, sound: 'app'
        });
      }
    }
  } catch (_) { /* ignore */ }

  // Заявки: переходы канбана
  try {
    const { rows } = await db.query(`
      SELECT h.id, h.moved_at,
             pk_v3_column(c.flow_type, h.from_main_status) AS from_col,
             pk_v3_column(c.flow_type, h.to_main_status) AS to_col,
             c.flow_type,
             COALESCE(NULLIF(TRIM(u.name),''), '?') AS who,
             COALESCE(NULLIF(TRIM(pt.customer_name),''), NULLIF(TRIM(ia.subject),''),
                      NULLIF(TRIM(w.work_title),''), 'карточка #'||c.id::text) AS title
      FROM personal_kanban_card_history h
      JOIN personal_kanban_cards c ON c.id = h.card_id
      LEFT JOIN users u ON u.id = COALESCE(h.moved_by, c.owner_user_id)
      LEFT JOIN pre_tender_requests pt ON c.entity_kind='pre_tender' AND pt.id=c.entity_id
      LEFT JOIN inbox_applications ia ON c.entity_kind='inbox_application' AND ia.id=c.entity_id
      LEFT JOIN works w ON c.entity_kind='work' AND w.id=c.entity_id
      WHERE h.moved_at > $1
        AND c.flow_type = ANY(ARRAY['application','pre_tender','work'])
      ORDER BY h.moved_at ASC
      LIMIT 20
    `, [sinceSafe.toISOString()]);

    const mapTo = {
      new: 'market', calc: 'claim', approval: 'claim', kp_prep: 'claim',
      sent: 'tkp', addendum: 'ask', win: 'won', lose: 'reject', trash: 'reject',
      work: 'contract', done: 'done'
    };
    for (const r of rows) {
      const to = mapTo[r.to_col];
      const from = mapTo[r.from_col] || to;
      if (!to) continue;
      let tone = 'info';
      let sound = 'app';
      let kicker = 'ᚨ Весть';
      if (to === 'won') { tone = 'win'; sound = 'win'; kicker = 'ᚦ Слава'; }
      if (to === 'reject') { tone = 'lose'; sound = 'lose'; kicker = 'ᚺ Отказ'; }
      if (to === 'contract') { tone = 'win'; sound = 'contract'; kicker = 'ᛒ Клятва скреплена'; }
      if (to === 'tkp') { tone = 'win'; sound = 'app'; kicker = 'ᚢ ТКП ушло'; }
      if (to === 'market' && (!r.from_col || r.from_col === 'new')) {
        tone = 'app'; sound = 'app'; kicker = 'ᚨ Новая весть';
      }
      events.push({
        id: `a-${r.id}`,
        src: 'apps', from: from || to, to, tone,
        bump: +1, drain: (from && from !== to) ? -1 : 0,
        kicker,
        head: String(r.title || '').slice(0, 72),
        detail: `${r.from_col || '—'} → ${r.to_col}`,
        who: `ярл · <b>${shortName(r.who)}</b>`,
        hold: 1400, sound
      });
    }
  } catch (_) { /* ignore */ }

  // Целевые звонки
  try {
    const { rows } = await db.query(`
      SELECT ch.id, ch.ai_summary, ch.from_number, ch.started_at,
             COALESCE(NULLIF(TRIM(u.name),''), '') AS who
      FROM call_history ch
      LEFT JOIN users u ON u.id = COALESCE(NULLIF(ch.answered_by,0), ch.user_id)
      WHERE ch.direction = 'inbound'
        AND ch.ai_is_target IS TRUE
        AND COALESCE(ch.started_at, ch.created_at) > $1
      ORDER BY COALESCE(ch.started_at, ch.created_at) ASC
      LIMIT 8
    `, [sinceSafe.toISOString()]);
    for (const r of rows) {
      events.push({
        id: `c-${r.id}`,
        src: 'calls', kind: 'to-target', from: 'inbound', to: 'target',
        tone: 'win', bump: +1, sound: 'call',
        kicker: 'ᚦ Достойный',
        head: String(r.ai_summary || r.from_number || 'звонок').slice(0, 72),
        detail: 'Пришедший отмечен как достойный',
        who: r.who ? `у рога · <b>${shortName(r.who)}</b>` : 'руны · вердикт',
        hold: 1400
      });
    }
  } catch (_) { /* ignore */ }

  return { cursor, since: sinceSafe.toISOString(), events };
}

module.exports = {
  buildCommandCenterSnapshot,
  buildCommandCenterEvents,
  appsFunnel,
  presenceFromRows,
  shortName
};
