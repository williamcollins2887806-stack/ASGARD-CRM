/**
 * Attendance 3.0 — баннер согласия на биометрию (152-ФЗ).
 *
 * ADR-6: баннер + галочка, без SMS. Показывается над экраном смены, пока
 * сотрудник не подписал актуальную версию документа.
 *
 * Визуал: используем существующие Banner / Card / KeyButton из дизайн-системы
 * полевого модуля. Никаких новых стилей — рабочий не должен заметить подмены.
 *
 * Поведение:
 *   нет согласия      → баннер с текстом и кнопкой «Прочитал(а) и согласен(на)»;
 *   согласие получено → компонент возвращает null;
 *   отозвано          → баннер показывается снова;
 *   версия изменилась → показывается снова (переподписание).
 */

import { useCallback, useEffect, useState } from 'react';
import { ShieldCheck, AlertTriangle } from 'lucide-react';
import { Banner, Card, KeyButton } from '@/components/field/ui';

const CONSENT_KEY = 'attendance_consent';

/**
 * Локальная отметка о согласии.
 *
 * Дублируем на клиенте, чтобы не дёргать сервер на каждом открытии экрана.
 * Источник истины — сервер: при рассинхроне он покажет «нет согласия»,
 * и баннер вернётся.
 *
 * Храним версию и хеш: если текст поправят, версия изменится и потребуется
 * переподписание, а не «согласие по умолчанию».
 */
export function readLocalConsent() {
  try {
    return JSON.parse(localStorage.getItem(CONSENT_KEY) || 'null');
  } catch (_) {
    return null;
  }
}

export function writeLocalConsent(value) {
  try {
    localStorage.setItem(CONSENT_KEY, JSON.stringify(value));
  } catch (_) { /* приватный режим — не критично */ }
}

export function clearLocalConsent() {
  try { localStorage.removeItem(CONSENT_KEY); } catch (_) { /* */ }
}

/**
 * Баннер согласия.
 *
 * @param doc       — { version, title, body, hash } с сервера
 * @param signed    — подписано ли на сервере
 * @param onAccept  — async ({version,hash}) => { ok }
 * @param onNeedDoc — если doc не пришёл, попросить загрузить
 */
export default function ConsentBanner({ doc, signed, onAccept, onNeedDoc, loading }) {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [local, setLocal] = useState(() => readLocalConsent());

  useEffect(() => {
    if (!doc && onNeedDoc) onNeedDoc();
  }, [doc, onNeedDoc]);

  // Согласие действительно, только если версия и хеш совпадают с текущим документом.
  const localValid = !!(local && doc && local.version === doc.version && local.hash === doc.hash);
  if (signed || localValid) return null;

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await onAccept({ version: doc.version, hash: doc.hash });
      if (r && r.ok) {
        const value = { version: doc.version, hash: doc.hash, at: new Date().toISOString() };
        writeLocalConsent(value);
        setLocal(value);
      } else {
        setError((r && r.reason) || 'Не удалось сохранить согласие');
      }
    } catch (e) {
      setError(e.message || 'Ошибка сети');
    } finally {
      setBusy(false);
    }
  };

  if (loading && !doc) {
    return (
      <Banner
        tone="warning"
        icon={AlertTriangle}
        title="Проверяем согласие"
        text="Загружаем текст документа…"
      />
    );
  }

  return (
    <Card variant="raised" className="p-4" style={{ borderLeft: '3px solid var(--warning, #d97706)' }}>
      <div className="flex items-start gap-3">
        <ShieldCheck
          size={20}
          strokeWidth={2.2}
          style={{ color: 'var(--warning, #d97706)', marginTop: 2, flexShrink: 0 }}
        />
        <div className="flex-1 min-w-0">
          <p className="font-semibold text-sm" style={{ color: 'var(--text-primary)' }}>
            {doc ? doc.title : 'Согласие на обработку биометрии'}
          </p>
          <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)', lineHeight: 1.5 }}>
            Без согласия допуск на объект оформляется через мастера, без распознавания лица.
          </p>

          {expanded && doc && (
            <div
              style={{
                maxHeight: 260,
                overflowY: 'auto',
                margin: '12px 0',
                padding: '10px 12px',
                borderRadius: 12,
                background: 'var(--panel, #f5f7fa)',
                fontSize: 12,
                lineHeight: 1.55,
                color: 'var(--text-secondary)',
                whiteSpace: 'pre-wrap',
              }}
            >
              {doc.body}
            </div>
          )}

          {error && (
            <p className="text-xs mt-2" style={{ color: 'var(--danger-ink, #b91c1c)' }}>{error}</p>
          )}

          <div className="flex gap-2 mt-3" style={{ flexWrap: 'wrap' }}>
            {doc && (
              <KeyButton tone="neutral" size="sm" onClick={() => setExpanded((v) => !v)}>
                {expanded ? 'Свернуть текст' : 'Прочитать текст'}
              </KeyButton>
            )}
            {/*
              Кнопка НЕ блокируется отсутствием doc.
              Раньше было `disabled={busy || !doc}`: если текст не загрузился
              (404 из-за двойного префикса, сеть), сотрудник видел баннер
              с мёртвой кнопкой и не мог подписать вообще.
              Теперь нажатие сначала догружает документ, затем подписывает.
            */}
            <KeyButton
              tone="accent"
              size="sm"
              onClick={doc ? accept : async () => {
                setBusy(true);
                setError(null);
                try {
                  const d = onNeedDoc ? await onNeedDoc() : null;
                  if (!d) {
                    setError('Не удалось загрузить текст согласия. Проверьте связь и повторите.');
                    return;
                  }
                  const r = await onAccept({ version: d.version, hash: d.hash });
                  if (r && r.ok) {
                    const value = { version: d.version, hash: d.hash, at: new Date().toISOString() };
                    writeLocalConsent(value);
                    setLocal(value);
                  } else {
                    setError((r && r.reason) || 'Не удалось сохранить согласие');
                  }
                } catch (e) {
                  setError(e.message || 'Ошибка сети');
                } finally {
                  setBusy(false);
                }
              }}
              disabled={busy}
            >
              {busy ? 'Сохраняем…' : 'Прочитал(а) и согласен(на)'}
            </KeyButton>
          </div>

          {doc && (
            <p className="text-xs mt-2" style={{ color: 'var(--text-tertiary)' }}>
              Версия документа: {doc.version}
            </p>
          )}
        </div>
      </div>
    </Card>
  );
}

/**
 * Хук: загрузка документа согласия и подписание.
 *
 * Отделён от компонента, чтобы FieldShift не занимался деталями запросов
 * и мог переиспользовать состояние в других экранах.
 */
export function useConsent(api, employeeId) {
  const [doc, setDoc] = useState(null);
  const [signed, setSigned] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const loadDoc = useCallback(async () => {
    if (doc) return doc;
    try {
      const d = await api('/api/attendance/consent/doc');
      setDoc(d);
      return d;
    } catch (e) {
      setError(e.message);
      return null;
    } finally {
      setLoading(false);
    }
  }, [api, doc]);

  const accept = useCallback(async ({ hash }) => {
    const d = doc || (await loadDoc());
    if (!d) return { ok: false, reason: 'Документ согласия не загружен' };
    try {
      await api('/api/attendance/consent', {
        employee_id: employeeId,
        doc_hash: hash || d.hash,
        device_info: navigator.userAgent,
      });
      setSigned(true);
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }, [api, doc, employeeId, loadDoc]);

  useEffect(() => { loadDoc(); }, [loadDoc]);

  return { doc, signed, loading, error, accept, reload: loadDoc };
}
