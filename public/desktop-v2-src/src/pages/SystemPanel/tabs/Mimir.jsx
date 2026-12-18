/**
 * /system-panel → Мимир.
 * Показывает:
 *   • Статус AI-провайдеров (anthropic/openai/yandex) — какие ключи настроены
 *   • Активный провайдер/модель (из /api/admin/system/ai-config)
 *   • Статистику AI (/api/mimir/stats) — счётчики тендеров/работ/индекса
 *   • Прогоны Мимира (трассы L1/L2/L3) — чек-лист, заметки, инструменты
 *   • Последние раны Conductor (если эндпоинт доступен)
 *
 * Кнопка «Открыть настройки AI» → ведёт на /settings → вкладку «AI и безопасность».
 */
import { useEffect, useState, useCallback } from 'react';
import { toast } from '@/modals/Notifications';
import { Btn } from '@/modals/parts';
import {
  loadAiConfig,
  loadMimirStats,
  loadMimirConductorStats,
  loadMimirChatRuns,
  loadMimirChatRun,
  fmtDateTime,
} from '../api';

function fmtMs(ms) {
  const n = Number(ms) || 0;
  if (n < 1000) return n + ' мс';
  if (n < 60000) return (n / 1000).toFixed(1) + ' с';
  return Math.round(n / 60000) + ' мин';
}

export default function MimirTab() {
  const [ai, setAi] = useState(null);
  const [stats, setStats] = useState(null);
  const [runs, setRuns] = useState(null);
  const [chatRuns, setChatRuns] = useState(null);
  const [openRun, setOpenRun] = useState(null);
  const [loading, setLoading] = useState(true);
  const [runLoading, setRunLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    const [a, s, r, cr] = await Promise.all([
      loadAiConfig(),
      loadMimirStats(),
      loadMimirConductorStats(),
      loadMimirChatRuns({ limit: 30 }),
    ]);
    setAi(a);
    setStats(s);
    setRuns(r);
    setChatRuns(cr);
    setLoading(false);
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const openChatRun = async (id) => {
    setRunLoading(true);
    const detail = await loadMimirChatRun(id);
    setOpenRun(detail && detail.run ? detail.run : null);
    setRunLoading(false);
  };

  const goAiSettings = () => {
    window.location.hash = '#/settings';
    setTimeout(() => {
      toast.success('Откройте таб «AI и безопасность» в настройках');
    }, 100);
  };

  const list = Array.isArray(chatRuns?.runs) ? chatRuns.runs : [];

  return (
    <div>
      <div className="sysp-header-row">
        <div className="sysp-section-title" style={{ marginBottom: 0 }}>🔮 Мимир и AI</div>
        <Btn variant="ghost" onClick={refresh} disabled={loading}>↻ Обновить</Btn>
        <Btn onClick={goAiSettings}>⚙️ Настройки AI</Btn>
      </div>

      {/* AI провайдеры */}
      <div className="sysp-cards">
        <div className={'sysp-card ' + (ai?.hasOpenAIKey ? 'ok' : 'err')}>
          <div className="sysp-card-title">OpenAI / routerai</div>
          <div className="sysp-card-val">{ai?.hasOpenAIKey ? '🟢' : '⚪'}</div>
          <div className="sysp-card-sub">{ai?.openai_model || 'модель не задана'}</div>
        </div>
        <div className={'sysp-card ' + (ai?.hasAnthropicKey ? 'ok' : 'err')}>
          <div className="sysp-card-title">Anthropic</div>
          <div className="sysp-card-val">{ai?.hasAnthropicKey ? '🟢' : '⚪'}</div>
          <div className="sysp-card-sub">{ai?.anthropic_model || 'модель не задана'}</div>
        </div>
        <div className={'sysp-card ' + (ai?.hasYandexKey ? 'ok' : 'err')}>
          <div className="sysp-card-title">YandexGPT</div>
          <div className="sysp-card-val">{ai?.hasYandexKey ? '🟢' : '⚪'}</div>
          <div className="sysp-card-sub">{ai?.yandex_model || 'qwen3-…'}</div>
        </div>
        <div className="sysp-card ok">
          <div className="sysp-card-title">Активный</div>
          <div className="sysp-card-val">{ai?.provider || '?'}</div>
          <div className="sysp-card-sub">{ai?.model || '—'}</div>
        </div>
      </div>

      {/* Статистика Мимира */}
      <h3 className="sysp-section-title" style={{ marginTop: 24 }}>📊 Статистика данных</h3>
      {!stats ? (
        <div className="sysp-empty">Нет данных от /api/mimir/stats</div>
      ) : (
        <div className="sysp-cards">
          {Object.entries(stats?.stats || {}).map(([k, v]) => (
            <div key={k} className="sysp-card">
              <div className="sysp-card-title">{k.replace(/_/g, ' ')}</div>
              <div className="sysp-card-val">{typeof v === 'object' ? JSON.stringify(v).slice(0, 30) : String(v ?? '—')}</div>
            </div>
          ))}
        </div>
      )}

      {/* Прогоны чата Мимира */}
      <h3 className="sysp-section-title" style={{ marginTop: 24 }}>🧭 Прогоны Мимира</h3>
      {!chatRuns ? (
        <div className="sysp-empty">Нет данных от /api/mimir/chat-runs (нужна миграция V575)</div>
      ) : list.length === 0 ? (
        <div className="sysp-empty">Прогонов пока нет</div>
      ) : (
        <table className="sett-tbl">
          <thead>
            <tr>
              <th>Когда</th>
              <th>Кто</th>
              <th>Уровень</th>
              <th>Статус</th>
              <th>Шагов</th>
              <th>Время</th>
              <th>Вопрос</th>
            </tr>
          </thead>
          <tbody>
            {list.map((r) => (
              <tr
                key={r.id}
                style={{ cursor: 'pointer' }}
                onClick={() => openChatRun(r.id)}
                title="Открыть трассу"
              >
                <td>{fmtDateTime(r.started_at)}</td>
                <td>{r.user_name || r.user_id || '—'}</td>
                <td>{r.level || '—'}</td>
                <td>{r.status || '—'}</td>
                <td>{r.tools_count ?? r.iterations ?? 0}</td>
                <td>{fmtMs(r.duration_ms)}</td>
                <td style={{ maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {r.question || '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {runLoading && <div className="sysp-empty" style={{ marginTop: 12 }}>Загружаю прогон…</div>}
      {openRun && !runLoading && (
        <div className="sysp-mimir-card info" style={{ marginTop: 16, padding: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 8 }}>
            <strong>Прогон #{openRun.id} · {openRun.level} · {openRun.status}</strong>
            <Btn variant="ghost" onClick={() => setOpenRun(null)}>Закрыть</Btn>
          </div>
          <div style={{ marginBottom: 8, opacity: 0.85 }}>{openRun.question || '—'}</div>
          <div style={{ fontSize: 13, marginBottom: 10 }}>
            Время: {fmtMs(openRun.duration_ms)} · инструментов: {(openRun.tool_calls || []).length}
            {openRun.error_text ? ` · ошибка: ${openRun.error_text}` : ''}
          </div>

          <h4 style={{ margin: '10px 0 6px' }}>Чек-лист</h4>
          {(openRun.checklist || []).length === 0 ? (
            <div className="sysp-empty">Пусто</div>
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {(openRun.checklist || []).map((c) => (
                <li key={c.id || c.title}>
                  {c.done ? '✅' : '⬜'} {c.title || c.id}
                </li>
              ))}
            </ul>
          )}

          <h4 style={{ margin: '12px 0 6px' }}>Заметки</h4>
          {(openRun.notes || []).length === 0 ? (
            <div className="sysp-empty">Нет заметок</div>
          ) : (
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {(openRun.notes || []).slice(0, 40).map((n, i) => (
                <li key={i}>
                  {typeof n === 'string' ? n : (n.text || n.finding || JSON.stringify(n).slice(0, 200))}
                </li>
              ))}
            </ul>
          )}

          <h4 style={{ margin: '12px 0 6px' }}>Инструменты</h4>
          {(openRun.tool_calls || []).length === 0 ? (
            <div className="sysp-empty">Не вызывались</div>
          ) : (
            <table className="sett-tbl">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Имя</th>
                  <th>Ок</th>
                  <th>мс</th>
                  <th>символов</th>
                </tr>
              </thead>
              <tbody>
                {(openRun.tool_calls || []).map((t, i) => (
                  <tr key={i}>
                    <td>{i + 1}</td>
                    <td>{t.name}</td>
                    <td>{t.ok === false ? 'нет' : 'да'}</td>
                    <td>{t.ms ?? '—'}</td>
                    <td>{t.result_chars ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {openRun.answer_excerpt ? (
            <>
              <h4 style={{ margin: '12px 0 6px' }}>Ответ (фрагмент)</h4>
              <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12, maxHeight: 220, overflow: 'auto' }}>
                {String(openRun.answer_excerpt).slice(0, 4000)}
              </pre>
            </>
          ) : null}
        </div>
      )}

      {/* Последние раны Conductor */}
      <h3 className="sysp-section-title" style={{ marginTop: 24 }}>🎼 Последние раны Conductor</h3>
      {!runs ? (
        <div className="sysp-empty">Данных нет (или эндпоинт недоступен)</div>
      ) : Array.isArray(runs?.runs) && runs.runs.length > 0 ? (
        <table className="sett-tbl">
          <thead>
            <tr>
              <th>ID</th>
              <th>Status</th>
              <th>Старт</th>
              <th>Tenant</th>
            </tr>
          </thead>
          <tbody>
            {runs.runs.slice(0, 15).map((r) => (
              <tr key={r.id}>
                <td>{r.id}</td>
                <td>{r.status || '—'}</td>
                <td>{fmtDateTime(r.created_at)}</td>
                <td>{r.tender_id || r.estimate_id || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="sysp-empty">Ранов пока нет</div>
      )}
    </div>
  );
}
