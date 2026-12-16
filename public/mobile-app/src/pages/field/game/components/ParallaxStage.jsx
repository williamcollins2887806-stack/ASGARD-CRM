import { useEffect, useRef } from 'react';

/**
 * Многослойный параллакс. Слои scale(1.08), смещение клампится — края не оголяются.
 */
export default function ParallaxStage({ layers = [], camera = { x: 0, y: 0, zoom: 1 }, className = '' }) {
  const ref = useRef(null);
  const pointer = useRef({ x: 0, y: 0 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const onMove = (e) => {
      const t = e.touches?.[0] || e;
      const r = el.getBoundingClientRect();
      pointer.current = {
        x: ((t.clientX - r.left) / r.width - 0.5) * 2,
        y: ((t.clientY - r.top) / r.height - 0.5) * 2,
      };
    };
    el.addEventListener('pointermove', onMove, { passive: true });
    return () => el.removeEventListener('pointermove', onMove);
  }, []);

  useEffect(() => {
    let raf = 0;
    let alive = true;
    const tick = () => {
      if (!alive) return;
      const el = ref.current;
      if (el) {
        const kids = el.querySelectorAll('[data-depth]');
        kids.forEach((node) => {
          const depth = Number(node.getAttribute('data-depth') || 0);
          const max = 12 * depth; // при scale 1.08 запас ~4%
          let px = (-pointer.current.x * 10 - (camera.x || 0)) * depth;
          let py = (-pointer.current.y * 8 - (camera.y || 0)) * depth;
          px = Math.max(-max, Math.min(max, px));
          py = Math.max(-max, Math.min(max, py));
          node.style.transform = `translate3d(${px}px, ${py}px, 0) scale(1.08)`;
        });
        el.style.transform = `scale(${camera.zoom || 1}) translate3d(${camera.x || 0}px, ${camera.y || 0}px, 0)`;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => { alive = false; cancelAnimationFrame(raf); };
  }, [camera.x, camera.y, camera.zoom]);

  return (
    <div className={`vahta-stage ${className}`} ref={ref}>
      {layers.map((L) => (
        <div
          key={L.src}
          className="vahta-layer"
          data-depth={L.depth ?? 0.2}
          style={{
            backgroundImage: L.fallback
              ? `url(${L.src}), url(${L.fallback})`
              : `url(${L.src})`,
            zIndex: Math.round((L.depth || 0) * 10),
            ...L.style,
          }}
        />
      ))}
    </div>
  );
}
