import { useEffect, useState } from 'react';
import { ART } from '../lib/gameApi';

const MOOD = {
  neutral: 'characters/mimir-neutral',
  proud: 'characters/mimir-proud',
  stern: 'characters/mimir-stern',
  worried: 'characters/mimir-worried',
};

export default function MimirPortrait({ mood = 'neutral', line, autoCloseMs }) {
  const [visible, setVisible] = useState(!!line);
  const [show, setShow] = useState(false);

  useEffect(() => {
    if (!line) {
      setVisible(false);
      setShow(false);
      return undefined;
    }
    setVisible(true);
    const inT = requestAnimationFrame(() => setShow(true));
    const ms = autoCloseMs ?? (String(line).length > 60 ? 7000 : 4500);
    const out = setTimeout(() => setShow(false), ms);
    const hide = setTimeout(() => setVisible(false), ms + 160);
    return () => {
      cancelAnimationFrame(inT);
      clearTimeout(out);
      clearTimeout(hide);
    };
  }, [line, autoCloseMs]);

  if (!visible || !line) return null;
  const base = MOOD[mood] || MOOD.neutral;

  return (
    <div
      className={`vahta-mimir ${show ? 'in' : ''}`}
      aria-live="polite"
      onClick={() => { setShow(false); setTimeout(() => setVisible(false), 120); }}
    >
      <img
        src={ART(`${base}.webp`)}
        onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }}
        alt=""
      />
      <div className="vahta-bubble">{line}</div>
    </div>
  );
}
