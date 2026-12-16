import { useEffect, useRef, useImperativeHandle, forwardRef } from 'react';
import { createWeldParticles } from '../lib/weldParticles';
import { ART } from '../lib/gameApi';

/**
 * Canvas стыкового шва: вертикальный валик по стыку трубы (снизу вверх).
 * samples: x = боковое, y = прогресс по стыку (1 низ → 0 верх).
 * Труба — painterly спрайт; валик рисуется поверх.
 */
const WeldCanvas = forwardRef(function WeldCanvas({
  passParams,
  windDrift = 0,
  tier = 'B',
  greenLo = 55,
  greenHi = 75,
}, ref) {
  const canvasRef = useRef(null);
  const state = useRef({
    samples: [],
    holes: [],
    torch: { x: 0.5, y: 0.82 },
    temp: 60,
    arcOn: false,
    progress: 0,
    pipeImg: null,
    particles: createWeldParticles(tier),
  });

  useImperativeHandle(ref, () => ({
    setTorch(x, y, temp, arcOn) {
      state.current.torch = { x, y };
      state.current.temp = temp;
      state.current.arcOn = !!arcOn;
    },
    addSample(s) {
      state.current.samples.push(s);
      state.current.progress = Math.max(state.current.progress, 1 - s.y);
    },
    addHole(x, y) {
      state.current.holes.push({ x, y, r: 0.028 });
      state.current.particles.spawnSmoke(x * (canvasRef.current?.width || 1), y * (canvasRef.current?.height || 1));
    },
    sparkBurst() {
      const c = canvasRef.current;
      if (!c) return;
      const { x, y } = state.current.torch;
      state.current.particles.spawnSpark(x * c.width, y * c.height, 7);
    },
    resetPass() {
      state.current.samples = [];
      state.current.holes = [];
      state.current.progress = 0;
      state.current.particles.clear();
    },
    confetti() {
      const c = canvasRef.current;
      if (!c) return;
      state.current.particles.spawnConfetti(c.width / 2, c.height * 0.35, 32);
    },
  }));

  useEffect(() => {
    const pipe = new Image();
    pipe.decoding = 'async';
    pipe.src = ART('jobs/weld-pipe.webp');
    pipe.onerror = () => {};
    pipe.onload = () => { state.current.pipeImg = pipe; };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext('2d');
    let raf = 0;
    let last = performance.now();
    let alive = true;

    const resize = () => {
      const parent = canvas.parentElement;
      if (!parent) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = parent.clientWidth;
      const h = parent.clientHeight;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas.parentElement);

    const idealX = (progress) => {
      const p = passParams || { amp: 0.04, freq: 1.4, phase: 0 };
      return 0.5
        + p.amp * Math.sin(progress * Math.PI * 2 * p.freq + p.phase)
        + windDrift * Math.sin(progress * Math.PI * 3);
    };

    /** Круглый цилиндр + V-разделка — procedural AAA (без AI-артефактов) */
    const drawPipePlate = (w, h) => {
      ctx.fillStyle = '#0E1018';
      ctx.fillRect(0, 0, w, h);

      const bodyY = h * 0.16;
      const bodyH = h * 0.68;
      const jx = w * 0.5;
      const gap = Math.max(14, w * 0.045);
      const rx = bodyH * 0.14;

      const metalFill = (x0, x1, endLeft) => {
        const grd = ctx.createLinearGradient(0, bodyY, 0, bodyY + bodyH);
        grd.addColorStop(0, '#B8C2CC');
        grd.addColorStop(0.12, '#F2F6F9');
        grd.addColorStop(0.28, '#C5CED6');
        grd.addColorStop(0.48, '#8A949F');
        grd.addColorStop(0.72, '#5A6572');
        grd.addColorStop(0.9, '#3A4350');
        grd.addColorStop(1, '#1E2430');

        ctx.beginPath();
        if (endLeft) {
          ctx.ellipse(x0, bodyY + bodyH / 2, rx, bodyH / 2, 0, Math.PI / 2, -Math.PI / 2, true);
          ctx.lineTo(x1, bodyY);
          ctx.lineTo(x1, bodyY + bodyH);
          ctx.closePath();
        } else {
          ctx.moveTo(x0, bodyY);
          ctx.lineTo(x1, bodyY);
          ctx.ellipse(x1, bodyY + bodyH / 2, rx, bodyH / 2, 0, -Math.PI / 2, Math.PI / 2, false);
          ctx.lineTo(x0, bodyY + bodyH);
          ctx.closePath();
        }
        ctx.fillStyle = grd;
        ctx.fill();
        ctx.strokeStyle = '#0A0C12';
        ctx.lineWidth = 3.5;
        ctx.stroke();

        // блик по верхней образующей
        ctx.strokeStyle = 'rgba(255,255,255,0.42)';
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.moveTo(x0 + 8, bodyY + bodyH * 0.18);
        ctx.lineTo(x1 - 8, bodyY + bodyH * 0.18);
        ctx.stroke();

        // ржавые кольца
        for (const t of [0.22, 0.55, 0.82]) {
          const bx = x0 + (x1 - x0) * t;
          ctx.strokeStyle = 'rgba(140,72,28,0.35)';
          ctx.lineWidth = 6;
          ctx.beginPath();
          ctx.moveTo(bx, bodyY + 4);
          ctx.lineTo(bx, bodyY + bodyH - 4);
          ctx.stroke();
        }

        // микро-царапины
        ctx.strokeStyle = 'rgba(255,255,255,0.06)';
        ctx.lineWidth = 1;
        for (let i = 0; i < 7; i++) {
          const yy = bodyY + bodyH * (0.3 + i * 0.08);
          ctx.beginPath();
          ctx.moveTo(x0 + 10, yy);
          ctx.lineTo(x1 - 10, yy + (i % 2 ? 2 : -1));
          ctx.stroke();
        }
      };

      metalFill(w * 0.03, jx - gap / 2, true);
      metalFill(jx + gap / 2, w * 0.97, false);

      // фаски у стыка
      const bevel = gap * 0.55;
      ctx.fillStyle = '#2A3140';
      ctx.beginPath();
      ctx.moveTo(jx - gap / 2, bodyY + 2);
      ctx.lineTo(jx - gap / 2 + bevel, bodyY + bodyH * 0.5);
      ctx.lineTo(jx - gap / 2, bodyY + bodyH - 2);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(jx + gap / 2, bodyY + 2);
      ctx.lineTo(jx + gap / 2 - bevel, bodyY + bodyH * 0.5);
      ctx.lineTo(jx + gap / 2, bodyY + bodyH - 2);
      ctx.closePath();
      ctx.fill();

      // V-разделка (тёмная)
      ctx.fillStyle = '#0A0C12';
      ctx.beginPath();
      ctx.moveTo(jx - gap / 2 + 1, bodyY + 6);
      ctx.lineTo(jx + gap / 2 - 1, bodyY + 6);
      ctx.lineTo(jx + 3, bodyY + bodyH * 0.5);
      ctx.lineTo(jx + gap / 2 - 1, bodyY + bodyH - 6);
      ctx.lineTo(jx - gap / 2 + 1, bodyY + bodyH - 6);
      ctx.lineTo(jx - 3, bodyY + bodyH * 0.5);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = '#C8A84B';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 5]);
      ctx.beginPath();
      ctx.moveTo(jx, bodyY + 10);
      ctx.lineTo(jx, bodyY + bodyH - 10);
      ctx.stroke();
      ctx.setLineDash([]);

      // виньетка
      const vig = ctx.createRadialGradient(w * 0.5, h * 0.5, h * 0.2, w * 0.5, h * 0.5, h * 0.7);
      vig.addColorStop(0, 'rgba(0,0,0,0)');
      vig.addColorStop(1, 'rgba(8,10,16,0.5)');
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, w, h);

      // контактная тень под трубой
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.beginPath();
      ctx.ellipse(w * 0.5, bodyY + bodyH + 10, w * 0.38, 8, 0, 0, Math.PI * 2);
      ctx.fill();
    };

    const tick = (now) => {
      if (!alive) return;
      const dt = Math.min(0.05, (now - last) / 1000);
      const frameDt = now - last;
      last = now;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;

      drawPipePlate(w, h);

      // идеальный вертикальный путь (плетение)
      ctx.beginPath();
      for (let i = 0; i <= 60; i++) {
        const p = i / 60;
        const y = h * (0.88 - p * 0.76);
        const x = w * idealX(p);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = 'rgba(200,168,75,0.7)';
      ctx.lineWidth = 2.5;
      ctx.setLineDash([5, 7]);
      ctx.stroke();
      ctx.setLineDash([]);

      if (state.current.arcOn) {
        const hx = state.current.torch.x * w;
        const hy = state.current.torch.y * h;
        const heat = Math.max(0, Math.min(1, (state.current.temp - 40) / 55));
        const grd = ctx.createRadialGradient(hx, hy, 1, hx, hy, 28 + heat * 22);
        grd.addColorStop(0, `rgba(255,240,180,${0.55 + heat * 0.35})`);
        grd.addColorStop(0.25, `rgba(255,180,60,${0.35 + heat * 0.25})`);
        grd.addColorStop(0.55, `rgba(80,140,255,${0.18 + heat * 0.12})`);
        grd.addColorStop(1, 'rgba(40,80,200,0)');
        ctx.fillStyle = grd;
        ctx.beginPath();
        ctx.arc(hx, hy, 56, 0, Math.PI * 2);
        ctx.fill();
      }

      // валик только в полосе трубы (не торчит в небо/пол)
      const beadTop = h * 0.20;
      const beadBot = h * 0.80;
      ctx.save();
      ctx.beginPath();
      ctx.rect(w * 0.42, beadTop, w * 0.16, beadBot - beadTop);
      ctx.clip();

      const samples = state.current.samples;
      if (samples.length > 1) {
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (let i = 1; i < samples.length; i++) {
          const a = samples[i - 1];
          const b = samples[i];
          const t = (a.temp + b.temp) / 2;
          const ax = a.x * w;
          const ay = a.y * h;
          const bx = b.x * w;
          const by = b.y * h;
          const bead = 7 + Math.min(6, (1 - a.y) * 9) + Math.min(3, Math.abs(b.x - a.x) * 20);

          // тело валика — плотный металл, не «кисть»
          let body = '#6B7380';
          let ridge = 'rgba(200,210,220,0.35)';
          if (t >= greenLo && t <= greenHi) {
            body = '#4A5568';
            ridge = 'rgba(235,242,250,0.75)';
          } else if (t > greenHi) {
            body = '#A05A28';
            ridge = 'rgba(255,180,90,0.55)';
          }
          ctx.strokeStyle = 'rgba(12,14,20,0.85)';
          ctx.lineWidth = bead + 3;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.stroke();
          ctx.strokeStyle = body;
          ctx.lineWidth = bead;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.stroke();
          // чешуйки: короткие поперечные блики
          if (i % 3 === 0) {
            const mx = (ax + bx) / 2;
            const my = (ay + by) / 2;
            ctx.strokeStyle = ridge;
            ctx.lineWidth = Math.max(1.2, bead * 0.22);
            ctx.beginPath();
            ctx.moveTo(mx - bead * 0.35, my);
            ctx.lineTo(mx + bead * 0.35, my);
            ctx.stroke();
          }
          ctx.strokeStyle = ridge;
          ctx.lineWidth = Math.max(1.4, bead * 0.16);
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.stroke();
        }
      }
      ctx.restore();

      for (const hole of state.current.holes) {
        ctx.fillStyle = '#0D0D14';
        ctx.beginPath();
        ctx.arc(hole.x * w, hole.y * h, hole.r * w, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#C0392B';
        ctx.lineWidth = 3;
        ctx.stroke();
      }

      const tx = state.current.torch.x * w;
      const ty = state.current.torch.y * h;
      // тонкий стержень у дуги (держак — HTML-спрайт .vahta-electrode)
      {
        const rodLen = Math.min(h * 0.11, 48);
        const rodW = 2.4;
        ctx.save();
        ctx.translate(tx, ty);
        ctx.rotate(-0.08);
        const rod = ctx.createLinearGradient(0, 0, 0, rodLen);
        rod.addColorStop(0, '#F4F7FA');
        rod.addColorStop(0.2, '#A8B2BC');
        rod.addColorStop(1, '#5A6570');
        ctx.fillStyle = rod;
        ctx.fillRect(-rodW / 2, 0, rodW, rodLen);
        ctx.strokeStyle = '#0D0D14';
        ctx.lineWidth = 1;
        ctx.strokeRect(-rodW / 2, 0, rodW, rodLen);
        ctx.restore();
      }
      if (state.current.arcOn) {
        const glow = state.current.temp > 88 ? '#C0392B' : '#FFE08A';
        ctx.fillStyle = glow;
        ctx.globalAlpha = 0.95;
        ctx.beginPath();
        ctx.arc(tx, ty, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
        if (Math.random() < 0.5) {
          state.current.particles.spawnSpark(tx, ty, 5);
        }
      }

      state.current.particles.update(dt, frameDt);
      state.current.particles.draw(ctx);

      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [passParams, windDrift, greenLo, greenHi, tier]);

  return (
    <canvas
      ref={canvasRef}
      className="vahta-weld-canvas"
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', touchAction: 'none' }}
    />
  );
});

export default WeldCanvas;
