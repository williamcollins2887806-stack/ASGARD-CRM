/**
 * Остальные экраны планшета: Дружина, Табель, уход, закрытие, завершение, QR.
 *
 * Все они следуют матрице из docs/attendance-3.0/TABLET-FLOW.md.
 * Стили — из утверждённого рендера, своих не добавляем.
 */

import { useEffect, useState } from 'react';
import { BlockCountdown, CardFrame } from '../components/ui';
import { EARLY_REASONS } from '../state/reducer';

// ─────────────────────────────────────────────────────────────────────────────
// Дружина
// ─────────────────────────────────────────────────────────────────────────────

export function RosterScreen({ state, actions, handlers }) {
  const { crew } = state;

  return (
    <CardFrame
      title="Дружина"
      kicker="Состав бригады объекта"
      onHome={actions.home}
    >
      {crew.length === 0 && <p className="tm-muted">Состав не загружен</p>}

      <div className="tm-roster">
        {crew.map((e) => {
          const blocked = !!e.block_expires_at;
          const status = blocked
            ? { tone: 'danger', label: 'Блокировка' }
            : e.face_status === 'no_consent'
              ? { tone: 'warn', label: 'Нет согласия' }
              : e.face_status === 'no_photo'
                ? { tone: 'warn', label: 'Нет фото' }
                : e.face_status === 'low_quality'
                  ? { tone: 'warn', label: 'Слабый эталон' }
                  : { tone: 'ok', label: 'В бригаде' };

          return (
            <div key={e.employee_id} className="tm-roster__row">
              <div className="tm-roster__photo">
                {e.photo_url
                  ? <img src={e.photo_url} alt="" onError={(ev) => { ev.target.style.display = 'none'; }} />
                  : <span>{String(e.fio || '').charAt(0)}</span>}
              </div>

              <div className="tm-roster__body">
                {/* ФИО контрастное: это прямое требование раздела 13 */}
                <div className="tm-roster__name">{e.fio}</div>
                <div className="tm-roster__role">{e.position || 'Должность не указана'}</div>
              </div>

              <div className="tm-roster__status">
                {/* Статус НЕ только цветом — есть текст (раздел 13) */}
                <span className={`tm-status tm-status--${status.tone}`}>
                  <span className="tm-status__dot" aria-hidden="true" />
                  {status.label}
                </span>
                {blocked && (
                  <BlockCountdown expiresAt={e.block_expires_at} />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </CardFrame>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Табель
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Табель без денег и без фразы «без денежных начислений» (раздел 14).
 *
 * Клик по ФИО выделяет строку и скрывает значения ОСТАЛЬНЫХ, но оставляет их
 * ФИО на месте. Повторный клик возвращает полный табель.
 */
export function TimesheetScreen({ state, actions, handlers }) {
  const { crew, tabletTimesheetSelectedWorkerId: selected } = state;
  const [hours, setHours] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    let alive = true;
    handlers.loadTimesheet()
      .then((data) => { if (alive) { setHours(data); setError(null); } })
      .catch((e) => { if (alive) setError(e.message); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [handlers]);

  const days = hours && hours.days ? hours.days : [];
  const rows = hours && hours.rows ? hours.rows : [];

  return (
    <CardFrame
      title="Табель"
      kicker={hours ? `${hours.month_label || ''}` : 'Загрузка'}
      onHome={actions.home}
    >
      <p className="tm-instruction">
        Нажмите на ФИО сотрудника, чтобы показать только его часы.
        Нажмите повторно, чтобы вернуться к общему табелю.
      </p>

      {loading && <p className="tm-muted">Загружаем табель…</p>}
      {error && <div className="tm-error">{error}</div>}

      {!loading && rows.length > 0 && (
        <div className="tm-ts-wrap">
          <table className="tm-ts">
            <thead>
              <tr>
                <th className="tm-ts__fio">Сотрудник</th>
                {days.map((d) => <th key={d}>{d}</th>)}
                <th>Итог</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const isSelected = selected === r.employee_id;
                const dimOthers = selected !== null && !isSelected;
                return (
                  <tr key={r.employee_id} className={isSelected ? 'is-selected' : ''}>
                    <td className="tm-ts__fio">
                      <button
                        className="tm-ts__fio-btn"
                        onClick={() => actions.timesheetSelect(r.employee_id)}
                      >
                        {r.fio}
                        <small>{r.position || ''}</small>
                      </button>
                    </td>
                    {days.map((d) => (
                      // «—» = отсутствие отметки (раздел 14)
                      <td key={d} className={dimOthers ? 'is-dim' : ''}>
                        {dimOthers ? '' : (r.hours && r.hours[d] != null ? r.hours[d] : '—')}
                      </td>
                    ))}
                    <td className={dimOthers ? 'is-dim' : ''}>
                      {dimOthers ? '' : (r.total != null ? r.total : '—')}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {selected !== null && (
        <button className="btn btn--ghost" onClick={actions.timesheetClear}>
          Показать всех
        </button>
      )}

      <p className="tm-note">
        Часы приходят из подтверждённых отметок. Спорные отметки не показываются
        как окончательные. Закрытые периоды не редактируются.
      </p>
    </CardFrame>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Уход: список
// ─────────────────────────────────────────────────────────────────────────────

export function EarlyListScreen({ state, actions, handlers }) {
  const { crew, tabletShiftAcceptedIds, tabletShiftCloseResults } = state;

  // Только допущенные и ещё не ушедшие (раздел 15).
  const available = crew.filter((e) => {
    const accepted = tabletShiftAcceptedIds.includes(e.employee_id);
    const left = tabletShiftCloseResults[e.employee_id]?.status === 'early';
    return accepted && !left;
  });

  return (
    <CardFrame title="Преждевременный уход" kicker="Причина обязательна" onHome={actions.home}>
      {available.length === 0 && (
        <p className="tm-muted">
          Нет допущенных сотрудников без отметки ухода.
        </p>
      )}

      <div className="tm-roster">
        {available.map((e) => (
          <button
            key={e.employee_id}
            className="tm-roster__row tm-roster__row--click"
            onClick={() => actions.earlyStart(e.employee_id)}
          >
            <div className="tm-roster__photo">
              {e.photo_url ? <img src={e.photo_url} alt="" /> : <span>{String(e.fio).charAt(0)}</span>}
            </div>
            <div className="tm-roster__body">
              <div className="tm-roster__name">{e.fio}</div>
              <div className="tm-roster__role">{e.position || '—'}</div>
            </div>
            <span className="tm-roster__chevron">›</span>
          </button>
        ))}
      </div>
    </CardFrame>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Уход: причины
// ─────────────────────────────────────────────────────────────────────────────

export function EarlyReasonScreen({ state, actions, handlers }) {
  const { tabletEarlyLeaveEmployeeId, tabletEarlyLeaveReason,
    tabletEarlyLeaveOtherText, crew } = state;

  const employee = crew.find((e) => e.employee_id === tabletEarlyLeaveEmployeeId);
  const needsText = tabletEarlyLeaveReason === 'other';
  // Без текста при «Другое» подтверждение недоступно (раздел 15 п.5).
  const canSave = !!tabletEarlyLeaveReason && (!needsText || tabletEarlyLeaveOtherText.trim().length > 0);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    try {
      await handlers.saveEarlyLeave();
    } finally {
      setBusy(false);
    }
  };

  return (
    <CardFrame title="Причина ухода" kicker={employee ? employee.fio : ''} onHome={actions.home}>
      <div className="tm-reasons">
        {EARLY_REASONS.map((r) => (
          <button
            key={r.code}
            className={`tm-reason${tabletEarlyLeaveReason === r.code ? ' is-on' : ''}`}
            onClick={() => actions.earlyReason(r.code)}
          >
            {r.label}
          </button>
        ))}
      </div>

      {needsText && (
        <label className="tm-field">
          <span className="tm-field__label">Опишите причину (обязательно)</span>
          <textarea
            className="tm-field__input tm-field__input--area"
            value={tabletEarlyLeaveOtherText}
            onChange={(e) => actions.earlyText(e.target.value)}
            rows={3}
          />
        </label>
      )}

      <div className="tm-confirm-actions">
        <button className="btn btn--ghost btn--xl" onClick={() => actions.page('early-list')}>
          Отмена
        </button>
        <button
          className="btn btn--primary btn--xl"
          onClick={save}
          disabled={!canSave || busy}
        >
          {busy ? 'Сохраняем…' : 'Подтвердить уход'}
        </button>
      </div>
    </CardFrame>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Закрытие смены
// ─────────────────────────────────────────────────────────────────────────────

export function ClosingScreen({ state, actions, handlers }) {
  const { tabletClosingQueue, tabletShiftCheckedIds, tabletCandidate, crew } = state;

  const total = tabletClosingQueue.length;
  const checked = tabletShiftCheckedIds.length;
  const allDone = total > 0 && checked >= total;

  return (
    <CardFrame
      title="Завершение смены"
      kicker={`Проверено ${checked} из ${total}`}
      onHome={actions.home}
    >
      <div className="tm-progress">
        <div className="tm-progress__bar" style={{ width: `${total ? (checked / total) * 100 : 0}%` }} />
      </div>

      <div className="tm-close-list">
        {tabletClosingQueue.map((id) => {
          const e = crew.find((c) => c.employee_id === id);
          const done = tabletShiftCheckedIds.includes(id);
          return (
            <div key={id} className={`tm-close-row${done ? ' is-done' : ''}`}>
              <span className="tm-close-row__check">{done ? '✓' : '·'}</span>
              <span>{e ? e.fio : `#${id}`}</span>
            </div>
          );
        })}
      </div>

      {tabletCandidate && (
        <div className="tm-close-candidate">
          <strong>{tabletCandidate.fio}</strong>
          <div className="tm-confirm-actions">
            <button className="btn btn--ghost" onClick={handlers.closeSkip}>Не совпало</button>
            <button className="btn btn--primary" onClick={handlers.closeConfirm}>Да, это он</button>
          </div>
        </div>
      )}

      {!tabletCandidate && !allDone && (
        <button className="btn btn--primary btn--xl" onClick={handlers.closeNext}>
          Проверить следующего
        </button>
      )}

      {/* Отдельная кнопка завершения — НЕ «следующий сотрудник» (раздел 16) */}
      <button
        className="btn btn--danger btn--xl"
        onClick={() => actions.dialog(allDone ? 'end-final' : 'end-final-incomplete')}
      >
        Завершить смену
      </button>

      {!allDone && (
        <p className="tm-note tm-note--warn">
          Не все сотрудники прошли повторную проверку. Принудительное завершение
          зафиксирует непроверенных без подстановки времени ухода.
        </p>
      )}
    </CardFrame>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Смена завершена
// ─────────────────────────────────────────────────────────────────────────────

export function CompletedScreen({ state, actions }) {
  const { tabletShiftCloseUnverifiedIds } = state;
  const forced = tabletShiftCloseUnverifiedIds.length > 0;

  return (
    <div className="tm-page tm-page--center">
      <div className="tm-completed">
        <div className="tm-completed__mark">✓</div>
        <h1>Смена завершена!</h1>

        <p className="tm-completed__type">
          {forced
            ? `Принудительное закрытие · не проверено: ${tabletShiftCloseUnverifiedIds.length}`
            : 'Обычное закрытие · все сотрудники проверены'}
        </p>

        {forced && (
          <p className="tm-note tm-note--warn">
            Непроверенные внесены в журнал без времени ухода. Их часы будут
            разобраны отдельно.
          </p>
        )}

        <div className="tm-confirm-actions">
          <button className="btn btn--ghost btn--xl" onClick={actions.logout}>
            Выйти из аккаунта
          </button>
          <button className="btn btn--primary btn--xl" onClick={() => actions.page('menu')}>
            В главное меню
          </button>
        </div>
      </div>
    </div>
  );
}
