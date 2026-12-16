/**
 * Опросный лист — мобильная шторка. (22.11.2026)
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ КОМПОНЕНТ, А НЕ ТОТ ЖЕ ДЕСКТОПНЫЙ.
 * На телефоне нельзя рисовать форму из 60 полей: оператор стоит в цеху,
 * одной рукой, печатать неудобно. Поэтому:
 *   - ОДИН вопрос на экран, крупно;
 *   - ответ — касанием по большой кнопке, печатать почти не нужно;
 *   - свайп/кнопки вперёд-назад, счётчик «7 из 23» сверху;
 *   - если звонок приняли на телефон и печатать было нечем, лист приходит
 *     уже заполненным ИИ — сверху плашка, остаётся проверить.
 *
 * Расхождения показываются так же, как на десктопе: подсветка, цитата,
 * «Принять»/«Оставить». Молча ничего не перезаписывается.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Check, Sparkles } from 'lucide-react';
import { api } from '@/api/client';
import { BottomSheet } from '@/components/shared/BottomSheet';

/** Вопрос считается отвеченным, если значение непустое. */
function isFilled(v) {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

function flattenItems(blocks) {
  const out = [];
  (blocks || []).forEach((b) => {
    (b.items || []).forEach((it) => {
      if (it.kind !== 'note') out.push({ ...it, blockTitle: b.title, blockIndex: b.index });
    });
  });
  return out;
}

export function QuestionnaireSheet({ open, onClose, callId, preTenderId }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [view, setView] = useState(null);
  const [answers, setAnswers] = useState({});
  const [aiFilled, setAiFilled] = useState({});
  const [conflicts, setConflicts] = useState([]);
  const [idx, setIdx] = useState(0);
  const [saving, setSaving] = useState(false);

  /* ── загрузка ─────────────────────────────────────────────────────── */

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setError(null);

    const load = async () => {
      try {
        let res;
        if (callId) {
          res = await api.get(`/questionnaires/by-call/${callId}`);
        } else if (preTenderId) {
          res = await api.get(`/questionnaires/by-pre-tender/${preTenderId}`);
        } else {
          res = { fill: null };
        }

        if (!alive) return;

        if (res && res.fill) {
          setView(res);
          setAnswers(res.fill.answers || {});
          setAiFilled(res.fill.ai_filled || {});
          setConflicts(res.fill.conflicts || []);
          setLoading(false);
          return;
        }

        // Листа нет — создаём первый доступный шаблон.
        const tpl = await api.get('/questionnaires/templates');
        const code = tpl?.templates?.[0]?.code;
        if (!code) throw new Error('Нет доступных шаблонов');

        const created = await api.post('/questionnaires/fills', {
          code,
          call_id: callId || null,
          pre_tender_id: preTenderId || null,
        });
        if (!alive) return;
        setView(created);
        setAnswers(created.fill?.answers || {});
        setAiFilled(created.fill?.ai_filled || {});
        setConflicts(created.fill?.conflicts || []);
        setLoading(false);
      } catch (e) {
        if (!alive) return;
        setError(e?.message || 'Не удалось открыть лист');
        setLoading(false);
      }
    };

    load();
    return () => { alive = false; };
  }, [open, callId, preTenderId]);

  const items = useMemo(
    () => flattenItems(view?.template?.blocks),
    [view]
  );

  const filledCount = useMemo(
    () => items.filter((it) => isFilled(answers[it.qid])).length,
    [items, answers]
  );

  /**
   * Порядок показа: сначала незаполненные — оператор сразу видит, что спросить.
   * Заполненные остаются доступными (листаем назад), но не мешают.
   */
  const order = useMemo(() => {
    const empty = items.filter((it) => !isFilled(answers[it.qid]));
    const done = items.filter((it) => isFilled(answers[it.qid]));
    return [...empty, ...done];
  }, [items, answers]);

  const current = order[idx] || null;

  /* ── сохранение ───────────────────────────────────────────────────── */

  const save = useCallback(
    async (nextAnswers) => {
      if (!view?.fill?.id) return;
      setSaving(true);
      try {
        const res = await api.put(`/questionnaires/fills/${view.fill.id}`, {
          answers: nextAnswers,
        });
        setView(res);
        setConflicts(res?.fill?.conflicts || []);
      } catch (_) {
        /* тихо: значение осталось в локальном состоянии */
      } finally {
        setSaving(false);
      }
    },
    [view]
  );

  const setValue = useCallback(
    (qid, value) => {
      setAnswers((prev) => {
        const next = { ...prev, [qid]: value };
        // правка человека снимает метку «ИИ»
        setAiFilled((af) => {
          if (!af[qid]) return af;
          const copy = { ...af };
          delete copy[qid];
          return copy;
        });
        save(next);
        return next;
      });
    },
    [save]
  );

  const resolveConflict = useCallback(
    async (qid, choice) => {
      if (!view?.fill?.id) return;
      try {
        const res = await api.post(
          `/questionnaires/fills/${view.fill.id}/conflicts/${encodeURIComponent(qid)}`,
          { choice }
        );
        setView(res);
        setAnswers(res?.fill?.answers || {});
        setConflicts(res?.fill?.conflicts || []);
      } catch (_) { /* оставляем как есть */ }
    },
    [view]
  );

  /* ── рендер вопроса ───────────────────────────────────────────────── */

  const renderInput = (it) => {
    const val = answers[it.qid];
    const conflict = conflicts.find((c) => c.qid === it.qid);

    if (it.kind === 'choice') {
      return (
        <div className="flex flex-col gap-2">
          {(it.options || []).map((o) => {
            const on = String(val || '').trim() === String(o).trim();
            return (
              <button
                key={o}
                type="button"
                onClick={() => setValue(it.qid, on ? '' : o)}
                className="w-full text-left rounded-xl px-4 py-3 transition-colors"
                style={{
                  border: `1px solid ${on ? 'var(--accent-blue)' : 'var(--border-norse)'}`,
                  background: on ? 'var(--bg-elevated)' : 'transparent',
                  color: on ? 'var(--text-primary)' : 'var(--text-secondary)',
                  fontWeight: on ? 600 : 400,
                  fontSize: 15,
                }}
              >
                {o}
              </button>
            );
          })}
          {conflict ? renderConflict(conflict) : null}
        </div>
      );
    }

    const multiline = it.kind === 'lines';
    return (
      <div>
        {multiline ? (
          <textarea
            value={val == null ? '' : String(val)}
            onChange={(e) => setValue(it.qid, e.target.value)}
            rows={Math.max(2, Math.min(5, Number(it.rows) || 2))}
            placeholder="—"
            className="w-full rounded-xl px-4 py-3"
            style={{
              border: `1px solid ${conflict ? 'var(--accent-gold)' : 'var(--border-norse)'}`,
              background: 'var(--bg-base)',
              color: 'var(--text-primary)',
              fontSize: 15,
              lineHeight: 1.4,
            }}
          />
        ) : (
          <input
            value={val == null ? '' : String(val)}
            onChange={(e) => setValue(it.qid, e.target.value)}
            inputMode={it.kind === 'num' ? 'numeric' : 'text'}
            placeholder="—"
            className="w-full rounded-xl px-4 py-3"
            style={{
              border: `1px solid ${conflict ? 'var(--accent-gold)' : 'var(--border-norse)'}`,
              background: 'var(--bg-base)',
              color: 'var(--text-primary)',
              fontSize: 15,
            }}
          />
        )}
        {conflict ? renderConflict(conflict) : null}
      </div>
    );
  };

  const renderConflict = (c) => (
    <div
      className="rounded-xl p-3 mt-2"
      style={{
        background: 'var(--bg-elevated)',
        border: '1px solid var(--accent-gold)',
      }}
    >
      {c.quote ? (
        <div className="text-xs italic mb-2" style={{ color: 'var(--text-secondary)' }}>
          Клиент сказал: «{c.quote}»
        </div>
      ) : null}
      <div className="text-sm mb-2" style={{ color: 'var(--text-primary)' }}>
        Заменить на <b>{c.ai}</b>?
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => resolveConflict(c.qid, 'accept')}
          className="flex-1 rounded-lg py-2 text-sm font-semibold"
          style={{ background: 'var(--accent-blue)', color: '#fff' }}
        >
          Принять
        </button>
        <button
          type="button"
          onClick={() => resolveConflict(c.qid, 'keep')}
          className="flex-1 rounded-lg py-2 text-sm"
          style={{
            border: '1px solid var(--border-norse)',
            color: 'var(--text-secondary)',
          }}
        >
          Оставить
        </button>
      </div>
    </div>
  );

  /* ── каркас ───────────────────────────────────────────────────────── */

  const hasAiFill = Object.keys(aiFilled).length > 0;
  const pct = items.length ? Math.round((filledCount / items.length) * 100) : 0;

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Опросный лист"
      maxHeight="92vh"
      footer={
        <div className="pb-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setIdx((i) => Math.max(0, i - 1))}
              disabled={idx === 0}
              className="rounded-lg px-3 py-2"
              style={{
                border: '1px solid var(--border-norse)',
                color: idx === 0 ? 'var(--text-tertiary)' : 'var(--text-secondary)',
              }}
              aria-label="Назад"
            >
              <ChevronLeft size={18} />
            </button>

            <button
              type="button"
              onClick={() => setIdx((i) => Math.min(order.length - 1, i + 1))}
              disabled={idx >= order.length - 1}
              className="flex-1 rounded-lg py-2.5 font-semibold flex items-center justify-center gap-2"
              style={{
                background: 'var(--accent-blue)',
                color: '#fff',
                opacity: idx >= order.length - 1 ? 0.5 : 1,
              }}
            >
              {idx >= order.length - 1 ? (
                <>
                  <Check size={18} /> Готово
                </>
              ) : (
                <>
                  Дальше <ChevronRight size={18} />
                </>
              )}
            </button>
          </div>
          {saving ? (
            <div className="text-center text-xs mt-2" style={{ color: 'var(--text-tertiary)' }}>
              Сохранение…
            </div>
          ) : null}
        </div>
      }
    >
      {loading ? (
        <div className="py-10 text-center" style={{ color: 'var(--text-tertiary)' }}>
          Загрузка…
        </div>
      ) : error ? (
        <div className="py-10 text-center" style={{ color: 'var(--accent-red, #f87171)' }}>
          {error}
        </div>
      ) : !current ? (
        <div className="py-10 text-center" style={{ color: 'var(--text-tertiary)' }}>
          В листе нет вопросов.
        </div>
      ) : (
        <div className="pb-4">
          {/* прогресс */}
          <div className="flex items-center gap-3 mb-3">
            <div className="flex-1 h-1 rounded-full" style={{ background: 'var(--bg-elevated)' }}>
              <div
                className="h-1 rounded-full"
                style={{ width: `${pct}%`, background: 'var(--accent-blue)' }}
              />
            </div>
            <span className="text-xs tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {filledCount} из {items.length}
            </span>
          </div>

          {/* плашка ИИ */}
          {hasAiFill ? (
            <div
              className="flex items-start gap-2 rounded-xl px-3 py-2 mb-3"
              style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-norse)' }}
            >
              <Sparkles size={14} style={{ color: 'var(--accent-blue)', marginTop: 2 }} />
              <div className="text-xs" style={{ color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                ИИ заполнил по разговору {Object.keys(aiFilled).length} пол
                {Object.keys(aiFilled).length === 1 ? 'е' : 'ей'}. Проверьте — говорит ли клиент так же.
              </div>
            </div>
          ) : null}

          {/* вопрос */}
          <div className="text-xs mb-1" style={{ color: 'var(--text-tertiary)' }}>
            {current.blockTitle}
          </div>
          <div className="text-base font-semibold mb-1" style={{ color: 'var(--text-primary)', lineHeight: 1.35 }}>
            {current.text}
          </div>
          <div className="text-xs mb-3" style={{ color: 'var(--text-tertiary)' }}>
            Вопрос {idx + 1} из {order.length}
          </div>

          {renderInput(current)}
        </div>
      )}
    </BottomSheet>
  );
}

export default QuestionnaireSheet;
