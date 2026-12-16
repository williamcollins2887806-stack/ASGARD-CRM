import { useEffect, useMemo, useState } from 'react';
import ParallaxStage from './components/ParallaxStage';
import { ART } from './lib/gameApi';

export default function VikingGameEntry({ feel, camera, onPlay, weather }) {
  const [ready, setReady] = useState(false);
  const [muted, setMuted] = useState(() => !!feel?.sfx?.isMuted?.());
  // Один цельный герой-кадр — без склейки шести чужих слоёв (швы/шахматка)
  const layers = useMemo(() => [
    { src: ART('entry/hero.webp'), depth: 0.08 },
  ], []);

  useEffect(() => {
    const t = setTimeout(() => setReady(true), 350);
    return () => clearTimeout(t);
  }, []);

  const weatherLabel = {
    clear: 'Ясно',
    wind: 'Ветер',
    frost: 'Мороз',
    storm: 'Шторм',
  }[weather] || 'Смена';

  return (
    <div className="vahta-fade-mask" style={{ position: 'absolute', inset: 0 }}>
      <ParallaxStage layers={layers} camera={camera} />
      <div className="vahta-hud">
        <span className="vahta-pill">{weatherLabel}</span>
        <button
          type="button"
          className="vahta-pill"
          onClick={() => {
            const next = !muted;
            setMuted(next);
            feel?.emit('mute', { value: next });
          }}
        >
          {muted ? 'Звук выкл' : 'Звук'}
        </button>
      </div>
      <div className="vahta-cta">
        <h1 className="vahta-title">Вахта</h1>
        <p className="vahta-sub">ASGARD SERVICE · одна кнопка — в шов</p>
        <button
          type="button"
          className="vahta-btn block"
          disabled={!ready}
          onClick={() => {
            feel?.emit('unlock');
            feel?.emit('ui');
            feel?.emit('whoosh');
            onPlay();
          }}
        >
          Войти в смену
        </button>
      </div>
    </div>
  );
}
