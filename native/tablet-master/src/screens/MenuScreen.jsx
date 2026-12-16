/**
 * Главное меню мастера.
 *
 * Раздел 3.2 архитектуры. Ключевые правила:
 *   - счётчик допущенных начинается с 0 и растёт ТОЛЬКО после всех проверок;
 *   - «Начать смену» до открытия / «Отметить рабочего» после;
 *   - индикатор сети и число неотправленных событий;
 *   - отдельная кнопка «Завершить смену», визуально отличающаяся.
 */

import { LiveTimer, NetDot } from '../components/ui';

function MenuTile({ icon, title, sub, onClick, disabled, tone }) {
  return (
    <button
      className={`tm-tile${tone ? ` tm-tile--${tone}` : ''}`}
      onClick={onClick}
      disabled={disabled}
    >
      <span className="tm-tile__icon" aria-hidden="true">{icon}</span>
      <span className="tm-tile__body">
        <strong>{title}</strong>
        {sub && <small>{sub}</small>}
      </span>
    </button>
  );
}

export default function MenuScreen({ state, actions, handlers }) {
  const {
    master, work, masterShiftOpen, tabletShiftAcceptedIds,
    tabletShiftStartedAt, offline, syncing, queueCount, lastSyncAt,
  } = state;

  const accepted = tabletShiftAcceptedIds.length;
  const crewSize = state.crew.length;

  return (
    <div className="tm-page tm-page--menu">
      <div className="tm-menu-head">
        <div>
          <div className="tm-kicker">Мастер смены</div>
          <h1>{master ? master.fio || master.login : state.masterLogin}</h1>
          <p className="tm-muted">{work ? work.work_title : 'Объект не привязан'}</p>
        </div>

        <div className="tm-menu-status">
          <NetDot offline={offline} syncing={syncing} />
          <div>
            <strong>
              {offline ? 'Нет сети · офлайн' : syncing ? 'Синхронизация' : 'Онлайн'}
            </strong>
            <small>
              {queueCount > 0 ? `в очереди: ${queueCount}` : 'очередь пуста'}
              {lastSyncAt ? ` · ${new Date(lastSyncAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}` : ''}
            </small>
          </div>
        </div>
      </div>

      <div className="tm-metrics">
        <div className="tm-metric">
          <div className="tm-metric__label">Допущено</div>
          {/* Счётчик: 0 до первой полной проверки, не «обнаружено лицо» */}
          <div className="tm-metric__value" id="tmOnsiteCount">{accepted}</div>
          <div className="tm-metric__hint">из {crewSize} в бригаде</div>
        </div>

        <div className="tm-metric">
          <div className="tm-metric__label">Смена</div>
          <div className="tm-metric__value tm-metric__value--mono">
            {masterShiftOpen
              ? <LiveTimer startedAt={tabletShiftStartedAt} />
              : '—'}
          </div>
          <div className="tm-metric__hint">
            {masterShiftOpen ? 'таймер идёт' : 'смена не начата'}
          </div>
        </div>
      </div>

      <div className="tm-tiles">
        {!masterShiftOpen ? (
          <MenuTile
            icon="▶"
            title="Начать смену"
            sub="Запустить таймер и допуск рабочих"
            onClick={handlers.startShift}
            tone="primary"
          />
        ) : (
          <MenuTile
            icon="◉"
            title="Отметить рабочего"
            sub="Распознать лицо и подтвердить"
            onClick={handlers.openScan}
            tone="primary"
          />
        )}

        <MenuTile
          icon="≣"
          title="Дружина"
          sub={`${crewSize} человек · статусы и блокировки`}
          onClick={() => actions.page('roster')}
        />

        <MenuTile
          icon="▤"
          title="Табель"
          sub="Часы по дням, без начислений"
          onClick={() => actions.page('timesheet')}
        />

        <MenuTile
          icon="↗"
          title="Преждевременный уход"
          sub="Зафиксировать причину"
          onClick={() => actions.page('early-list')}
          disabled={!masterShiftOpen}
        />

        <MenuTile
          icon="⛶"
          title="QR-тикет"
          sub="Принять тикет с телефона"
          onClick={() => actions.page('qr-scan')}
        />

        {masterShiftOpen && (
          <MenuTile
            icon="■"
            title="Завершить смену"
            sub="Повторное сканирование всех допущенных"
            onClick={() => actions.dialog('end-start')}
            tone="danger"
          />
        )}
      </div>

      <div className="tm-menu-foot">
        <button className="btn btn--ghost" onClick={() => actions.dialog('logout')}>
          Выйти из аккаунта
        </button>
        <span className="tm-note">
          Выход не закрывает смену: таймер продолжит идти
        </span>
      </div>
    </div>
  );
}
