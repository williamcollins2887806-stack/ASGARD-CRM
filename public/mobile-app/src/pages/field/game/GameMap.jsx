import { useEffect, useRef, useState } from 'react';
import MimirPortrait from './components/MimirPortrait';
import { ART, gameApi } from './lib/gameApi';

export default function GameMap({ feel, player, onPlayWeld, onClose }) {
  const [map, setMap] = useState(null);
  const [err, setErr] = useState('');
  const [selected, setSelected] = useState(null);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const wrapRef = useRef(null);

  useEffect(() => {
    gameApi.map()
      .then((m) => {
        setMap(m);
        const today = (m.sites || []).find((s) => s.is_today);
        if (today) setSelected(today);
      })
      .catch((e) => setErr(e.message || 'Карта недоступна'));
  }, []);

  const weatherLabel = {
    clear: 'Ясно', wind: 'Ветер', frost: 'Мороз', storm: 'Шторм',
  }[map?.weather] || '…';

  const focusSite = (s) => {
    feel?.emit('ui');
    setSelected(s);
    // pan к маркеру (камера слегка едет)
    setPan({
      x: (50 - s.x) * 0.35,
      y: (50 - s.y) * 0.25,
    });
  };

  return (
    <div className="vahta-fade-mask" style={{ position: 'absolute', inset: 0 }}>
      <div
        className="vahta-map-wrap"
        ref={wrapRef}
        style={{ transform: `translate3d(${pan.x}%, ${pan.y}%, 0) scale(1.06)` }}
      >
        <img
          className="base"
          src={ART('map/base.webp')}
          onError={(e) => {
            e.currentTarget.onerror = null;
            e.currentTarget.src = map?.art || ART('map/isometric.svg');
          }}
          alt=""
        />
        <img
          className="pipes"
          src={ART('map/pipes.webp')}
          onError={(e) => { e.currentTarget.style.display = 'none'; }}
          alt=""
        />
        <div className="vahta-map-smoke" aria-hidden />
        <div className="vahta-map-flare" aria-hidden />

        {(map?.sites || []).map((s) => (
          <button
            key={s.site_key}
            type="button"
            className={`vahta-marker ${s.is_today ? 'today' : ''} ${!s.active ? 'soon' : ''} ${selected?.site_key === s.site_key ? 'sel' : ''}`}
            style={{ left: `${s.x}%`, top: `${s.y}%` }}
            title={s.name}
            onClick={() => focusSite(s)}
          >
            {s.active ? '!' : '…'}
            {s.is_today && <span className="vahta-marker-ring" />}
          </button>
        ))}
      </div>

      <div className="vahta-hud">
        <span className="vahta-pill">{player?.callsign || 'Дружинник'} · {player?.silver ?? 0}◯</span>
        <span className="vahta-pill">{weatherLabel}</span>
      </div>

      <MimirPortrait mood="neutral" line={map?.mimir_intro || 'Объект дня пульсирует. Жми.'} />

      <div className="vahta-cta">
        {err && <p className="vahta-sub">{err}</p>}
        {selected && (
          <div className="vahta-job-card">
            <strong>{selected.name}</strong>
            <span>{selected.active ? selected.job_name || 'Работа' : 'Скоро'}</span>
            {!selected.active && selected.teaser_art && (
              <img src={selected.teaser_art} alt="" width={72} height={56} />
            )}
          </div>
        )}
        <button
          type="button"
          className="vahta-btn block"
          onClick={() => { feel?.emit('ui'); feel?.emit('whoosh'); onPlayWeld(); }}
        >
          На сварку
        </button>
        <button type="button" className="vahta-btn ghost block" onClick={onClose}>
          В поле
        </button>
        <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
          <img
            src={ART('teasers/pumpjack.webp')}
            onError={(e) => { e.currentTarget.src = ART('teasers/pumpjack.svg'); }}
            alt=""
            width={72}
            height={60}
            style={{ opacity: 0.85 }}
          />
          <img
            src={ART('teasers/wash-tank.webp')}
            onError={(e) => { e.currentTarget.src = ART('teasers/wash-tank.svg'); }}
            alt=""
            width={72}
            height={60}
            style={{ opacity: 0.85 }}
          />
        </div>
        <p className="vahta-sub" style={{ fontSize: 12 }}>Скоро: качалка и мойка</p>
      </div>
    </div>
  );
}
