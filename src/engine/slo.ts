/**
 * Janji layanan dan alarm laju bakar.
 *
 * Target 99,5% berarti 0,5% permintaan boleh gagal. Laju bakar 1 menghabiskan jatah itu tepat di akhir periode.
 * Alarm berbunyi bila jendela panjang DAN pendek melewati batas: yang panjang menyaring lonjakan sesaat,
 * yang pendek membuat alarm cepat reda setelah masalah selesai (Google SRE Workbook, bab 5).
 */
const MIN = 60e6;
export const RULES = [{ name: 'segera', burn: 14.4, long: 60, short: 5 }, { name: 'periksa', burn: 6, long: 360, short: 30 }] as const;
export type Level = (typeof RULES)[number]['name'];
export interface Alarm { level: Level; from: number; to: number | null; peak: number }
/** Di bawah jumlah ini satu kegagalan saja sudah melompati batas, jadi belum dinilai. */
export const MIN_EVENTS = 50;

/** total dan bad: jumlah permintaan per menit, dimulai dari `start`. */
export function alarms(start: number, total: ArrayLike<number>, bad: ArrayLike<number>, target: number): { alarms: Alarm[]; burn: Float64Array; budget: Float64Array } {
  const n = total.length, T = new Float64Array(n + 1), B = new Float64Array(n + 1), allowed = 1 - target, out: Alarm[] = [];
  for (let i = 0; i < n; i++) { T[i + 1] = T[i] + (total[i] ?? 0); B[i + 1] = B[i] + (bad[i] ?? 0); }
  const rate = (i: number, w: number) => { const a = Math.max(0, i + 1 - w), t = T[i + 1] - T[a]; return t < MIN_EVENTS ? 0 : (B[i + 1] - B[a]) / t / allowed; };
  for (const r of RULES) {
    let open: Alarm | null = null;
    for (let i = 0; i < n; i++) { const l = rate(i, r.long), on = l > r.burn && rate(i, r.short) > r.burn; if (on) { if (!open) out.push(open = { level: r.name, from: start + (i + 1) * MIN, to: null, peak: l }); open.peak = Math.max(open.peak, l); } else if (open) { open.to = start + (i + 1) * MIN; open = null; } }
  }
  const all = T[n] * allowed;
  return { alarms: out.sort((a, b) => a.from - b.from), burn: Float64Array.from({ length: n }, (_, i) => rate(i, 60)), budget: Float64Array.from({ length: n }, (_, i) => (all ? 1 - B[i + 1] / all : 1)) };
}
