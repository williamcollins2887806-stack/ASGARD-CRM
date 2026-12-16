/**
 * QR-сканер тикета.
 *
 * Раздел 22 архитектуры: телефон рабочего выдаёт QR, планшет его принимает.
 * Проверки: подпись, срок, объект, связь с сотрудником, занятость другим
 * планшетом, повторное использование.
 *
 * В вебе сканируем через BarcodeDetector, если он есть. На планшете в APK
 * камера идёт через нативный слой — тот же экран, другой источник кадра.
 */

import { useEffect, useRef, useState } from 'react';
import { CardFrame } from '../components/ui';

function useQrCamera(enabled, onCode) {
  const hostRef = useRef(null);
  const streamRef = useRef(null);
  const [error, setError] = useState(null);
  const [supported, setSupported] = useState(true);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    let raf = null;
    let detector = null;

    const start = async () => {
      if (!('BarcodeDetector' in window)) {
        setSupported(false);
        setError('Сканер QR не поддерживается этим браузером. Введите код вручную.');
        return;
      }
      detector = new window.BarcodeDetector({ formats: ['qr_code'] });

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment', width: { ideal: 1280 } },
          audio: false,
        });
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = stream;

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

        const scan = async () => {
          if (cancelled) return;
          try {
            const codes = await detector.detect(video);
            if (codes && codes.length) {
              onCode(codes[0].rawValue);
              return; // нашли — останавливаем цикл
            }
          } catch (_) { /* кадр не готов — продолжаем */ }
          raf = requestAnimationFrame(scan);
        };
        scan();
      } catch (e) {
        setError(e.name === 'NotAllowedError'
          ? 'Доступ к камере запрещён'
          : 'Не удалось запустить камеру');
      }
    };

    start();

    return () => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      if (hostRef.current) hostRef.current.innerHTML = '';
    };
  }, [enabled, onCode]);

  return { hostRef, error, supported };
}

export default function QrScreen({ state, actions, handlers }) {
  const [manual, setManual] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const onCode = async (code) => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await handlers.useTicket(code);
      setResult(r);
      if (r && r.ok) {
        // Успешный тикет ведёт к повторной сверке лица и алкотесту.
        setTimeout(() => handlers.afterTicket(), 400);
      }
    } catch (e) {
      setResult({ ok: false, error: e.message });
    } finally {
      setBusy(false);
    }
  };

  const { hostRef, error } = useQrCamera(!result, onCode);

  const errorText = result && !result.ok
    ? ({
      ticket_used: 'Тикет уже использован',
      ticket_busy: 'Тикет занят другим планшетом',
      ticket_expired: 'Тикет истёк',
      not_found: 'Тикет не найден',
    }[result.code] || result.error || 'Тикет не принят')
    : null;

  return (
    <CardFrame title="Сканирование QR-кода" kicker="Обязательная проверка" onHome={actions.home}>
      <div className="tm-qr-layout">
        <div className="tm-qr-camera">
          <div className="tm-qr-camera__top">
            <span className="tm-qr-live-dot" />
            КАМЕРА СКАНЕРА
            <span className="grow" />
            <span>{state.offline ? 'ОФЛАЙН' : 'ОНЛАЙН'}</span>
          </div>

          <div className="tm-qr-viewfinder">
            <div ref={hostRef} className="tm-qr-video" />
            <div className="tm-qr-corner tm-qr-corner--tl" />
            <div className="tm-qr-corner tm-qr-corner--tr" />
            <div className="tm-qr-corner tm-qr-corner--bl" />
            <div className="tm-qr-corner tm-qr-corner--br" />
            <div className="tm-qr-scanline" />
          </div>

          <div className="tm-qr-camera__hint">Расположите QR-код внутри рамки</div>
          {error && <div className="kiosk__cam-error">{error}</div>}
        </div>

        <div className="tm-qr-info">
          {errorText && <div className="tm-error" role="alert">{errorText}</div>}

          {result && result.ok && (
            <div className="tm-qr-ok">
              <strong>{result.employee ? result.employee.fio : 'Сотрудник из тикета'}</strong>
              <p>Лицо нужно сверить повторно — алкотест без этого не засчитывается.</p>
            </div>
          )}

          {!result && (
            <>
              <p className="tm-instruction">
                Попросите рабочего открыть QR-тикет на телефоне и поднести экран к камере.
              </p>

              <label className="tm-field">
                <span className="tm-field__label">Или введите код тикета</span>
                <div className="tm-field__wrap">
                  <input
                    className="tm-field__input"
                    value={manual}
                    onChange={(e) => setManual(e.target.value)}
                    placeholder="00000000-0000-0000-0000-000000000000"
                  />
                </div>
              </label>
              <button
                className="btn btn--primary"
                disabled={!manual.trim() || busy}
                onClick={() => onCode(manual.trim())}
              >
                {busy ? 'Проверяем…' : 'Принять тикет'}
              </button>
            </>
          )}

          {result && (
            <button className="btn btn--ghost" onClick={() => setResult(null)}>
              Сканировать другой
            </button>
          )}
        </div>
      </div>
    </CardFrame>
  );
}
