/**
 * Экран входа мастера.
 *
 * Раздел 3.1 архитектуры:
 *   - логотип, название объекта, индикатор сети;
 *   - поля «Логин мастера» и «Пароль», пароль маскирован;
 *   - кнопка доступна только после заполнения обоих полей;
 *   - при ошибке вход не выполняется и смена не открывается.
 *
 * ADR-4: подпись «Войти», а не «Войти и открыть смену». Вход открывает меню,
 * смена стартует отдельной кнопкой.
 *
 * РАЗМЕТКА ВАЖНА: бренд, название объекта и индикатор сети живут ВНУТРИ
 * тёмного оверлея камеры — там их стили рассчитаны на светлый текст.
 * В рендере это ровно так: `.kiosk__cam > .kiosk__overlay > brandBar`.
 * Если перенести их на светлую панель, белый текст становится невидимым
 * (проверено в браузере: rgba(255,255,255,.92) на rgba(255,255,255,.82)).
 */

import { useState } from 'react';
import { LoginField, NetDot } from '../components/ui';

export default function LoginScreen({ work, offline, onLogin }) {
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const canSubmit = login.trim().length > 0 && password.length > 0 && !busy;

  const submit = async (e) => {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const r = await onLogin(login.trim(), password);
      if (r && r.ok === false) setError(r.reason || 'Не удалось войти');
    } catch (err) {
      setError(
        err.offline
          ? 'Нет связи. Вход возможен только по действующему локальному разрешению.'
          : err.message || 'Неверный логин или пароль',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="kiosk">
      {/* Левая область: камера. Бренд и объект — внутри оверлея, как в рендере. */}
      <div className="kiosk__cam">
        <div className="kiosk__overlay">
          <div className="row">
            <div className="kiosk-brand">
              <span className="kiosk-brand__mark">А</span>
              <span>АСГАРД · CRM</span>
            </div>
            <span className="spacer" />
            <span className={`kiosk-status${offline ? ' is-off' : ''}`}>
              <i />
              {offline ? 'офлайн' : 'онлайн'}
            </span>
          </div>

          <div className="kiosk-camera-guide">
            <span className="kiosk-camera-guide__corners" />
            <span className="kiosk-camera-guide__label">КАМЕРА ОТМЕТКИ РАБОЧИХ</span>
          </div>

          {/* Название объекта: font-size 22, text-shadow под тёмный фон */}
          <div className="kiosk-site">
            {work ? work.work_title : 'Объект не привязан'}
          </div>
        </div>

        <div className="kiosk__ring" aria-hidden="true" />
      </div>

      {/* Правая панель: форма входа. Тёмный текст на светлом стекле. */}
      <div className="kiosk__panel kiosk__panel--login">
        <div className="kiosk-panel-heading">
          <div className="t-cap">ПЛАНШЕТ ОБЪЕКТА · ДОСТУП МАСТЕРА</div>
          <div className="t-title">Вход в систему</div>
          <div className="kiosk-panel-copy">
            Откройте смену под своей учётной записью CRM.
          </div>
        </div>

        <form onSubmit={submit} className="tm-form">
          <LoginField
            id="tablet-login"
            label="Логин мастера"
            value={login}
            onChange={setLogin}
            autoFocus
          />
          <LoginField
            id="tablet-password"
            label="Пароль"
            type="password"
            value={password}
            onChange={setPassword}
          />

          {error && <div className="tm-error" role="alert">{error}</div>}

          {/* Кнопка «Войти»: смена НЕ стартует автоматически (ADR-4). */}
          <button
            type="submit"
            className="btn btn--primary btn--xl"
            disabled={!canSubmit}
          >
            {busy ? 'Проверяем…' : 'Войти'}
          </button>
        </form>

        <div className="kiosk__statusline">
          <span>{work ? (work.site_address || work.work_title) : 'объект не привязан'}</span>
          <span className="spacer" />
          <NetDot offline={offline} />
          <span>{offline ? 'нет сети' : 'связь активна'}</span>
        </div>

        <p className="tm-note">
          Вход открывает главное меню. Смена запускается отдельной кнопкой
          «Начать смену».
        </p>
      </div>
    </div>
  );
}
