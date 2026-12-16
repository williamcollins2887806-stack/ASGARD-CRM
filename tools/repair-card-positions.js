#!/usr/bin/env node
/**
 * Однократное исправление: перенести позиции разбора из сессии Мимира
 * в карточку объёмов (`tender_rp_review_participant_drafts.draft_json.dv_positions`).
 *
 * Причина: до 07.12.2026 `save_to_card(analysis)` заполнял только чек-лист
 * (`tender_analysis_checklists`), а таблица объёмов карточки читает черновик
 * участника. РП видел «карточка сохранена, 13 из 19 пунктов» и пустую таблицу.
 *
 * Что делает:
 *   1. Для каждой сессии с непустыми позициями находит карточку и черновик.
 *   2. Если в черновике нет `dv_positions` — пишет их из сессии.
 *   3. НЕ трогает черновик, где позиции уже есть (работа РП неприкосновенна).
 *
 * Запуск (на проде, из /var/www/asgard-crm):
 *   node tools/repair-card-positions.js            # показать план
 *   node tools/repair-card-positions.js --apply    # записать
 */
'use strict';
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const db = require(path.join(ROOT, 'src', 'services', 'db'));
const stages = require(path.join(ROOT, 'src', 'services', 'mimir-tender-stages'));
const drafts = require(path.join(ROOT, 'src', 'services', 'rp-review-drafts'));

const APPLY = process.argv.includes('--apply');
// `--tender 2230` — только один тендер: сначала лечим жалобу, потом партию.
const TENDER_ARG = (() => {
  const i = process.argv.indexOf('--tender');
  const v = i >= 0 ? Number(process.argv[i + 1]) : 0;
  return v > 0 ? v : null;
})();
// `--owner` — дополнительно заполнить ОБЩУЮ карточку владельца анализа
// (`tender_rp_reviews.report_json`). Нужно, когда разбор наработал
// привлечённый РП, а смотрит карточку владелец: у владельца свой пустой
// черновик, и «Взять в финал» он нажать не мог, потому что не знал.
// Без флага пишем только в личные черновики — чужую работу не поднимаем.
const FILL_OWNER = process.argv.includes('--owner');
// `--normalize` — записать в БД дозаполненные поля (id, категория, метод,
// часы). До 07.12.2026 позиции сохранялись без `id`, и таблица объёмов
// рисовалась пустой. На чтении это уже лечится, но лучше починить данные:
// иначе любой скрипт, читающий `stage_state` напрямую, снова упрётся в null.
const NORMALIZE = process.argv.includes('--normalize');

async function main() {
  const params = [];
  let where = `
     WHERE s.tender_id IS NOT NULL
       AND s.author_id IS NOT NULL
       AND jsonb_array_length(COALESCE(s.stage_state->'positions', '[]'::jsonb)) > 0`;
  if (TENDER_ARG) {
    params.push(TENDER_ARG);
    where += ` AND s.tender_id = $${params.length}`;
  }
  const { rows: sessions } = await db.query(`
    SELECT s.id, s.session_uid, s.tender_id, s.author_id, s.stage,
           jsonb_array_length(COALESCE(s.stage_state->'positions', '[]'::jsonb)) AS pos
      FROM tkp_quick_sessions s
      ${where}
     ORDER BY s.id DESC
  `, params);

  console.log('Сессий с позициями: ' + sessions.length + (APPLY ? '' : ' (план, без записи)'));

  let filled = 0;
  let skipped = 0;
  let failed = 0;

  for (const s of sessions) {
    try {
      const { rows: rev } = await db.query(
        'SELECT id FROM tender_rp_reviews WHERE tender_id = $1 ORDER BY id DESC LIMIT 1',
        [s.tender_id]
      );
      if (!rev[0]) { skipped += 1; continue; }

      const draft = await drafts.getMyDraft(db, rev[0].id, s.author_id, 'analysis');
      const prev = draft ? drafts.parseJson(draft.draft_json) : {};
      const have = Array.isArray(prev.dv_positions) ? prev.dv_positions.length : 0;
      if (have > 0) { skipped += 1; continue; }

      // Позиции берём через сервис: он достраивает id, категорию, метод и
      // часы — то есть в карточку попадает то же, что видит сам Мимир.
      const st = await stages.loadStage(db, s.session_uid);
      const positions = (st && st.state && Array.isArray(st.state.positions))
        ? st.state.positions : [];
      if (!positions.length) { skipped += 1; continue; }

      if (!APPLY) {
        console.log('  [план] тендер ' + s.tender_id + ' · сессия ' + s.id
          + ' · автор ' + s.author_id + ' → ' + positions.length + ' поз.');
        filled += 1;
        continue;
      }

      const patch = {
        ...prev,
        dv_positions: positions,
        mode: 'analysis'
      };
      if (patch.duration_days == null && st.state.schedule_days != null) {
        patch.duration_days = st.state.schedule_days;
      }
      if (patch.analysis_crew == null && st.state.crew) patch.analysis_crew = st.state.crew;
      if (patch.visit_plan == null && st.state.visit_plan) patch.visit_plan = st.state.visit_plan;

      await drafts.upsertMyDraft(db, {
        reviewId: rev[0].id,
        tenderId: s.tender_id,
        authorUserId: s.author_id,
        phase: 'analysis',
        draftJson: patch,
        status: (draft && draft.status) || 'working',
        mimirSessionUid: s.session_uid
      });
      console.log('  [записал] тендер ' + s.tender_id + ' · сессия ' + s.id
        + ' · автор ' + s.author_id + ' → ' + positions.length + ' поз.');
      filled += 1;
    } catch (e) {
      failed += 1;
      console.log('  [ошибка] сессия ' + s.id + ': ' + String(e && e.message).slice(0, 140));
    }
  }

  console.log('\nИтог: ' + (APPLY ? 'записано' : 'к записи') + ' ' + filled
    + ', пропущено ' + skipped + ', ошибок ' + failed);

  // ── Общая карточка владельца анализа ───────────────────────────────────
  // Владелец (`analysis_owner_user_id`) — тот, кто закрывает анализ. Если он
  // свою сессию не вёл, у него пусто, хотя разбор готов: так и получилось у
  // дежурного РП 3474 на тендере 2230 (44 позиции наработал Денис 4705).
  if (FILL_OWNER && APPLY && TENDER_ARG) {
    await fillOwnerCard(TENDER_ARG);
  }

  // ── Записать дозаполненные поля обратно в сессии ──────────────────────
  if (NORMALIZE && APPLY) {
    await normalizeSessions();
  }

  if (!APPLY && filled) console.log('Повтори с --apply, чтобы записать.');
}

/**
 * Записать в `tkp_quick_sessions.stage_state` поля, которые `loadStage`
 * достраивает на чтении: `id`, `category_code`, `method_code`, `mh`.
 *
 * `saveStage` не используем: он поднимает `stage_version` и может
 * конфликтовать с открытой вкладкой РП. Пишем SQL напрямую, сохраняя версию.
 */
async function normalizeSessions() {
  const { rows } = await db.query(`
    SELECT id, session_uid FROM tkp_quick_sessions
     WHERE jsonb_array_length(COALESCE(stage_state->'positions','[]'::jsonb)) > 0
     ORDER BY id
  `);
  let fixed = 0;
  for (const s of rows) {
    try {
      const st = await stages.loadStage(db, s.session_uid);
      const positions = (st && st.state && Array.isArray(st.state.positions))
        ? st.state.positions : [];
      if (!positions.length) continue;
      const noId = positions.filter((p) => !p.id).length;
      const noCat = positions.filter((p) => !p.category_code).length;
      const noMh = positions.filter((p) => !(Number(p.mh) > 0)).length;
      const cls = positions.filter((p) => p.needs_classification).length;
      if (!noId && !noCat && !noMh && !cls) continue;

      await db.query(`
        UPDATE tkp_quick_sessions
           SET stage_state = jsonb_set(stage_state, '{positions}', $2::jsonb)
         WHERE session_uid = $1
      `, [s.session_uid, JSON.stringify(positions)]);
      console.log('  [нормализовал] сессия ' + s.id + ': без id ' + noId
        + ', без категории ' + noCat + ', без часов ' + noMh + ', флагов ' + cls);
      fixed += 1;
    } catch (e) {
      console.log('  [ошибка] сессия ' + s.id + ': ' + String(e && e.message).slice(0, 120));
    }
  }
  console.log('Нормализовано сессий: ' + fixed);
}

/**
 * Перенести готовые позиции в `tender_rp_reviews.report_json` — общую
 * карточку, которую открывает владелец анализа.
 *
 * Источник — самый полный черновик по тендеру. Пишем ТОЛЬКО когда у
 * владельца `dv_positions` пуст: заполненную карточку не перезаписываем.
 */
async function fillOwnerCard(tenderId) {
  const { rows: rev } = await db.query(
    `SELECT id, analysis_owner_user_id,
            jsonb_array_length(COALESCE(report_json->'dv_positions','[]'::jsonb)) AS dv
       FROM tender_rp_reviews WHERE tender_id = $1 ORDER BY id DESC LIMIT 1`,
    [tenderId]
  );
  if (!rev[0]) { console.log('Общая карточка: строки нет — пропуск'); return; }
  if (Number(rev[0].dv) > 0) {
    console.log('Общая карточка: уже заполнена (' + rev[0].dv + ' поз.) — не трогаю');
    return;
  }

  // Берём черновик с максимальным числом позиций: он и есть готовый разбор.
  const { rows: best } = await db.query(
    `SELECT author_user_id, draft_json,
            jsonb_array_length(COALESCE(draft_json->'dv_positions','[]'::jsonb)) AS dv
       FROM tender_rp_review_participant_drafts
      WHERE tender_id = $1 AND phase = 'analysis'
        AND jsonb_array_length(COALESCE(draft_json->'dv_positions','[]'::jsonb)) > 0
      ORDER BY dv DESC, updated_at DESC LIMIT 1`,
    [tenderId]
  );
  if (!best[0]) { console.log('Общая карточка: готового черновика нет — пропуск'); return; }

  const dj = drafts.parseJson(best[0].draft_json);
  const patch = {
    dv_positions: dj.dv_positions,
    mode: 'analysis'
  };
  // Только те поля, что реально есть в источнике: пустотой не затираем.
  ['summary', 'scope', 'risks', 'questions_for_customer', 'duration_days',
    'analysis_crew', 'visit_plan', 'recommendation'].forEach((k) => {
    if (dj[k] != null) patch[k] = dj[k];
  });

  await db.query(`
    UPDATE tender_rp_reviews
       SET report_json = COALESCE(report_json, '{}'::jsonb) || $1::jsonb,
           updated_at = NOW()
     WHERE id = $2
  `, [JSON.stringify(patch), rev[0].id]);
  console.log('Общая карточка: перенесено ' + dj.dv_positions.length
    + ' поз. из черновика автора ' + best[0].author_user_id
    + ' (владелец анализа ' + (rev[0].analysis_owner_user_id || '—') + ')');
}

main()
  .then(() => db.end())
  .catch((e) => { console.error('FAIL: ' + (e && e.message)); process.exit(1); });
