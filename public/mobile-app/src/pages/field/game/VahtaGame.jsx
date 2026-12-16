import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useHaptic } from '@/hooks/useHaptic';
import { createFeel } from './feel/createFeel';
import { gameApi } from './lib/gameApi';
import { useGameStore } from './stores/gameStore';
import VikingGameEntry from './VikingGameEntry';
import WeldJob from './jobs/WeldJob';
import CallsignSetup from './CallsignSetup';
import GameMap from './GameMap';
import Celebration from './components/Celebration';
import ScreenTransition, { transitionKind } from './components/ScreenTransition';
import './game.css';

export default function VahtaGame() {
  const nav = useNavigate();
  const haptic = useHaptic();
  const feel = useMemo(() => createFeel({ haptic }), [haptic]);
  const [camera, setCamera] = useState({ x: 0, y: 0, zoom: 1 });
  const [phase, setPhase] = useState('boot');
  const [session, setSession] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [tr, setTr] = useState(null); // { kind, from, to }
  const player = useGameStore((s) => s.player);
  const setPlayer = useGameStore((s) => s.setPlayer);
  const day = useGameStore((s) => s.day);
  const setDay = useGameStore((s) => s.setDay);
  const fpsAcc = useRef({ frames: 0, t0: 0 });
  const phaseRef = useRef('boot');

  const goPhase = useCallback((next, origin) => {
    const from = phaseRef.current;
    const kind = transitionKind(from, next);
    setTr({ kind, from, to: next, origin: origin || { x: 0.5, y: 0.55 } });
    const ms = kind === 'mapJob' ? 380 : kind === 'jobResult' ? 460 : kind === 'resultMap' ? 240 : 320;
    setTimeout(() => {
      phaseRef.current = next;
      setPhase(next);
      setTr(null);
    }, ms);
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [boot, dayBrief] = await Promise.all([gameApi.bootstrap(), gameApi.day()]);
        if (!alive) return;
        setPlayer(boot.player);
        setDay(dayBrief);
        phaseRef.current = 'entry';
        setPhase('entry');
      } catch (e) {
        if (!alive) return;
        setError(e.message || 'Не удалось войти в Вахту');
        phaseRef.current = 'entry';
        setPhase('entry');
      }
    })();
    return () => { alive = false; feel.sfx.stopAmbient(); };
    // feel стабилен по смыслу шины; не кладём в deps — иначе bootstrap-шторм
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setDay, setPlayer]);

  useEffect(() => {
    let raf = 0;
    const loop = (t) => {
      const cam = feel.cameraSample(t);
      setCamera({ x: cam.x, y: cam.y, zoom: cam.zoom });
      const acc = fpsAcc.current;
      if (!acc.t0) acc.t0 = t;
      acc.frames += 1;
      if (t - acc.t0 > 2000) {
        const fps = (acc.frames * 1000) / (t - acc.t0);
        if (fps < 45) feel.emit('downgrade');
        acc.frames = 0;
        acc.t0 = t;
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [feel]);

  const startWeld = useCallback(async () => {
    setError('');
    try {
      const s = await gameApi.startJob('weld');
      setSession(s);
      goPhase('weld');
      feel.emit('ui');
    } catch (e) {
      setError(e.message || 'Смена не стартовала');
    }
  }, [feel, goPhase]);

  const onFinished = useCallback(async (payload) => {
    const r = await gameApi.finishJob(payload);
    setResult(r);
    if (r.player) setPlayer(r.player);
    feel.emit('win');
    goPhase('result');
    return r;
  }, [feel, setPlayer, goPhase]);

  const afterResult = () => {
    feel.resetZoom();
    if (result?.player?.needs_callsign) goPhase('callsign');
    else goPhase('map');
  };

  const share = async () => {
    const data = result?.share;
    if (!data) return;
    try {
      if (navigator.share) await navigator.share(data);
      else await navigator.clipboard?.writeText?.(data.text);
      feel.emit('ui');
    } catch { /* */ }
  };

  return (
    <div className="vahta-root" data-vahta-phase={phase}>
      {phase === 'boot' && (
        <div className="vahta-result"><p className="vahta-sub">Грузим смену…</p></div>
      )}
      {phase === 'entry' && (
        <VikingGameEntry
          feel={feel}
          camera={camera}
          weather={day?.weather}
          onPlay={startWeld}
        />
      )}
      {phase === 'weld' && session && (
        <WeldJob
          session={session}
          feel={feel}
          onFinished={onFinished}
          transitioning={!!tr}
        />
      )}
      {phase === 'result' && result && (
        <Celebration
          stars={result.stars}
          silver={result.reward?.silver || 0}
          score={result.score}
          mimir={result.mimir}
          onContinue={afterResult}
          onShare={share}
          reducedMotion={feel.reducedMotion}
        />
      )}
      {phase === 'callsign' && (
        <CallsignSetup
          feel={feel}
          onDone={(callsign) => {
            setPlayer({ ...(player || {}), callsign, needs_callsign: false });
            goPhase('map');
          }}
        />
      )}
      {phase === 'map' && (
        <GameMap
          feel={feel}
          player={player}
          onPlayWeld={startWeld}
          onClose={() => nav('/field/home')}
        />
      )}

      {tr && (
        <ScreenTransition kind={tr.kind} origin={tr.origin} onDone={() => {}}>
          <span className="sr-only" aria-hidden />
        </ScreenTransition>
      )}

      {error && phase !== 'weld' && (
        <div className="vahta-error-toast">{error}</div>
      )}
    </div>
  );
}
