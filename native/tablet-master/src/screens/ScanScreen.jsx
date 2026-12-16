/**
 * Экран сканирования: камера, распознавание, подтверждение, алкотест, результат.
 *
 * Шаги по матрице: idle → scan → confirm → alco → result
 * Плюс ветки crew (ручной выбор), no_template (нет фото/согласия), unrecognized.
 *
 * КЛЮЧЕВОЕ ТЕХНИЧЕСКОЕ РЕШЕНИЕ: живое превью камеры живёт ВНЕ React-дерева.
 * Видеоэлемент создаётся один раз в эффекте и не пересоздаётся при смене шага.
 * Если держать его в JSX, любой ререндер (смена шага, тост, тик) уничтожает
 * элемент, поток getUserMedia рвётся, и превью мигает — ровно та проблема,
 * которую мы лечили в face-id.
 */

import { useEffect, useRef, useState } from 'react';
import { CardFrame, EmployeeCard, Dialog } from '../components/ui';

const INSTRUCTION = 'Расположите планшет на уровне лица и попросите сотрудника смотреть прямо '
  + 'в камеру, сохраняя неподвижность до завершения сканирования. Убедитесь, что лицо '
  + 'хорошо освещено и полностью попадает в кадр.';

/**
 * Живое превью камеры.
 *
 * Возвращает ref на контейнер: <video> создаётся императивно, чтобы React
 * никогда его не удалял. Это не «оптимизация», а условие работы камеры.
 */
function useCameraPreview(enabled) {
  const hostRef = useRef(null);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;

    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError('Камера недоступна в этом браузере');
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: 'user',
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;

        // Создаём <video> вручную и кладём в контейнер, минуя JSX.
        const host = hostRef.current;
        if (!host) return;
        host.innerHTML = '';
        const video = document.createElement('video');
        video.setAttribute('playsinline', 'true');
        video.setAttribute('autoplay', 'true');
        video.muted = true;
        video.style.width = '100%';
        video.style.height = '100%';
        video.style.objectFit = 'cover';
        host.appendChild(video);
        video.srcObject = stream;
        await video.play().catch(() => {});
        videoRef.current = video;
        setError(null);
      } catch (e) {
        setError(e.name === 'NotAllowedError'
          ? 'Доступ к камере запрещён. Разрешите камеру в настройках устройства.'
          : 'Не удалось запустить камеру');
      }
    };

    start();

    return () => {
      cancelled = true;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      if (hostRef.current) hostRef.current.innerHTML = '';
      videoRef.current = null;
    };
  }, [enabled]);

  /** Кадр с текущего потока → base64 JPEG. */
  const grabFrame = (maxSide = 720, quality = 0.85) => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return null;
    const scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', quality).split(',')[1];
  };

  return { hostRef, grabFrame, error };
}

export default function ScanScreen({ state, actions, handlers }) {
  const { tabletStep, tabletCandidate, tabletResult, tabletAlcoRequired,
    tabletAlcoFaceVerified, tabletCandidate: cand, offline } = state;

  const cameraActive = ['idle', 'scan', 'confirm'].includes(tabletStep);
  const { hostRef, grabFrame, error: camError } = useCameraPreview(cameraActive);

  const [busy, setBusy] = useState(false);
  const [stepError, setStepError] = useState(null);

  // Автозапуск распознавания при входе на экран
  useEffect(() => {
    if (tabletStep === 'idle') {
      actions.step('scan');
    }
  }, [tabletStep, actions]);

  const runIdentify = async () => {
    setBusy(true);
    setStepError(null);
    try {
      const frame = grabFrame();
      if (!frame) {
        setStepError('Кадр не получен. Проверьте камеру.');
        actions.step('scan');
        return;
      }
      const r = await handlers.identify(frame);
      if (r && r.candidate) {
        actions.candidate(r.candidate, 'confirm');
      } else {
        actions.step('unrecognized');
      }
    } catch (e) {
      if (e.offline) {
        // Офлайн: серверное распознавание недоступно. На планшете в APK здесь
        // работает локальная модель; в вебе честно говорим, что нужен мастер.
        setStepError('Нет связи: распознавание недоступно. Подтвердите личность вручную.');
        actions.step('crew');
      } else {
        setStepError(e.message || 'Ошибка распознавания');
        actions.step('unrecognized');
      }
    } finally {
      setBusy(false);
    }
  };

  const confirmYes = async () => {
    setBusy(true);
    try {
      await handlers.confirmCandidate();
    } finally {
      setBusy(false);
    }
  };

  const confirmNo = () => {
    actions.clearCandidate();
    actions.step('scan');
  };

  return (
    <>
      <div className="kiosk">
        {/* Камера: контейнер, в который видео кладётся императивно */}
        <div className="kiosk__cam">
          <div ref={hostRef} className="kiosk__video" />
          {cameraActive && <div className="kiosk__overlay" />}
          <div className="kiosk__ring" aria-hidden="true" />

          <div className="kiosk__cam-hint">
            {tabletStep === 'confirm'
              ? 'Сверьте лицо на экране с фотографией профиля'
              : 'Смотрите прямо в камеру, не двигайтесь'}
          </div>

          {camError && <div className="kiosk__cam-error">{camError}</div>}
        </div>

        <div className="kiosk__panel">
          <div className="tm-page-head">
            <div>
              <div className="tm-kicker">
                {state.tabletClosingMode ? 'Повторная проверка' : 'Выход на смену'}
              </div>
              <h1>
                {{
                  idle: 'Распознавание',
                  scan: 'Распознавание',
                  confirm: 'Подтвердите личность',
                  alco: 'Обязательный алкотест',
                  result: 'Результат',
                  crew: 'Ручной выбор',
                  no_template: 'Профиль не подготовлен',
                  unrecognized: 'Лицо не распознано',
                }[tabletStep] || 'Распознавание'}
              </h1>
            </div>
            <button className="btn btn--icon" onClick={actions.home} aria-label="Домой" title="Домой">
              ⌂
            </button>
          </div>

          {stepError && <div className="tm-error" role="alert">{stepError}</div>}

          {/* ── idle / scan ───────────────────────────────────────────── */}
          {(tabletStep === 'idle' || tabletStep === 'scan') && (
            <>
              <p className="tm-instruction">{INSTRUCTION}</p>
              <button
                className="btn btn--primary btn--xl"
                onClick={runIdentify}
                disabled={busy}
              >
                {busy ? 'Распознаём…' : 'Запустить распознавание'}
              </button>

              <button
                className="btn btn--ghost"
                onClick={() => actions.step('crew')}
              >
                Найти в бригаде вручную
              </button>
            </>
          )}

          {/* ── confirm ──────────────────────────────────────────────── */}
          {tabletStep === 'confirm' && cand && (
            <>
              <EmployeeCard employee={cand} />
              <div className="tm-confirm-actions">
                <button
                  className="btn btn--ghost btn--xl"
                  onClick={confirmNo}
                  disabled={busy}
                >
                  Не совпадает
                </button>
                <button
                  className="btn btn--primary btn--xl"
                  onClick={confirmYes}
                  disabled={busy}
                >
                  {busy ? 'Проверяем…' : 'Да, это он'}
                </button>
              </div>
            </>
          )}

          {/* ── alco ─────────────────────────────────────────────────── */}
          {tabletStep === 'alco' && cand && (
            <>
              <EmployeeCard employee={cand} />

              <div className="tm-alco">
                <div className="tm-alco__badge">обязательный алкотест</div>

                {!tabletAlcoFaceVerified ? (
                  <>
                    <p className="tm-instruction">
                      Сначала повторно подтвердите лицо того же сотрудника:
                      без этого результат не принимается.
                    </p>
                    <button
                      className="btn btn--primary btn--xl"
                      onClick={handlers.alcoFaceVerify}
                      disabled={busy}
                    >
                      Подтвердить лицо
                    </button>
                  </>
                ) : (
                  <>
                    <p className="tm-instruction">Личность подтверждена. Зафиксируйте результат.</p>
                    <div className="tm-confirm-actions">
                      <button
                        className="btn btn--danger btn--xl"
                        onClick={() => actions.dialog('drunk')}
                      >
                        Нетрезв
                      </button>
                      <button
                        className="btn btn--primary btn--xl"
                        onClick={handlers.alcoSober}
                        disabled={busy}
                      >
                        Трезв
                      </button>
                    </div>
                  </>
                )}

                {state.tabletAlcoSelection?.fallback === 'first_k' && (
                  <p className="tm-note tm-note--warn">
                    Жеребьёвка недоступна — тест по правилу первых трёх
                  </p>
                )}
              </div>

              {/* Домой при алкотесте: назначение НЕ сбрасывается */}
              <button className="btn btn--ghost" onClick={actions.home}>
                Домой (тест останется назначенным)
              </button>
            </>
          )}

          {/* ── result ───────────────────────────────────────────────── */}
          {tabletStep === 'result' && tabletResult && (
            <>
              <div className={`tm-result tm-result--${tabletResult.tone || 'ok'}`}>
                <div className="tm-result__title">{tabletResult.title}</div>
                {tabletResult.sub && <p>{tabletResult.sub}</p>}

                {/* Статус приёма: «принято сервером» ≠ «сохранено локально» */}
                <div className="tm-result__status">
                  {tabletResult.acceptedLocally
                    ? 'Сохранено локально · ждёт синхронизации'
                    : 'Принято сервером'}
                </div>
              </div>

              {tabletCandidate && <EmployeeCard employee={tabletCandidate} />}

              <button className="btn btn--primary btn--xl" onClick={handlers.nextWorker}>
                Следующий сотрудник
              </button>
            </>
          )}

          {/* ── crew: ручной выбор ───────────────────────────────────── */}
          {tabletStep === 'crew' && (
            <>
              <p className="tm-instruction">
                Ручной поиск помогает найти профиль, но НЕ заменяет распознавание:
                личность всё равно подтверждается.
              </p>
              <div className="tm-crew">
                {state.crew.map((e) => (
                  <button
                    key={e.employee_id}
                    className="tm-crew__item"
                    onClick={() => handlers.pickCrew(e.employee_id)}
                    disabled={e.face_status === 'no_consent'}
                  >
                    <strong>{e.fio}</strong>
                    <small>{e.position || '—'}</small>
                    {e.face_status !== 'ok' && (
                      <span className="tm-crew__badge">
                        {{ no_photo: 'нет фото', no_consent: 'нет согласия', low_quality: 'слабый эталон' }[e.face_status]}
                      </span>
                    )}
                  </button>
                ))}
                {state.crew.length === 0 && (
                  <p className="tm-muted">Состав бригады не загружен</p>
                )}
              </div>
              <button className="btn btn--ghost" onClick={() => actions.step('scan')}>
                Назад к камере
              </button>
            </>
          )}

          {/* ── no_template ──────────────────────────────────────────── */}
          {tabletStep === 'no_template' && cand && (
            <>
              <div className="tm-warn-box">
                <strong>Профиль не подготовлен</strong>
                <p>
                  {cand.face_status === 'no_consent'
                    ? 'Сотрудник не подписал согласие на биометрию. Без согласия распознавание не выполняется.'
                    : cand.face_status === 'no_photo'
                      ? 'Нет эталонного фото. Его добавляет офис-менеджер в карточке работника.'
                      : 'Эталонное фото слабое — стоит переснять.'}
                </p>
              </div>
              <ul className="tm-steps-list">
                <li>Добавить фотографию сотрудника в карточке CRM</li>
                <li>Попросить сотрудника подписать согласие в приложении</li>
                <li>Либо оформить допуск через мастера без биометрии</li>
              </ul>
              <button className="btn btn--ghost" onClick={() => actions.step('scan')}>
                Назад к камере
              </button>
            </>
          )}

          {/* ── unrecognized ─────────────────────────────────────────── */}
          {tabletStep === 'unrecognized' && (
            <>
              <div className="tm-warn-box">
                <strong>Лицо не распознано</strong>
                <p>Попросите поправить положение и освещение, затем повторите.</p>
              </div>
              <div className="tm-confirm-actions">
                <button className="btn btn--ghost btn--xl" onClick={() => actions.step('scan')}>
                  Повторить
                </button>
                <button className="btn btn--primary btn--xl" onClick={() => actions.step('crew')}>
                  Найти вручную
                </button>
              </div>
            </>
          )}

          {offline && (
            <p className="tm-note tm-note--warn">
              Нет сети: работаем офлайн, события уйдут при связи
            </p>
          )}
        </div>
      </div>

      {/* Подтверждение «Нетрезв» — критическое, не закрывается по фону */}
      {state.tabletDialog === 'drunk' && (
        <Dialog
          title="Подтвердить результат «Нетрезв»?"
          text="Выход на смену будет заблокирован на 24 часа. Снять блокировку сможет только администратор."
          confirmLabel="Нетрезв"
          danger
          onConfirm={handlers.alcoDrunk}
          onCancel={actions.closeDialog}
        />
      )}
      {state.tabletDialog === 'close-drunk' && (
        <Dialog
          title="Подтвердить результат «Нетрезв»?"
          text="Смена продолжается по остальным сотрудникам. Этот работник получит блокировку 24 часа."
          confirmLabel="Нетрезв"
          danger
          onConfirm={handlers.closeDrunk}
          onCancel={actions.closeDialog}
        />
      )}
    </>
  );
}
