/** Mengukur mesin di satu inti, tanpa jaringan: semua segmen sudah ada di memori. */
import { Database, local } from '../src/engine/database.ts';
import { parse } from '../src/engine/language.ts';
import { encodeSegment, openSegment, type Span } from '../src/engine/segment.ts';
import { END, simulate, START } from './fixture.ts';
const files: Uint8Array[] = [], range = { from: START, to: END }; let batch: Span[] = [];
const flush = async () => { if (batch.length) files.push((await encodeSegment(batch)).bytes); batch = []; };
for (const t of simulate()) { batch.push(...t); if (batch.length >= 24_000) await flush(); } await flush();
const open = () => { const s = files.map((b, i) => openSegment(String(i), b)); return { db: new Database(s.map((x) => x.header), local(s)), n: s.reduce((a, x) => a + x.n, 0) }; };
for (const q of ['* | hitung()', 'akar = true | hitung(), p95(durasi), rasio(status = galat) oleh nama', '* | p50(durasi), p99(durasi) oleh layanan, nama', '* | unik(pengguna) oleh kota', 'punya(layanan = kursi dan durasi > 1s) dan akar = true | hitung() oleh acara']) {
  const p = parse(q), cold = open(), a = performance.now(), t = await cold.db.table(p, range), first = performance.now() - a, runs: number[] = []; for (let i = 0; i < 9; i++) { const b = performance.now(); await cold.db.table(p, range); runs.push(performance.now() - b); }
  runs.sort((x, y) => x - y); console.log(`${q}\n  pertama ${first.toFixed(0)} ms (termasuk membuka kolom), berikutnya ${runs[4].toFixed(1)} ms, ${(cold.n / runs[4] / 1000).toFixed(0)} juta rentang/dtk, ${t.matched} cocok`);
}
