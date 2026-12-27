import type { Agg } from '../engine/language.ts';
const nf = (d: number) => new Intl.NumberFormat('id-ID', { maximumFractionDigits: d }); const n0 = nf(0), n1 = nf(1), n2 = nf(2);
export const count = (v: number) => n0.format(v);
const three = (v: number) => (Math.abs(v) >= 100 ? n0 : Math.abs(v) >= 10 ? n1 : n2).format(v);
export const duration = (us: number) => (us < 1000 ? `${three(us)} µs` : us < 999_500 ? `${three(us / 1000)} ms` : us < 120e6 ? `${three(us / 1e6)} dtk` : `${three(us / 60e6)} mnt`);
export const percent = (v: number) => `${v > 0 && v < .001 ? '<0,1' : v < 1 && v > .999 ? '>99,9' : n1.format(v * 100)}%`;
export const bytes = (v: number) => (v < 1e6 ? `${n0.format(v / 1000)} kB` : `${n1.format(v / 1e6)} MB`);
export const value = (a: Agg, v: number | null) => (v === null ? '–' : a.fn === 'ratio' ? percent(v) : a.field === 'durasi' && a.fn !== 'unique' ? duration(v) : Number.isInteger(v) ? n0.format(v) : n2.format(v));
const cache = new Map<string, Intl.DateTimeFormat>();
const fmt = (zone: string | undefined, o: Intl.DateTimeFormatOptions) => { const k = zone + JSON.stringify(o); let f = cache.get(k); if (!f) cache.set(k, f = new Intl.DateTimeFormat('id-ID', { timeZone: zone, hourCycle: 'h23', ...o })); return f; };
export const clock = (us: number, zone?: string, seconds = false) => fmt(zone, { hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) }).format(us / 1000);
export const day = (us: number, zone?: string) => fmt(zone, { day: 'numeric', month: 'short' }).format(us / 1000);
export const span = (us: number) => { const m = Math.round(us / 60e6); return m < 1 ? `${Math.max(1, Math.round(us / 1e6))} detik` : m < 60 ? `${m} menit` : m % 60 && m < 1440 ? `${Math.floor(m / 60)} jam ${m % 60} mnt` : m < 2880 ? `${n1.format(m / 60)} jam` : `${n1.format(m / 1440)} hari`; };
/** Garis waktu bulat, disejajarkan ke zona waktu yang ditampilkan. */
export function ticks(from: number, to: number, max: number, zone?: string) {
  const M = 60e6, step = [1e6, 5e6, 15e6, 30e6, M, 2 * M, 5 * M, 10 * M, 15 * M, 30 * M, 60 * M, 120 * M, 180 * M, 360 * M, 720 * M, 1440 * M].find((s) => (to - from) / s <= max) ?? 2880 * M, [h, m] = clock(from, zone).split(/[.:]/).map(Number), utc = new Date(from / 1000), off = ((h * 60 + m - utc.getUTCHours() * 60 - utc.getUTCMinutes() + 2160) % 1440 - 720) * M, out: number[] = [];
  for (let t = Math.ceil((from + off) / step) * step - off; t < to; t += step) out.push(t); return out;
}
export const SERIES = ['#008a74', '#d2711a', '#5b57c7', '#7f8c1f', '#b8447f', '#2f7fc4', '#a0541a'];
/** Pilihan rentang terpendek, dalam menit, yang memuat jejak tertua. Tanpa ini data yang baru beberapa menit tenggelam di peta tiga hari. */
export function reach(starts: number[], now: number, choices: number[], most: number) { const old = starts.length ? (now - Math.min(...starts)) / 60e6 : Infinity; return choices.find((m) => m >= old && m <= most) ?? most; }
