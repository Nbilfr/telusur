import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { INCIDENTS, random, simulate, START } from '../simulation/system.ts';
import { Database, local } from '../src/engine/database.ts';
import { parse } from '../src/engine/language.ts';
import { encodeSegment, openSegment, type Segment, type Span } from '../src/engine/segment.ts';
import { alarms } from '../src/engine/slo.ts';
import { assemble } from '../src/engine/trace.ts';

let db: Database; const traces: Span[][] = [];
before(async () => { const segs: Segment[] = []; let b: Span[] = []; const flush = async () => { if (b.length) segs.push(openSegment(String(segs.length), (await encodeSegment(b)).bytes)); b = []; }; for (const t of simulate(1500)) { traces.push(t); b.push(...t); if (b.length > 20_000) await flush(); } await flush(); db = new Database(segs.map((s) => s.header), local(segs)); });

for (const i of INCIDENTS) test(`menemukan sendiri penyebab: ${i.title}`, async () => {
  const where = parse(`akar = true dan nama = "${i.route}"`).where, pick = parse(i.id === 'android' ? 'status = galat' : 'durasi > 1s').where, pad = 20 * 60e6;
  const c = await db.contrast(where, pick, { from: i.from - pad, to: i.to + pad }, i, new Set(['status', 'pesan', 'http.kode']));
  assert.ok(c.inside > 20, `hanya ${c.inside}`); assert.equal(c.found[0]?.field, i.field, JSON.stringify(c.found.slice(0, 3))); assert.equal(c.found[0].value, i.value);
});
test('pilihan acak tidak menghasilkan penyebab palsu', async () => {
  let wrong = 0; for (let k = 0; k < 16; k++) { const c = await db.contrast(parse('akar = true dan nama = "GET /acara"').where, parse(`pengguna memuat "${k.toString(16)}"`).where, { from: START, to: START + 9 * 3600e6 }, { from: START, to: START + 9 * 3600e6 }, new Set(['pengguna'])); wrong += c.found.length; } assert.equal(wrong, 0);
});
test('jalur kritis menutup tepat seluruh permintaan', () => {
  for (const t of traces.slice(0, 4000)) { const a = assemble(t), root = t.find((s) => !s.parent)!; let at = root.start; for (const p of a.path) { assert.equal(p.from, at); at = p.to; } assert.equal(at, root.start + root.duration); assert.equal(a.orphans, 0); assert.equal(a.rows.length, t.length); }
  const pay = traces.find((t) => t.some((s) => s.attrs.layanan === 'notifikasi'))!, a = assemble(pay); assert.equal(a.rows.find((n) => n.span.attrs.layanan === 'notifikasi')!.critical, 0);
});
test('pohon jejak tahan data rusak: lingkaran, yatim, jam meleset', () => {
  for (let seed = 0; seed < 400; seed++) {
    const r = random(seed), n = 1 + Math.floor(r() * 30), id = (k: number) => String(k).padStart(16, '0'), s: Span[] = Array.from({ length: n }, (_, i) => ({ trace: 't', id: id(i), parent: r() < .15 ? '' : id(Math.floor(r() * (n + 3))), start: Math.floor(r() * 1000), duration: Math.floor(r() * 800), attrs: {} })), a = assemble(s);
    assert.equal(new Set(a.rows.map((x) => x.span.id)).size, n); for (const x of a.rows) assert.ok(x.self >= 0 && x.self <= x.span.duration); for (let i = 1; i < a.path.length; i++) assert.equal(a.path[i].from, a.path[i - 1].to);
  }
  const deep = Array.from({ length: 5000 }, (_, i): Span => ({ trace: 't', id: `d${i}`, parent: i ? `d${i - 1}` : '', start: i, duration: 20_000 - 2 * i, attrs: {} })); assert.equal(assemble(deep).rows.length, 5000);
});
test('alarm berbunyi saat gangguan dan reda setelahnya', () => {
  const n = 1440, total = new Float64Array(n).fill(100), bad = new Float64Array(n).fill(.1); bad.fill(40, 600, 640); const a = alarms(0, total, bad, .995).alarms, now = a.find((x) => x.level === 'segera')!;
  assert.equal(a.filter((x) => x.level === 'segera').length, 1); assert.ok(now.from >= 600 * 60e6 && now.from <= 615 * 60e6, String(now.from / 60e6)); assert.ok(now.to! <= 650 * 60e6);
  assert.equal(alarms(0, total, new Float64Array(n).fill(.4), .995).alarms.length, 0); const blip = new Float64Array(n); blip.fill(100, 700, 702); assert.equal(alarms(0, total, blip, .9).alarms.length, 0);
  assert.equal(alarms(0, [3], [3], .99).alarms.length, 0);
});
