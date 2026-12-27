import { useCallback, useEffect, useRef, useState } from 'react';
import type { Range } from '../engine/run.ts';

export type View = 'telusuri' | 'layanan' | 'janji' | 'sambungkan';
export interface Box { t0: number; t1: number; d0: number; d1: number }
/** Seluruh keadaan layar tersimpan di alamat, jadi tautan yang dibagikan membuka hal yang sama. */
export interface Screen { view: View; q: string; range: Range | null; last: number | null; box: Box | null; trace: string }
export const DEFAULT_QUERY = 'akar = true | hitung(), p95(durasi), rasio(status = galat) oleh nama';
const VIEWS: View[] = ['telusuri', 'layanan', 'janji', 'sambungkan'], nums = (s: string | null, n: number) => { const v = (s ?? '').split('_').map(Number); return v.length === n && v.every((x) => Number.isFinite(x) && x >= 0) ? v : null; };
export function readUrl(): Screen { const p = new URLSearchParams(location.search), r = nums(p.get('waktu'), 2), b = nums(p.get('pilih'), 4), v = p.get('lihat') as View, l = Number(p.get('terakhir')); return { view: VIEWS.includes(v) ? v : 'telusuri', q: p.get('q') ?? DEFAULT_QUERY, range: r && r[1] > r[0] ? { from: r[0], to: r[1] } : null, last: l > 0 && l <= 20160 ? l : null, box: b && b[1] > b[0] && b[3] > b[2] ? { t0: b[0], t1: b[1], d0: b[2], d1: b[3] } : null, trace: /^[0-9a-f]{32}$/.test(p.get('jejak') ?? '') ? p.get('jejak')! : '' }; }
function writeUrl(s: Screen) { const p = new URLSearchParams(), r = Math.round; if (s.view !== 'telusuri') p.set('lihat', s.view); if (s.q !== DEFAULT_QUERY) p.set('q', s.q); if (s.range) p.set('waktu', `${r(s.range.from)}_${r(s.range.to)}`); else if (s.last) p.set('terakhir', String(s.last)); if (s.box) p.set('pilih', [s.box.t0, s.box.t1].map(r).concat([s.box.d0, s.box.d1].map((x) => +x.toPrecision(6))).join('_')); if (s.trace) p.set('jejak', s.trace); const q = p.toString(); return location.pathname + (q ? `?${q}` : '') + location.hash; }
export function useScreen() {
  const [s, set] = useState(readUrl), now = useRef(s); now.current = s;
  useEffect(() => { const back = () => set(readUrl()); addEventListener('popstate', back); return () => removeEventListener('popstate', back); }, []);
  const go = useCallback((p: Partial<Screen>) => { const n = { ...now.current, ...p }; now.current = n; const u = writeUrl(n); if (u !== location.pathname + location.search + location.hash) history.pushState(null, '', u); set(n); }, []);
  return [s, go] as const;
}
export interface Loaded<T> { value: T | null; busy: boolean; error: string }
/** Hasil lama tetap tampil selama yang baru dihitung. Permintaan yang sudah tidak relevan dibatalkan. */
export function useWork<T>(run: ((signal: AbortSignal, progress: (v: T) => void) => Promise<T>) | null, deps: unknown[]): Loaded<T> {
  const [s, set] = useState<Loaded<T>>({ value: null, busy: !!run, error: '' });
  useEffect(() => { if (!run) { set({ value: null, busy: false, error: '' }); return; } const c = new AbortController(); set((o) => ({ ...o, busy: true, error: '' })); run(c.signal, (v) => { if (!c.signal.aborted) set({ value: v, busy: true, error: '' }); }).then((value) => { if (!c.signal.aborted) set({ value, busy: false, error: '' }); }, (e: Error) => { if (!c.signal.aborted) set((o) => ({ ...o, busy: false, error: e.message })); }); return () => c.abort(); }, deps);
  return s;
}
export function useWidth<T extends HTMLElement>() { const ref = useRef<T>(null), [w, set] = useState(0); useEffect(() => { const o = new ResizeObserver(([e]) => set(Math.floor(e.contentRect.width))); if (ref.current) o.observe(ref.current); return () => o.disconnect(); }, []); return [ref, w] as const; }
