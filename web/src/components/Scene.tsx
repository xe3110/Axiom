import { useEffect, useMemo } from 'react';

const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Drives the parallax and 3D effects with CSS custom properties, so React never re-renders on movement:
 * - `--mx` / `--my` on <html>: pointer position, -1…1 from the centre of the viewport (eased).
 * - `--sy` on <html>: scroll offset of the main scroller, in px.
 * - `--rx` / `--ry` / `--px` / `--py` on the hovered `.tilt` element: its tilt angles and highlight position.
 */
export function useSceneMotion() {
  useEffect(() => {
    if (reduced()) return;
    const root = document.documentElement;
    let tx = 0, ty = 0, x = 0, y = 0, raf = 0;
    let tiltEl: HTMLElement | null = null;

    const loop = () => {
      x += (tx - x) * 0.07; y += (ty - y) * 0.07;
      root.style.setProperty('--mx', x.toFixed(4));
      root.style.setProperty('--my', y.toFixed(4));
      raf = Math.abs(tx - x) + Math.abs(ty - y) > 0.0005 ? requestAnimationFrame(loop) : 0;
    };
    const kick = () => { if (!raf) raf = requestAnimationFrame(loop); };

    const onMove = (e: PointerEvent) => {
      tx = (e.clientX / innerWidth) * 2 - 1; ty = (e.clientY / innerHeight) * 2 - 1; kick();
      const t = (e.target as HTMLElement | null)?.closest?.('.tilt') as HTMLElement | null;
      if (tiltEl && tiltEl !== t) resetTilt(tiltEl);
      tiltEl = t;
      if (!t) return;
      const r = t.getBoundingClientRect();
      const px = (e.clientX - r.left) / r.width, py = (e.clientY - r.top) / r.height;
      const k = Number(t.dataset.tilt ?? 6);
      t.style.setProperty('--ry', `${((px - 0.5) * k).toFixed(2)}deg`);
      t.style.setProperty('--rx', `${((0.5 - py) * k).toFixed(2)}deg`);
      t.style.setProperty('--px', `${(px * 100).toFixed(1)}%`);
      t.style.setProperty('--py', `${(py * 100).toFixed(1)}%`);
      t.classList.add('tilting');
    };
    const onLeave = () => { tx = 0; ty = 0; kick(); if (tiltEl) resetTilt(tiltEl); tiltEl = null; };

    const main = document.querySelector('.main');
    const onScroll = () => root.style.setProperty('--sy', String(main?.scrollTop ?? 0));

    addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('pointerleave', onLeave);
    main?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerleave', onLeave);
      main?.removeEventListener('scroll', onScroll);
    };
  }, []);
}

function resetTilt(el: HTMLElement) {
  el.style.setProperty('--rx', '0deg'); el.style.setProperty('--ry', '0deg'); el.classList.remove('tilting');
}

/** Deterministic pseudo-random so the starfield is stable between renders. */
function rng(seed: number) { return () => ((seed = (seed * 16807) % 2147483647) / 2147483647); }

function stars(n: number, seed: number, spread = 2600) {
  const r = rng(seed);
  return Array.from({ length: n }, () => `${Math.round(r() * spread)}px ${Math.round(r() * spread)}px 0 ${r() > 0.85 ? 1 : 0}px var(--star)`).join(',');
}

/** Fixed, multi-depth backdrop. Each layer moves by a different amount: that difference is the parallax. */
export function Backdrop() {
  const layers = useMemo(() => [stars(140, 7), stars(70, 42), stars(30, 1999)], []);
  return (
    <div className="scene" aria-hidden>
      <div className="scene-layer nebula" style={{ ['--d' as any]: 6 }}><i className="blob b1" /><i className="blob b2" /><i className="blob b3" /></div>
      {layers.map((s, i) => <div key={i} className={`scene-layer stars s${i}`} style={{ ['--d' as any]: 10 + i * 14 }}><i style={{ boxShadow: s }} /></div>)}
      <div className="scene-layer rings" style={{ ['--d' as any]: 34 }}><i className="ring r1" /><i className="ring r2" /><i className="ring r3" /></div>
      <div className="floor"><div className="floor-grid" /></div>
      <div className="scene-vignette" />
    </div>
  );
}
