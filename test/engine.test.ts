import assert from 'node:assert/strict';
import { test } from 'node:test';
import { random } from '../simulation/system.ts';
import { Database, local } from '../src/engine/database.ts';
import { parse, print, printQuery, QueryError, traceParts, type Expr, type Query } from '../src/engine/language.ts';
import { matches, possible, rowOf, HEAT_ROWS } from '../src/engine/run.ts';
import { encodeSegment, openSegment, readHeader, type Segment, type Span, type Value } from '../src/engine/segment.ts';
import { cardinality, insert, mergeSketch, probe, quantile, registers, sketch } from '../src/engine/sketch.ts';

const ALL = { from: 0, to: 1e15 };
/** Data acak yang sengaja jelek: atribut hilang, tipe campuran, teks aneh, induk di jejak yang terpisah segmen. */
function data(r: () => number, n: number): Span[] {
  const id = (k: number, len: number) => (k + 1).toString(16).padStart(len, '0'), traces = Math.ceil(n / 6), out: Span[] = [];
  for (let i = 0; i < n; i++) {
    const attrs: Record<string, Value> = { layanan: ['a', 'b', 'c d', 'é"\\'][Math.floor(r() * 4)], status: r() < .2 ? 'galat' : 'ok' };
    if (r() < .7) attrs.kode = [200, 404, 500][Math.floor(r() * 3)]; if (r() < .5) attrs.x = r() < .5 ? Math.floor(r() * 5) : (r() - .5) * 1e4; if (r() < .4) attrs.campur = r() < .5 ? 7 : ['7', 'tujuh', ''][Math.floor(r() * 3)] || 'kosong'; if (r() < .3) attrs['a.b`c'] = `n${Math.floor(r() * 90)}`;
    const t = Math.floor(r() * traces); out.push({ trace: id(t, 32), id: id(i, 16), parent: r() < .3 ? '' : id(Math.floor(r() * n), 16), start: 1.7e15 % 1e14 + Math.floor(r() * 1e9), duration: r() < .1 ? 0 : Math.round(10 ** (r() * 7) * 1000) / 1000, attrs });
  }
  return out;
}
async function build(spans: Span[], parts: number) {
  const segs: Segment[] = []; for (let i = 0; i < parts; i++) { const p = spans.filter((_, k) => k % parts === i); if (p.length) segs.push(openSegment(String(i), (await encodeSegment(p)).bytes)); }
  return { segs, db: new Database(segs.map((s) => s.header), local(segs)) };
}
const get = (s: Span, f: string): Value | undefined => (f === 'waktu' ? s.start : f === 'durasi' ? s.duration : f === 'akar' ? String(!s.parent) : s.attrs[f]);
/** Penilai paling lugas, tanpa segmen dan tanpa jalan pintas. Mesin harus selalu sependapat dengannya. */
function naive(s: Span, e: Expr, all: Span[]): boolean {
  switch (e.k) {
    case 'and': return naive(s, e.a, all) && naive(s, e.b, all); case 'or': return naive(s, e.a, all) || naive(s, e.b, all); case 'not': return !naive(s, e.a, all);
    case 'trace': return all.some((x) => x.trace === s.trace && naive(x, e.a, all));
    default: { const v = get(s, e.field); if (v === undefined) return false; return e.k === 'has' || (e.k === 'cmp' ? matches(v, e.op, e.value) : e.k === 'in' ? e.values.some((x) => matches(v, '=', x)) : String(v).toLowerCase().includes(e.text.toLowerCase())); }
  }
}
function expr(r: () => number, depth = 3): Expr {
  const p = <T,>(x: T[]) => x[Math.floor(r() * x.length)];
  if (depth && r() < .55) { const k = p(['and', 'or', 'not', 'trace'] as const); return k === 'not' || k === 'trace' ? { k, a: expr(r, depth - 1) } : { k, a: expr(r, depth - 1), b: expr(r, depth - 1) }; }
  const field = p(['layanan', 'status', 'kode', 'x', 'campur', 'a.b`c', 'durasi', 'akar', 'tidakAda']), value = p<Value>(['a', 'c d', 'é"\\', 'galat', 200, 500, '7', 7, 0, -3.5, 1500, 'true', 'n4']);
  const k = r(); if (k < .15) return { k: 'has', field }; if (k < .3) return { k: 'contains', field, text: p(['a', '0', 'N1', '"', '7']) }; if (k < .45) return { k: 'in', field, values: [value, p<Value>(['b', 404, 1])] };
  return { k: 'cmp', field, op: typeof value === 'number' ? p(['=', '!=', '<', '<=', '>', '>='] as const) : p(['=', '!='] as const), value };
}

test('segmen mengembalikan rentang persis seperti semula', async () => {
  for (let seed = 0; seed < 25; seed++) {
    const spans = data(random(seed), 1 + seed * 13), { segs } = await build(spans, 1), back = await segs[0].all(), key = (s: Span) => s.trace + s.id;
    // Atribut bertipe campuran disimpan sebagai teks; sisanya harus sama termasuk tipenya.
    const mixed = new Set(spans.filter((s) => typeof s.attrs.campur === 'string').length ? ['campur'] : []), norm = (s: Span) => ({ ...s, attrs: Object.fromEntries(Object.entries(s.attrs).map(([k, v]) => [k, mixed.has(k) ? String(v) : v]).sort()) });
    assert.deepEqual(back.map(norm).sort((a, b) => (key(a) < key(b) ? -1 : 1)), spans.map(norm).sort((a, b) => (key(a) < key(b) ? -1 : 1)));
  }
});
test('segmen rusak atau terpotong selalu ditolak', async () => {
  const { bytes, header } = await encodeSegment(data(random(5), 300)), base = readHeader(bytes).base, r = random(1);
  await assert.rejects(encodeSegment([])); assert.throws(() => readHeader(bytes.subarray(0, 50))); assert.throws(() => readHeader(new Uint8Array(20)));
  for (let i = 0; i < 60; i++) { const b = bytes.slice(); b[base + Math.floor(r() * (b.length - base))] ^= 1 << Math.floor(r() * 8); await assert.rejects(openSegment('x', b).all(), /rusak/); }
  assert.equal(header.n, 300);
});
test('kueri acak sependapat dengan penilai lugas, berapa pun segmennya', async () => {
  for (let seed = 0; seed < 260; seed++) {
    const r = random(seed + 900), spans = data(r, 40 + Math.floor(r() * 160)), { segs, db } = await build(spans, 1 + (seed % 5)), where = expr(r), range = r() < .5 ? ALL : { from: 0, to: spans[0].start }, note = `benih ${seed}: ${print(where)}`;
    const hit = spans.filter((s) => s.start < range.to && naive(s, where, spans)), q: Query = { ...parse('* | hitung(), hitung(status = galat), jumlah(x), min(durasi), maks(durasi), rasio(status = galat) oleh layanan, kode | batas 1000'), where }, t = await db.table(q, range);
    assert.equal(t.matched, hit.length, note);
    const groups = Map.groupBy(hit, (s) => `${s.attrs.layanan}|${s.attrs.kode ?? null}`); assert.equal(t.rows.length, groups.size, note);
    for (const row of t.rows) {
      const g = groups.get(row.key.map(String).join('|')) ?? assert.fail(note), bad = g.filter((s) => s.attrs.status === 'galat').length, xs = g.flatMap((s) => (s.attrs.x === undefined ? [] : [Number(s.attrs.x)]));
      assert.equal(row.values[0], g.length); assert.equal(row.values[1], bad); if (xs.length) assert.ok(Math.abs(row.values[2]! - xs.reduce((a, b) => a + b, 0)) < 1e-6); else assert.equal(row.values[2], null);
      assert.equal(row.values[3], Math.min(...g.map((s) => s.duration))); assert.equal(row.values[4], Math.max(...g.map((s) => s.duration))); assert.equal(row.values[5], bad / g.length);
    }
    const h = await db.heat(where, range, 20); assert.equal(h.all.reduce((a, b) => a + b, 0), hit.length); assert.equal(h.bad.reduce((a, b) => a + b, 0), hit.filter((s) => s.attrs.status === 'galat').length);
    const list = await db.hits(where, range, 15); assert.deepEqual(list.map((x) => x.duration), hit.map((s) => s.duration).sort((a, b) => b - a).slice(0, 15), note);
    const series = await db.series(q, 1, t.rows.map((x) => x.id), range, 7); series.forEach((v, i) => assert.equal(v.reduce<number>((a, b) => a + (b ?? 0), 0), t.rows[i].values[1], note));
    // Segmen hanya boleh dilewati bila memang tidak ada satu pun barisnya yang cocok.
    if (!traceParts({ where }).length) for (const s of segs) { const rows = await s.all(), p = possible(s.header, where); if (!p.yes) assert.ok(!rows.some((x) => naive(x, where, spans)), note); if (!p.no) assert.ok(rows.every((x) => naive(x, where, spans)), note); }
  }
});
test('kueri kosong tetap menjawab nol', async () => { const { db } = await build(data(random(3), 20), 2), t = await db.table(parse('layanan = tidakada | hitung(), p95(durasi), unik(layanan)'), ALL); assert.deepEqual(t.rows[0].values, [0, null, 0]); });
test('jejak yang terpisah di beberapa segmen terkumpul lagi', async () => {
  const spans = data(random(8), 200), { db } = await build(spans, 4); for (const id of new Set(spans.map((s) => s.trace))) assert.equal((await db.trace(id)).length, spans.filter((s) => s.trace === id).length); assert.deepEqual(await db.trace('f'.repeat(32)), []);
});

test('bahasa kueri: cetak lalu baca lagi memberi arti yang sama', () => {
  for (let seed = 0; seed < 3000; seed++) { const e = expr(random(seed), 5), q: Query = { ...parse('* | p99.9(durasi), unik(`a b`) oleh layanan | urut 2 naik | batas 7'), where: e }, back = parse(printQuery(q)); assert.deepEqual(back.where, e, print(e)); assert.deepEqual(back.by, q.by); assert.deepEqual(back.order, q.order); assert.equal(back.limit, 7); assert.equal(back.aggs[0].q, q.aggs[0].q); }
  assert.equal(print(parse('durasi>=1.5s dan (a=1 atau b=2)').where!), 'durasi >= 1.5s dan (a = 1 atau b = 2)');
});
test('kesalahan kueri menunjuk letaknya', () => {
  for (const [src, from, re] of [['layanan = ', 10, /belum ditulis/], ['layanan "x"', 8, /pembanding/], ['durasi > 5jam', 9, /Satuan/], ['a = 1 b = 2', 6, /tidak terduga/], ['a > teks', 4, /hanya untuk angka/], ['* | hitng()', 4, /tidak dikenal/], ['a = "x', 4, /belum ditutup/], ['* | rasio()', 10, /perlu syarat/], ['* | hitung() | urut 3', 20, /nomor/], ['a = 1; drop', 5, /tidak dipakai/], ['* | constructor()', 4, /tidak dikenal/]] as const)
    assert.throws(() => parse(src), (e) => e instanceof QueryError && re.test(e.message) && e.from === from || assert.fail(`${src}: ${(e as Error).message} @${(e as QueryError).from}`));
  assert.throws(() => parse('('.repeat(5000)), QueryError); assert.equal(parse('').aggs[0].fn, 'count');
});

test('persentil meleset paling banyak 1% dan tidak berubah oleh penggabungan', () => {
  for (let seed = 0; seed < 40; seed++) {
    const r = random(seed), xs = Array.from({ length: 1 + Math.floor(r() * 3000) }, () => (r() < .05 ? 0 : (r() < .2 ? -1 : 1) * 10 ** (r() * 9 - 2))), one = sketch(), parts = [sketch(), sketch(), sketch()]; xs.forEach((x, i) => { insert(one, x); insert(parts[i % 3], x); }); const all = sketch(); for (const i of [2, 0, 1]) mergeSketch(all, parts[i]);
    xs.sort((a, b) => a - b); for (const q of [0, .01, .5, .95, .99, 1]) { const real = xs[Math.floor(q * (xs.length - 1))], got = quantile(one, q); assert.ok(Math.abs(got - real) <= Math.abs(real) * .0101 + 1e-12, `${got} ${real}`); assert.equal(quantile(all, q), got); }
  }
});
test('hitungan unik meleset di bawah 6%', () => { for (const n of [0, 1, 50, 900, 9000, 120_000]) { const h = registers(); for (let i = 0; i < n; i++) { const [r, z] = probe(`pengguna-${i}`); if (z > h[r]) h[r] = z; } assert.ok(Math.abs(cardinality(h) - n) <= n * .06, `${n}: ${cardinality(h)}`); } });
test('baris peta panas selalu di dalam batas', () => { for (const d of [0, 1, 10, 99.999, 100, 1e8, 1e12]) { const r = rowOf(d); assert.ok(r >= 0 && r < HEAT_ROWS); } assert.equal(rowOf(100), 12); assert.equal(rowOf(1000), 24); });
