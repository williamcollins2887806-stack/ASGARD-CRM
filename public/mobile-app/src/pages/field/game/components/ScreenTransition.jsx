import { useEffect, useState } from 'react';

/**
 * Переходы по 07-feel §7. Только transform / clip-path / opacity.
 * kind: entryMap | mapJob | jobResult | resultMap
 */
const SPECS = {
  entryMap: { ms: 320, className: 'vahta-tr-entry-map' },
  mapJob: { ms: 380, className: 'vahta-tr-map-job' },
  jobResult: { ms: 460, className: 'vahta-tr-job-result' },
  resultMap: { ms: 240, className: 'vahta-tr-result-map' },
};

export default function ScreenTransition({ kind, origin = { x: 0.5, y: 0.5 }, onDone, children }) {
  const [phase, setPhase] = useState('in');
  const spec = SPECS[kind] || SPECS.entryMap;

  useEffect(() => {
    setPhase('in');
    const t = setTimeout(() => {
      setPhase('out');
      onDone?.();
    }, spec.ms);
    return () => clearTimeout(t);
  }, [kind, spec.ms, onDone]);

  const ox = `${(origin.x || 0.5) * 100}%`;
  const oy = `${(origin.y || 0.5) * 100}%`;

  return (
    <div
      className={`vahta-transition ${spec.className} ${phase}`}
      style={{ '--tr-ox': ox, '--tr-oy': oy }}
    >
      {children}
    </div>
  );
}

/** Хелпер: какой kind для пары фаз */
export function transitionKind(from, to) {
  if (from === 'entry' && (to === 'weld' || to === 'map')) return to === 'map' ? 'entryMap' : 'mapJob';
  if (from === 'map' && to === 'weld') return 'mapJob';
  if (from === 'weld' && to === 'result') return 'jobResult';
  if ((from === 'result' || from === 'callsign') && to === 'map') return 'resultMap';
  return 'entryMap';
}
