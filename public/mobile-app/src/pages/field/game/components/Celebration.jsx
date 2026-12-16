import { useEffect, useRef, useState } from 'react';
import { ART } from '../lib/gameApi';
import { createWeldParticles } from '../lib/weldParticles';

/**
 * Celebration ≤ 2.6 с по 07-feel §8.
 */
export default function Celebration({ stars = 0, silver = 0, score = 0, mimir, onContinue, onShare, reducedMotion }) {
  const [shown, setShown] = useState(0);
  const [silverShown, setSilverShown] = useState(0);
  const [lidOpen, setLidOpen] = useState(false);
  const [rows, setRows] = useState(false);
  const [btnIn, setBtnIn] = useState(false);
  const canvasRef = useRef(null);
  const parts = useRef(null);

  useEffect(() => {
    if (reducedMotion) {
      setShown(stars);
      setSilverShown(silver);
      setLidOpen(stars >= 3);
      setRows(true);
      setBtnIn(true);
      return undefined;
    }
    let i = 0;
    const starT = setInterval(() => {
      i += 1;
      setShown(Math.min(stars, i));
      if (i >= stars) clearInterval(starT);
    }, 90);

    const t120 = setTimeout(() => setLidOpen(true), 120);
    const t200 = setTimeout(() => {
      let n = 0;
      const step = Math.max(1, Math.ceil(silver / 24));
      const tick = setInterval(() => {
        n = Math.min(silver, n + step);
        setSilverShown(n);
        if (n >= silver) clearInterval(tick);
      }, 36);
    }, 200);
    const t1100 = setTimeout(() => setRows(true), 1100);
    const t1400 = setTimeout(() => setBtnIn(true), 1400);

    return () => {
      clearInterval(starT);
      clearTimeout(t120);
      clearTimeout(t200);
      clearTimeout(t1100);
      clearTimeout(t1400);
    };
  }, [stars, silver, reducedMotion]);

  useEffect(() => {
    if (reducedMotion || stars < 2) return undefined;
    const c = canvasRef.current;
    if (!c) return undefined;
    const ctx = c.getContext('2d');
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    c.width = c.clientWidth * dpr;
    c.height = c.clientHeight * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    parts.current = createWeldParticles('A');
    const t = setTimeout(() => {
      parts.current.spawnConfetti(c.clientWidth / 2, c.clientHeight * 0.4, stars >= 3 ? 36 : 18);
    }, 140);
    let raf = 0;
    let last = performance.now();
    const loop = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      ctx.clearRect(0, 0, c.clientWidth, c.clientHeight);
      parts.current.update(dt, now - last + dt * 1000);
      parts.current.draw(ctx);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => { clearTimeout(t); cancelAnimationFrame(raf); };
  }, [stars, reducedMotion]);

  const mood = stars >= 3 ? 'proud' : stars >= 2 ? 'neutral' : stars >= 1 ? 'stern' : 'worried';

  return (
    <div className="vahta-result vahta-celebration">
      <img
        className="vahta-cele-bg"
        src={ART('jobs/weld-bg.webp')}
        onError={(e) => { e.currentTarget.src = ART('entry/hero.webp'); }}
        alt=""
        aria-hidden
      />
      <div className="vahta-cele-scrim" aria-hidden />
      <div className="vahta-cele-glow" aria-hidden />
      <canvas ref={canvasRef} className="vahta-cele-fx" aria-hidden />
      <div className="vahta-stars">
        {[1, 2, 3].map((i) => (
          <img
            key={i}
            className={i <= shown ? 'on' : ''}
            src={ART('ui/star.webp')}
            onError={(e) => { e.currentTarget.src = ART('ui/star.svg'); }}
            alt=""
          />
        ))}
      </div>
      {rows && (
        <div className="vahta-cele-rows">
          <h2 className="vahta-title" style={{ fontSize: 34 }}>{Math.round(score)}</h2>
          <p className="vahta-sub">+{silverShown} серебра</p>
        </div>
      )}
      <div className={`vahta-chest ${lidOpen || stars >= 1 ? 'open' : ''}`}>
        <img
          src={ART(stars >= 3 && lidOpen ? 'ui/chest-open.webp' : 'ui/chest.webp')}
          onError={(e) => {
            e.currentTarget.src = ART('ui/chest.webp');
            if (e.currentTarget.src.endsWith('chest.webp')) e.currentTarget.src = ART('ui/chest.svg');
          }}
          alt=""
          width={128}
          height={110}
        />
      </div>
      <img
        className="vahta-cele-mimir"
        src={ART(`characters/mimir-${mood}.webp`)}
        onError={(e) => { e.currentTarget.src = ART('characters/mimir-neutral.webp'); }}
        alt=""
      />
      {rows && mimir?.text && (
        <div className="vahta-bubble" style={{ maxWidth: 300 }}>{mimir.text}</div>
      )}
      {btnIn && (
        <>
          <button type="button" className="vahta-btn block pop-in" onClick={onContinue}>Дальше</button>
          {onShare && (
            <button type="button" className="vahta-btn ghost block pop-in" onClick={onShare}>Показать дружине</button>
          )}
        </>
      )}
    </div>
  );
}
