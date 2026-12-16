import { useCallback, useEffect, useRef, useState } from 'react';
import MimirPortrait from '../components/MimirPortrait';
import ParallaxStage from '../components/ParallaxStage';
import WeldCanvas from '../components/WeldCanvas';
import { ART } from '../lib/gameApi';
import { liveLine, sanitizeMimirIntro, PASS_ORDER, PASS_LABEL } from './weldHelpers';

export { PASS_ORDER, PASS_LABEL };

const TEMP = { A: 38.8, B: 0.5, kv: 0.045 };

function stepTemp(T, dt, speedNorm, arcOn) {
  const d = Math.max(0.008, Math.min(0.12, dt));
  if (!arcOn) return Math.max(0, Math.min(100, T - TEMP.B * T * d * 0.6));
  const vPx = speedNorm * 320;
  return Math.max(0, Math.min(100, T + (TEMP.A - TEMP.B * T - TEMP.kv * Math.max(0, vPx - 60)) * d));
}

export default function WeldJob({ session, feel, onFinished, transitioning }) {
  const params = session.params;
  const zoneRef = useRef(null);
  const canvasApi = useRef(null);
  const [passIdx, setPassIdx] = useState(0);
  const [torch, setTorch] = useState({ x: 0.5, y: 0.82 });
  const [temp, setTemp] = useState(60);
  const [ghost, setGhost] = useState(true);
  const [line, setLine] = useState(null);
  const [mood, setMood] = useState('neutral');
  const [busy, setBusy] = useState(false);
  const [metroFlash, setMetroFlash] = useState(false);

  const visual = useRef({ x: 0.5, y: 0.82 });
  const target = useRef({ x: 0.5, y: 0.82 });
  const samples = useRef([]);
  const tracks = useRef([]);
  const drawing = useRef(false);
  const tempRef = useRef(60);
  const passStart = useRef(0);
  const lastPointer = useRef(0);
  const burnHold = useRef(0);
  const silentUntil = useRef(0);
  const lastBeatTap = useRef(0);
  const metroAcc = useRef(0);
  const rafRef = useRef(0);

  const passKey = PASS_ORDER[passIdx];
  const passDef = params.passes?.[passIdx] || {};
  const greenLo = params.greenLo ?? 55;
  const greenHi = params.greenHi ?? 75;
  const inertia = ((passDef.inertiaMs || params.inertiaMs || 90)) / 1000;
  const metroMs = passDef.metronomeMs || 70;

  useEffect(() => {
    const t = setTimeout(() => setGhost(false), 2200);
    return () => clearTimeout(t);
  }, [passIdx]);

  // Мимир молчит во время ведения и 2 с после провала
  const speak = useCallback((nextMood, text) => {
    if (performance.now() < silentUntil.current) return;
    if (drawing.current) return;
    setMood(nextMood);
    setLine(text);
  }, []);

  useEffect(() => {
    if (session.mimir_intro) {
      setLine(sanitizeMimirIntro(session.mimir_intro));
      setMood('neutral');
    }
  }, [session.mimir_intro]);

  useEffect(() => {
    let last = performance.now();
    const tick = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const cam = feel?.cameraSample?.(now);
      if (cam?.frozen) {
        rafRef.current = requestAnimationFrame(tick);
        return;
      }

      const k = 1 - Math.exp(-dt / Math.max(0.04, inertia));
      visual.current.x += (target.current.x - visual.current.x) * k;
      visual.current.y += (target.current.y - visual.current.y) * k;
      setTorch({ ...visual.current });

      const speed = Math.hypot(
        target.current.x - visual.current.x,
        target.current.y - visual.current.y
      ) / Math.max(0.001, dt);

      // отрыв: боковое к оси стыка (x→0.5), по высоте не тащим
      if (!drawing.current) {
        visual.current.x += (0.5 - visual.current.x) * Math.min(1, (120 / 320) * dt);
        const cool = stepTemp(tempRef.current, dt, 0, false);
        tempRef.current = cool;
        setTemp(cool);
        // длинный отрыв ≥900 мс после старта прохода
        if (passStart.current && lastPointer.current && now - lastPointer.current >= 900 && samples.current.length) {
          tempRef.current = Math.max(0, tempRef.current - 4);
        }
      } else {
        let tval = stepTemp(tempRef.current, dt, speed, true);
        tempRef.current = tval;
        setTemp(tval);

        if (!passStart.current) passStart.current = now;
        const tMs = now - passStart.current;
        const sample = {
          t: tMs,
          x: visual.current.x,
          y: visual.current.y,
          temp: tval,
          beat: 0,
        };

        // метроном облицовки — игрок тапает в ритм (второй палец / double-tap zone)
        if (passKey === 'cap') {
          metroAcc.current += dt * 1000;
          if (metroAcc.current >= metroMs) {
            metroAcc.current = 0;
            setMetroFlash(true);
            setTimeout(() => setMetroFlash(false), 40);
          }
        }

        samples.current.push(sample);
        canvasApi.current?.addSample(sample);
        canvasApi.current?.setTorch(visual.current.x, visual.current.y, tval, true);

        if (samples.current.length % 3 === 0) {
          feel?.emit('spark', { temp: tval });
          canvasApi.current?.sparkBurst();
        }

        if (tval > 88) {
          burnHold.current += dt * 1000;
          if (burnHold.current >= 350 || tval > 96) {
            feel?.emit('burn');
            canvasApi.current?.addHole(visual.current.x, visual.current.y);
            silentUntil.current = now + 2000;
            setMood('worried');
            setLine(liveLine('hot'));
            burnHold.current = 0;
            tempRef.current = Math.max(20, tval - 25);
          }
        } else {
          burnHold.current = 0;
          if (tval >= greenLo && tval <= greenHi && speed < 0.35) {
            feel?.emit('arc', { temp: tval, perfect: true });
          }
        }
      }

      canvasApi.current?.setTorch(
        visual.current.x,
        visual.current.y,
        tempRef.current,
        drawing.current
      );

      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [feel, inertia, passKey, greenLo, greenHi, metroMs, speak]);

  const pointerToNorm = useCallback((e) => {
    const el = zoneRef.current;
    if (!el) return { x: 0.5, y: 0.5 };
    const r = el.getBoundingClientRect();
    const t = e.touches?.[0] || e;
    return {
      x: Math.max(0, Math.min(1, (t.clientX - r.left) / r.width)),
      y: Math.max(0, Math.min(1, (t.clientY - r.top) / r.height)),
    };
  }, []);

  const onDown = (e) => {
    e.preventDefault();
    feel?.emit('unlock');
    drawing.current = true;
    lastPointer.current = performance.now();
    if (!passStart.current) passStart.current = performance.now();
    target.current = pointerToNorm(e);
    // НЕ обнуляем samples — прогресс копится за весь проход
  };

  const onMove = (e) => {
    if (!drawing.current) return;
    e.preventDefault();
    lastPointer.current = performance.now();
    target.current = pointerToNorm(e);
  };

  const onUp = () => {
    if (!drawing.current) return;
    drawing.current = false;
    lastPointer.current = performance.now();
  };

  /** Тап метронома на облицовке — отдельная кнопка / double-tap */
  const onBeat = () => {
    if (passKey !== 'cap' || !drawing.current) return;
    const now = performance.now();
    if (now - lastBeatTap.current < 25) return;
    lastBeatTap.current = now;
    if (samples.current.length) {
      samples.current[samples.current.length - 1].beat = 1;
    }
    feel?.emit('arc', { temp: tempRef.current, perfect: true });
  };

  // хук для галереи/сентинела — не для продакшен-UX
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    window.__VAHTA_WELD__ = {
      sampleCount: () => samples.current.length,
      trackCount: () => tracks.current.length,
      passIdx: () => passIdx,
      injectPass(pass, n = 40) {
        const arr = [];
        const amp = session?.params?.passes?.[PASS_ORDER.indexOf(pass)]?.amp || 0.04;
        const freq = session?.params?.passes?.[PASS_ORDER.indexOf(pass)]?.freq || 1.4;
        const phase = session?.params?.passes?.[PASS_ORDER.indexOf(pass)]?.phase || 0;
        for (let i = 0; i < n; i++) {
          const progress = i / Math.max(1, n - 1);
          const idealX = 0.5 + amp * Math.sin(progress * Math.PI * 2 * freq + phase);
          arr.push({
            t: i * 50,
            x: idealX,
            y: 0.88 - progress * 0.72,
            temp: 65,
            beat: pass === 'cap' && i % 4 === 0 ? 1 : 0,
          });
        }
        samples.current = arr;
        tracks.current = tracks.current.filter((t) => t.pass !== pass);
        return arr.length;
      },
      async forceFinish() {
        // всегда валидные треки (≥1.2с, ySpan≥0.35) — заменяем сырые из галереи
        tracks.current = [];
        for (const p of PASS_ORDER) {
          this.injectPass(p, 48);
          // растянуть время: шаг 50 мс → ~2.4 с
          samples.current = samples.current.map((s, i) => ({ ...s, t: i * 50 }));
          tracks.current.push({ pass: p, samples: samples.current.slice() });
        }
        setPassIdx(2);
        setBusy(false);
        await onFinished({
          session_id: session.session_id,
          token: session.token,
          tracks: tracks.current,
        });
      },
    };
    return () => { delete window.__VAHTA_WELD__; };
  }, [passIdx, session.session_id, session.token, onFinished]);

  const finishPass = async () => {
    if (busy || transitioning) return;
    if (samples.current.length < 8) {
      speak('stern', 'Веди стык снизу вверх — по кромке.');
      return;
    }
    setBusy(true);
    tracks.current.push({ pass: passKey, samples: samples.current.slice() });
    samples.current = [];
    passStart.current = 0;
    lastPointer.current = 0;
    burnHold.current = 0;
    tempRef.current = 60;
    setTemp(60);
    visual.current = { x: 0.5, y: 0.82 };
    target.current = { x: 0.5, y: 0.82 };
    canvasApi.current?.resetPass();

    if (passIdx < 2) {
      setPassIdx((i) => i + 1);
      speak('neutral', passIdx === 0 ? 'Заполнение. Держи дугу.' : 'Облицовка — жми «Чешуйка» в такт.');
      setGhost(true);
      setBusy(false);
      return;
    }

    try {
      await onFinished({
        session_id: session.session_id,
        token: session.token,
        tracks: tracks.current,
      });
    } catch (e) {
      speak('worried', e.message || 'Сеть сбойнула. Ещё раз сдай шов.');
      // вернуть последний проход в буфер, чтобы можно было пересдать
      const last = tracks.current.pop();
      if (last) samples.current = last.samples;
      setPassIdx(2);
    } finally {
      setBusy(false);
    }
  };

  const gaugeFill = `${temp}%`;
  const greenBottom = `${greenLo}%`;
  const greenHeight = `${Math.max(2, greenHi - greenLo)}%`;

  const weldLayers = [
    { src: ART('jobs/weld-bg.webp'), depth: 0.06 },
  ];

  return (
    <div style={{ position: 'absolute', inset: 0 }} className="vahta-fade-mask">
      <ParallaxStage layers={weldLayers} camera={{ x: 0, y: 0, zoom: 1 }} />
      <img
        src={ART('characters/mimir-neutral.webp')}
        onError={(e) => { e.currentTarget.style.display = 'none'; }}
        alt=""
        className="vahta-volund"
        draggable={false}
      />

      <div className="vahta-hud">
        <span className="vahta-pill">{PASS_LABEL[passKey]} · {passIdx + 1}/3</span>
        <span className={`vahta-pill ${temp > 88 ? 'danger' : ''}`}>{Math.round(temp)}°</span>
      </div>

      <div className={`vahta-temp-bar ${temp > 88 ? 'shake' : ''}`} aria-hidden>
        <img className="vahta-temp-art" src={ART('jobs/temp-gauge.webp')} onError={(e) => { e.currentTarget.style.display = 'none'; }} alt="" />
        <div className="vahta-temp-green" style={{ bottom: greenBottom, height: greenHeight }} />
        <div
          className="vahta-temp-fill"
          style={{
            height: gaugeFill,
            background: temp > 88 ? 'var(--vg-flame, #C0392B)' : 'var(--vg-hazard)',
          }}
        />
      </div>

      <div
        className="vahta-weld-zone"
        ref={zoneRef}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      >
        <WeldCanvas
          ref={canvasApi}
          passParams={passDef}
          windDrift={params.windDrift || 0}
          greenLo={greenLo}
          greenHi={greenHi}
          tier={feel?.getTier?.() || 'B'}
        />
        {ghost && (
          <img
            className="vahta-ghost-hand"
            src={ART('ui/ghost-hand.webp')}
            onError={(e) => { e.currentTarget.style.display = 'none'; }}
            alt=""
            style={{
              left: '50%',
              marginLeft: -28,
              width: 56,
              height: 56,
              border: 'none',
              animation: 'vahta-ghost-move 2s linear infinite',
            }}
          />
        )}
        <img
          className="vahta-electrode"
          src={ART('jobs/electrode.webp')}
          onError={(e) => { e.currentTarget.style.display = 'none'; }}
          alt=""
          draggable={false}
          style={{
            left: `${torch.x * 100}%`,
            top: `${torch.y * 100}%`,
            // у верхнего края переворачиваем: кончик у дуги, тело в кадре
            ...(torch.y < 0.34
              ? { marginTop: '-12px', transform: 'rotate(180deg)' }
              : null),
          }}
        />
      </div>

      <MimirPortrait mood={mood} line={line} />

      <div className="vahta-cta">
        {passKey === 'cap' && (
          <button
            type="button"
            className={`vahta-btn ghost block ${metroFlash ? 'metro' : ''}`}
            onPointerDown={(e) => { e.preventDefault(); onBeat(); }}
          >
            Чешуйка
          </button>
        )}
        <button type="button" className="vahta-btn block" disabled={busy} onClick={finishPass}>
          {passIdx < 2 ? 'Следующий проход' : busy ? 'Считаем…' : 'Сдать шов'}
        </button>
      </div>
    </div>
  );
}
