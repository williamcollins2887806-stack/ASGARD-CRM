import { useEffect, useState } from 'react';
import { ART, gameApi } from './lib/gameApi';

export default function CallsignSetup({ feel, onDone }) {
  const [value, setValue] = useState('');
  const [suggestions, setSuggestions] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    gameApi.suggestCallsigns()
      .then((r) => setSuggestions(r.suggestions || []))
      .catch(() => setSuggestions(['Северный', 'Искра', 'Драккар', 'Шторм', 'Факел']));
  }, []);

  const submit = async () => {
    setBusy(true);
    setError('');
    feel?.emit('ui');
    try {
      const r = await gameApi.setCallsign(value.trim());
      onDone(r.callsign);
    } catch (e) {
      setError(e.message || 'Не вышло');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="vahta-result vahta-fade-mask vahta-callsign">
      <img className="vahta-cele-bg" src={ART('entry/hero.webp')} alt="" aria-hidden />
      <div className="vahta-cele-scrim" aria-hidden />
      <img
        className="vahta-cele-mimir"
        src={ART('characters/mimir-proud.webp')}
        onError={(e) => { e.currentTarget.src = ART('characters/mimir-neutral.webp'); }}
        alt=""
      />
      <h2 className="vahta-title" style={{ fontSize: 26 }}>Позывной</h2>
      <p className="vahta-sub">Как тебя звать в дружине?</p>
      <input
        className="vahta-input"
        maxLength={12}
        value={value}
        placeholder="3–12 символов"
        onChange={(e) => setValue(e.target.value)}
      />
      <div className="vahta-chips">
        {suggestions.map((s) => (
          <button
            key={s}
            type="button"
            className="vahta-chip"
            onClick={() => { setValue(s); feel?.emit('ui'); }}
          >
            {s}
          </button>
        ))}
      </div>
      {error && <p className="vahta-sub" style={{ color: 'var(--vg-hazard)' }}>{error}</p>}
      <button
        type="button"
        className="vahta-btn block"
        disabled={busy || value.trim().length < 3}
        onClick={submit}
      >
        {busy ? '…' : 'В дружину'}
      </button>
    </div>
  );
}
