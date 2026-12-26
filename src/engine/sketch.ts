/** Ringkasan yang bisa digabung: tiap segmen dihitung sendiri-sendiri, lalu hasilnya dijumlahkan tanpa kehilangan ketelitian. */
import { hash53 } from './bits.ts';

/** Galat relatif 1%: jawaban 100 ms berarti nilai sebenarnya 99 sampai 101 ms (DDSketch, Masson dkk. 2019). */
export const ALPHA = 0.01;
const GAMMA = (1 + ALPHA) / (1 - ALPHA), LOG = Math.log(GAMMA);
export interface Store { lo: number; bins: Float64Array }
export interface Sketch { n: number; zero: number; min: number; max: number; pos: Store; neg: Store }
export const sketch = (): Sketch => ({ n: 0, zero: 0, min: Infinity, max: -Infinity, pos: { lo: 0, bins: new Float64Array(0) }, neg: { lo: 0, bins: new Float64Array(0) } });

function room(s: Store, lo: number, hi: number) {
  if (!s.bins.length) { s.lo = lo - 8; s.bins = new Float64Array(hi - lo + 17); return; }
  if (lo >= s.lo && hi < s.lo + s.bins.length) return;
  const a = Math.min(lo, s.lo), b = Math.max(hi + 1, s.lo + s.bins.length), pad = Math.ceil((b - a) / 4), start = lo < s.lo ? a - pad : s.lo, bins = new Float64Array((hi >= s.lo + s.bins.length ? b + pad : b) - start);
  bins.set(s.bins, s.lo - start); s.lo = start; s.bins = bins;
}
export function insert(s: Sketch, v: number) {
  s.n++; if (v < s.min) s.min = v; if (v > s.max) s.max = v;
  if (Math.abs(v) < 1e-9) { s.zero++; return; }
  const store = v > 0 ? s.pos : s.neg, i = Math.ceil(Math.log(Math.abs(v)) / LOG); room(store, i, i); store.bins[i - store.lo]++;
}
export function mergeSketch(a: Sketch, b: Sketch) {
  a.n += b.n; a.zero += b.zero; a.min = Math.min(a.min, b.min); a.max = Math.max(a.max, b.max);
  for (const [x, y] of [[a.pos, b.pos], [a.neg, b.neg]]) { if (!y.bins.length) continue; room(x, y.lo, y.lo + y.bins.length - 1); const d = y.lo - x.lo; for (let i = 0; i < y.bins.length; i++) x.bins[i + d] += y.bins[i]; }
}
export function quantile(s: Sketch, q: number) {
  if (!s.n) return NaN;
  let rank = Math.floor(q * (s.n - 1)); const mid = (i: number) => (2 * GAMMA ** i) / (GAMMA + 1), clamp = (v: number) => Math.min(s.max, Math.max(s.min, v));
  for (let i = s.neg.bins.length - 1; i >= 0; i--) { rank -= s.neg.bins[i]; if (rank < 0) return clamp(-mid(i + s.neg.lo)); }
  rank -= s.zero; if (rank < 0) return 0;
  for (let i = 0; i < s.pos.bins.length; i++) { rank -= s.pos.bins[i]; if (rank < 0) return clamp(mid(i + s.pos.lo)); }
  return s.max;
}

/** HyperLogLog 4.096 register: menghitung nilai unik dengan galat baku sekitar 1,6% dalam 4 kB. */
const P = 12, M = 1 << P;
export type Registers = Uint8Array;
export const registers = (): Registers => new Uint8Array(M);
/** Letak register dan panjang deret nolnya, dihitung sekali per nilai kamus. */
export function probe(v: string) { const [a, b] = hash53(v); return [a >>> (32 - P), Math.clz32(b) + 1] as const; }
export function mergeRegisters(a: Registers, b: Registers) { for (let i = 0; i < M; i++) if (b[i] > a[i]) a[i] = b[i]; }
export function cardinality(r: Registers) {
  let sum = 0, empty = 0; for (let i = 0; i < M; i++) { sum += 2 ** -r[i]; if (!r[i]) empty++; }
  const e = ((0.7213 / (1 + 1.079 / M)) * M * M) / sum;
  return Math.round(e <= 2.5 * M && empty ? M * Math.log(M / empty) : e);
}
