import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { HEAT_ROWS, PER_DECADE, rowStart, type Heat, type Range } from '../engine/run.ts';
import type { Case } from './data.ts';
import { clock, count, day, duration, ticks } from './format.ts';
import type { Box } from './state.ts';

export const LEFT = 58, CELL = 5, HEIGHT = 300;
/** Satu rona dari kertas ke tinta. Permintaan gagal menggeser warna ke merah menurut porsinya. */
const INK = [[205, 226, 217], [132, 187, 174], [54, 133, 125], [17, 78, 78], [8, 34, 37]], RED = [[244, 201, 186], [236, 146, 118], [214, 82, 52], [165, 39, 22], [92, 16, 12]];
const ramp = (r: number[][], v: number) => { const x = Math.min(.9999, Math.max(0, v)) * (r.length - 1), i = Math.floor(x), f = x - i; return r[i].map((c, k) => c + (r[i + 1][k] - c) * f); };

interface Props { heat: Heat | null; range: Range; width: number; box: Box | null; zone?: string; cases: Case[]; busy: boolean; onBox: (b: Box | null) => void; onZoom: (r: Range) => void }
export function Heatmap({ heat, range, width, box, zone, cases, busy, onBox, onZoom }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null), [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null), [over, setOver] = useState<{ x: number; y: number } | null>(null), w = Math.max(1, width - LEFT);
  /** Hanya rentang durasi yang berisi data yang digambar, dibulatkan ke kelipatan sepuluh. */
  const [lo, hi] = useMemo(() => { let a = HEAT_ROWS, b = 0; heat?.all.forEach((n, i) => { if (n) { const r = i % HEAT_ROWS; if (r < a) a = r; if (r > b) b = r; } }); if (box) { a = Math.min(a, Math.log10(box.d0 / 10) * PER_DECADE); } if (a > b) return [12, 60]; const l = Math.max(0, Math.floor(a / 6) * 6), h = Math.min(HEAT_ROWS, Math.ceil((b + 1) / 6) * 6); return h - l < 24 ? [Math.max(0, h - 24), Math.max(24, h)] : [l, h]; }, [heat, box]);
  const rows = hi - lo, X = (t: number) => ((t - range.from) / (range.to - range.from)) * w, Y = (d: number) => HEIGHT - ((Math.log10(Math.max(d, 10) / 10) * PER_DECADE - lo) / rows) * HEIGHT, T = (x: number) => range.from + (x / w) * (range.to - range.from), D = (y: number) => rowStart(lo + ((HEIGHT - y) / HEIGHT) * rows);
  useEffect(() => {
    const c = canvas.current, g = c?.getContext('2d'); if (!c || !g || !heat) return; c.width = heat.cols; c.height = rows; const img = g.createImageData(heat.cols, rows); let max = 1; for (const n of heat.all) if (n > max) max = n; const top = Math.log1p(max);
    for (let x = 0; x < heat.cols; x++) for (let r = lo; r < hi; r++) { const i = x * HEAT_ROWS + r, n = heat.all[i]; if (!n) continue; const v = Math.log1p(n) / top, a = ramp(INK, v), b = ramp(RED, v), f = Math.min(1, (heat.bad[i] / n) * 1.6), o = ((hi - 1 - r) * heat.cols + x) * 4; for (let k = 0; k < 3; k++) img.data[o + k] = a[k] + (b[k] - a[k]) * f; img.data[o + 3] = 255; }
    g.putImageData(img, 0, 0);
  }, [heat, lo, hi, rows]);
  const point = (e: PointerEvent) => { const r = e.currentTarget.getBoundingClientRect(); return { x: Math.min(w, Math.max(0, e.clientX - r.left)), y: Math.min(HEIGHT, Math.max(0, e.clientY - r.top)) }; };
  const finish = () => { if (!drag) return; const x0 = Math.min(drag.x0, drag.x1), x1 = Math.max(drag.x0, drag.x1), y0 = Math.min(drag.y0, drag.y1), y1 = Math.max(drag.y0, drag.y1); setDrag(null); if (x1 - x0 < 5 || y1 - y0 < 5) { if (box) onBox(null); return; } onBox({ t0: T(x0), t1: T(x1), d0: D(y1), d1: D(y0) }); };
  const shape = drag ? { left: Math.min(drag.x0, drag.x1), top: Math.min(drag.y0, drag.y1), width: Math.abs(drag.x1 - drag.x0), height: Math.abs(drag.y1 - drag.y0) } : box ? (() => { const l = Math.max(0, X(box.t0)), r = Math.min(w, X(box.t1)), t = Math.max(0, Y(box.d1)), b = Math.min(HEIGHT, Y(box.d0)); return r > l && b > t ? { left: l, top: t, width: r - l, height: b - t } : null; })() : null;
  const cell = over && heat && !drag ? (() => { const x = Math.min(heat.cols - 1, Math.floor((over.x / w) * heat.cols)), r = Math.min(hi - 1, lo + Math.floor(((HEIGHT - over.y) / HEIGHT) * rows)), i = x * HEAT_ROWS + r; return { n: heat.all[i], bad: heat.bad[i], t: T((x / heat.cols) * w), a: rowStart(r), b: rowStart(r + 1) }; })() : null;
  const decades = Array.from({ length: 8 }, (_, i) => i).filter((i) => i * PER_DECADE >= lo && i * PER_DECADE <= hi), marks = ticks(range.from, range.to, Math.max(3, Math.floor(w / 90)), zone), long = range.to - range.from > 86400e6 * 1.01;
  return <figure className={`heat${busy ? ' busy' : ''}`}>
    <div className="scale" style={{ height: HEIGHT }} aria-hidden="true">{decades.map((i) => <span key={i} style={{ top: Y(10 ** (i + 1)) }}>{duration(10 ** (i + 1))}</span>)}</div>
    <div className="plot" style={{ height: HEIGHT }} onPointerDown={(e) => { if (e.button) return; e.currentTarget.setPointerCapture(e.pointerId); const p = point(e); setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y }); }} onPointerMove={(e) => { const p = point(e); setOver(e.pointerType === 'mouse' ? p : null); if (drag) setDrag({ ...drag, x1: p.x, y1: p.y }); }} onPointerUp={finish} onPointerCancel={() => setDrag(null)} onPointerLeave={() => setOver(null)}>
      {decades.map((i) => <i key={i} className="h" style={{ top: Y(10 ** (i + 1)) }} />)}{marks.map((t) => <i key={t} className="v" style={{ left: X(t) }} />)}
      <canvas ref={canvas} role="img" aria-label="Peta panas lama permintaan menurut waktu. Isi yang sama tersedia di tabel hasil." />
      {shape && <div className={`pick${drag ? ' live' : ''}`} style={shape} />}
      {cell && cell.n > 0 && over && <div className="tip" style={{ left: Math.min(over.x + 14, w - 190), top: over.y > HEIGHT - 90 ? over.y - 84 : over.y + 14 }}><b>{count(cell.n)} rentang</b><span>{clock(cell.t, zone, true)}</span><span>{duration(cell.a)} – {duration(cell.b)}</span>{cell.bad > 0 && <span className="err">{count(cell.bad)} galat</span>}</div>}
    </div>
    <div className="axis" aria-hidden="true">{marks.map((t) => <span key={t} style={{ left: X(t) }}>{long ? `${day(t, zone)} ${clock(t, zone)}` : clock(t, zone, range.to - range.from < 300e6)}</span>)}</div>
    {cases.length > 0 && <div className="cases">{cases.map((c) => { const l = Math.max(0, X(c.from)), r = Math.min(w, X(c.to)); return r > l ? <button key={c.id} style={{ left: l, width: Math.max(8, r - l) }} title={c.title} aria-label={`Perbesar gangguan: ${c.title}`} onClick={() => onZoom({ from: c.from - 30 * 60e6, to: c.to + 30 * 60e6 })} /> : null; })}</div>}
  </figure>;
}
