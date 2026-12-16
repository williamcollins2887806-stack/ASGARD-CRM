/**
 * Базовые элементы планшета.
 *
 * Классы — из утверждённого рендера (kiosk-*, tm-*). Своих стилей не вводим:
 * любая новая «похожая» кнопка мгновенно ломает 1:1.
 */

import { useEffect, useRef, useState } from 'react';

export function CardFrame({ title, kicker, onHome, children, wide = false }) {
  return (
    <div className={`tm-page${wide ? ' tm-page--wide' : ''}`}>
      <div className="tm-page-head">
        <div>
          {kicker && <div className="tm-kicker">{kicker}</div>}
          <h1>{title}</h1>
        </div>
        {onHome && (
          <button className="btn btn--icon" onClick={onHome} aria-label="Домой" title="Домой">
            <HomeIcon />
          </button>
        )}
      </div>
      {children}
    </div>
  );
}

/** Домой — только значок, без подписи (раздел 3.3 архитектуры). */
export function HomeIcon({ size = 22 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true">
      <path d="M3 10.6 12 3l9 7.6" />
      <path d="M5.5 9.6V21h13V9.6" />
      <path d="M9.8 21v-6.2h4.4V21" />
    </svg>
  );
}

/** Точка сети: зелёная / жёлтая / красная — как в рендере. */
export function NetDot({ offline, syncing }) {
  const cls = offline ? 'is-offline' : syncing ? 'is-syncing' : 'is-online';
  return <span className={`kiosk-sync__dot ${cls}`} aria-hidden="true" />;
}

/**
 * Модальное подтверждение.
 *
 * Критические диалоги НЕ закрываются кликом по фону, если это опасно
 * (Нетрезв, завершение смены). Поэтому closeOnBackdrop по умолчанию false.
 */
export function Dialog({ title, text, confirmLabel, cancelLabel = 'Отмена',
  onConfirm, onCancel, danger = false, children }) {
  return (
    <div className="tm-modal" role="dialog" aria-modal="true">
      <div className="tm-modal__card">
        <h2>{title}</h2>
        {text && <p>{text}</p>}
        {children}
        <div className="tm-modal__actions">
          <button className="btn btn--ghost" onClick={onCancel}>{cancelLabel}</button>
          <button
            className={`btn ${danger ? 'btn--danger' : 'btn--primary'}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Тост.
 *
 * Автоскрытие через 2.6 с. Ключ передаётся, чтобы повторный тост с тем же
 * текстом всё равно показался заново (иначе мастер не увидит второго
 * предупреждения подряд).
 */
export function Toast({ toast, onDone }) {
  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => onDone && onDone(), 2600);
    return () => clearTimeout(t);
  }, [toast, onDone]);

  if (!toast) return null;
  const tone = toast.tone || 'ok';
  return (
    <div className={`toast toast--${tone}`} role="status">
      <div className="toast__t">{toast.title}</div>
      {toast.sub && <div className="toast__s">{toast.sub}</div>}
    </div>
  );
}

/**
 * Карточка сотрудника для подтверждения.
 *
 * По разделу 8.3: ФИО крупно, эталонное фото, должность, рейтинг.
 * Текущий кадр НЕ дублируем маленькой карточкой — он и так в левой области.
 */
export function EmployeeCard({ employee, modelId }) {
  const [imgError, setImgError] = useState(false);
  if (!employee) return null;

  const initials = String(employee.fio || '')
    .split(' ')
    .slice(0, 2)
    .map((w) => w.charAt(0))
    .join('')
    .toUpperCase();

  return (
    <div className="kiosk-employee-card">
      <div className="kiosk-employee-photo">
        {employee.photo_url && !imgError ? (
          <img
            src={employee.photo_url}
            alt=""
            onError={() => setImgError(true)}
          />
        ) : (
          <span className="kiosk-employee-photo__initials">{initials}</span>
        )}
      </div>
      <div className="kiosk-employee-info">
        <div className="kiosk-employee-name">{employee.fio}</div>
        <div className="kiosk-employee-role">{employee.position || 'Должность не указана'}</div>
        <div className="kiosk-employee-rating">
          <span aria-hidden="true">★</span>
          <span>Рейтинг</span>
          <strong>
            {employee.rating === null || employee.rating === undefined ? '—' : employee.rating}
            <small> / 10</small>
          </strong>
        </div>
        {employee.face_status && employee.face_status !== 'ok' && (
          <div className="tm-warn-line">
            {{
              no_photo: 'Нет эталонного фото',
              no_consent: 'Нет согласия на биометрию',
              low_quality: 'Слабое качество эталона — стоит переснять',
            }[employee.face_status] || employee.face_status}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Поле ввода с маскированным паролем.
 * Кнопка входа неактивна, пока оба поля пусты (раздел 3.1).
 */
export function LoginField({ label, value, onChange, type = 'text', autoFocus, id }) {
  const [show, setShow] = useState(false);
  const isPassword = type === 'password';
  return (
    <label className="tm-field">
      <span className="tm-field__label">{label}</span>
      <div className="tm-field__wrap">
        <input
          id={id}
          className="tm-field__input"
          type={isPassword && !show ? 'password' : 'text'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoFocus={autoFocus}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
        />
        {isPassword && (
          <button
            type="button"
            className="tm-field__eye"
            onClick={() => setShow((v) => !v)}
            aria-label={show ? 'Скрыть пароль' : 'Показать пароль'}
          >
            {show ? 'скрыть' : 'показать'}
          </button>
        )}
      </div>
    </label>
  );
}

/**
 * Тикающий таймер.
 *
 * ВАЖНО: обновляется через ref на текстовый узел, а не через setState.
 * setState каждую секунду перерисовывал бы дерево, и живое превью камеры
 * начинало бы дёргаться — ровно та проблема, что была в face-id.
 */
export function LiveTimer({ startedAt, className }) {
  const ref = useRef(null);

  useEffect(() => {
    const tick = () => {
      if (!ref.current || !startedAt) return;
      const total = Math.max(0, Math.floor((Date.now() - Number(startedAt)) / 1000));
      const h = String(Math.floor(total / 3600)).padStart(2, '0');
      const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
      const s = String(total % 60).padStart(2, '0');
      ref.current.textContent = `${h}:${m}:${s}`;
    };
    tick();
    const iv = setInterval(tick, 1000);
    return () => clearInterval(iv);
  }, [startedAt]);

  return <span ref={ref} className={className}>00:00:00</span>;
}

/** Обратный отсчёт блокировки: тоже через ref, без перерисовки дерева. */
export function BlockCountdown({ expiresAt }) {
  const ref = useRef(null);

  useEffect(() => {
    const tick = () => {
      if (!ref.current || !expiresAt) return;
      const ms = new Date(expiresAt).getTime() - Date.now();
      if (ms <= 0) { ref.current.textContent = 'блокировка снята'; return; }
      const total = Math.floor(ms / 1000);
      const h = String(Math.floor(total / 3600)).padStart(2, '0');
      const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
      const s = String(total % 60).padStart(2, '0');
      ref.current.textContent = `${h}:${m}:${s}`;
    };
    tick();
    const iv = setInterval(tick, 1000);
    return () => clearInterval(iv);
  }, [expiresAt]);

  return <span ref={ref} className="tm-block-count">—</span>;
}
