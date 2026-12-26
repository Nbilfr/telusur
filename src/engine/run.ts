/**
 * Pelaksana kueri. Tiap segmen dipindai sendiri menjadi hasil sebagian, lalu hasil sebagian digabung.
 * Penggabungan bersifat asosiatif, jadi segmen boleh dikerjakan worker mana pun dan selesai dalam urutan apa pun.
 */
import { fieldsOf, type Agg, type Expr, type Op, type Query } from './language.ts';
import { DURATION, ROOT, Segment, TIME, TRACE, type Header, type NumberColumn, type Span, type TextColumn, type Value } from './segment.ts';
import { cardinality, insert, mergeRegisters, mergeSketch, probe, quantile, registers, sketch, type Registers, type Sketch } from './sketch.ts';

/** Rentang waktu [from, to) dalam mikrodetik. */
export interface Range { from: number; to: number }
/** Jejak yang cocok dengan tiap punya(...), berurutan seperti traceParts(). */
export type TraceSets = ReadonlySet<string>[];

/* ---------- arti sebuah perbandingan ---------- */
const compare = (a: number, op: Op, b: number) => (op === '=' ? a === b : op === '!=' ? a !== b : op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b);
const numeric = (v: Value) => (typeof v === 'number' ? v : v.trim() === '' ? NaN : Number(v));
/** Nilai yang tidak ada tidak pernah cocok dengan perbandingan apa pun, termasuk !=. */
export function matches(v: Value, op: Op, lit: Value) {
  if (typeof v === 'number') { const n = numeric(lit); return Number.isNaN(n) ? op === '!=' : compare(v, op, n); }
  if (op === '=') return v === String(lit); if (op === '!=') return v !== String(lit);
  const n = numeric(v); return !Number.isNaN(n) && compare(n, op, numeric(lit));
}
type Test = (v: Value) => boolean;
function testOf(e: Expr): Test | null {
  if (e.k === 'cmp') return (v) => matches(v, e.op, e.value);
  if (e.k === 'in') return (v) => e.values.some((x) => matches(v, '=', x));
  if (e.k === 'contains') { const t = e.text.toLowerCase(); return (v) => String(v).toLowerCase().includes(t); }
  if (e.k === 'has') return () => true;
  return null;
}

/* ---------- melewati segmen dari ringkasannya ---------- */
/** yes: mungkin ada baris yang cocok. no: mungkin ada baris yang tidak cocok. Keduanya boleh meleset ke arah "mungkin". */
export function possible(h: Header, e: Expr): { yes: boolean; no: boolean } {
  if (e.k === 'and' || e.k === 'or') { const a = possible(h, e.a), b = possible(h, e.b); return e.k === 'and' ? { yes: a.yes && b.yes, no: a.no || b.no } : { yes: a.yes || b.yes, no: a.no && b.no }; }
  if (e.k === 'not') { const a = possible(h, e.a); return { yes: a.no, no: a.yes }; }
  if (e.k === 'trace') return { yes: true, no: true };
  const c = h.cols.find((x) => x.name === e.field && x.type !== 'x'); if (!c || c.nulls === h.n) return { yes: false, no: true };
  if (e.k === 'has') return { yes: true, no: c.nulls > 0 };
  if (c.values) { const t = testOf(e)!, hit = c.values.filter(t).length; return { yes: hit > 0, no: c.nulls > 0 || hit < c.values.length }; }
  if (c.type === 'n' && e.k === 'cmp') {
    const n = numeric(e.value), lo = c.min!, hi = c.max!; if (Number.isNaN(n)) return { yes: e.op === '!=', no: true };
    const yes = e.op === '=' ? n >= lo && n <= hi : e.op === '<' ? lo < n : e.op === '<=' ? lo <= n : e.op === '>' ? hi > n : e.op === '>=' ? hi >= n : !(lo === n && hi === n);
    return { yes, no: true };
  }
  return { yes: true, no: true };
}
export const relevant = (h: Header, where: Expr | null, r: Range) => h.t0 < r.to && h.t1 >= r.from && (!where || possible(h, where).yes);

/* ---------- menyaring baris ---------- */
type Mask = Uint8Array;
/** Syarat pada kolom teks cukup diuji sekali per isi kamus, bukan sekali per baris. */
function evaluate(s: Segment, e: Expr, sets: TraceSets, next: { i: number }): Mask {
  const n = s.n;
  if (e.k === 'and' || e.k === 'or') { const a = evaluate(s, e.a, sets, next), b = evaluate(s, e.b, sets, next); if (e.k === 'and') for (let i = 0; i < n; i++) a[i] &= b[i]; else for (let i = 0; i < n; i++) a[i] |= b[i]; return a; }
  if (e.k === 'not') { const a = evaluate(s, e.a, sets, next); for (let i = 0; i < n; i++) a[i] ^= 1; return a; }
  const out = new Uint8Array(n);
  if (e.k === 'trace') {
    skip(e.a, next); const set = sets[next.i++]; if (!set) throw new Error('Daftar jejak belum dihitung');
    const t = s.traces(); t.ids.forEach((id, k) => { if (set.has(id)) out.fill(1, t.first[k], t.first[k + 1]); }); return out;
  }
  const c = s.column(e.field), t = testOf(e)!; if (!c) return out;
  if (c.type === 't') { const lut = Uint8Array.from(c.dict, (v, i) => (i && t(v) ? 1 : 0)); for (let i = 0; i < n; i++) out[i] = lut[c.codes[i]]; }
  else if (e.k === 'cmp' && !Number.isNaN(numeric(e.value))) { const v = c.values, b = numeric(e.value), op = e.op; for (let i = 0; i < n; i++) out[i] = v[i] === v[i] && compare(v[i], op, b) ? 1 : 0; }
  else for (let i = 0; i < n; i++) out[i] = !Number.isNaN(c.values[i]) && t(c.values[i]) ? 1 : 0;
  return out;
}
/** punya(...) di dalam punya(...) sudah diselesaikan lebih dulu, tapi urutannya tetap harus dilewati. */
function skip(e: Expr, next: { i: number }): void { if (e.k === 'trace') { skip(e.a, next); next.i++; } else if (e.k === 'and' || e.k === 'or') { skip(e.a, next); skip(e.b, next); } else if (e.k === 'not') skip(e.a, next); }

function filter(s: Segment, where: Expr | null, r: Range, sets: TraceSets, next = { i: 0 }): Mask {
  const m = where ? evaluate(s, where, sets, next) : new Uint8Array(s.n).fill(1), t = s.numbers(TIME);
  if (s.header.t0 < r.from || s.header.t1 >= r.to) for (let i = 0; i < s.n; i++) if (t[i] < r.from || t[i] >= r.to) m[i] = 0;
  return m;
}

/* ---------- pengelompokan ---------- */
const SEP = '\u0000', NONE = '\u0001';
/** Teks kunci kelompok dipecah lagi menjadi nilai per kolom; null berarti atributnya tidak ada. */
export const splitKey = (k: string, by: string[]) => (by.length ? k.split(SEP).map((v) => (v === NONE ? null : v)) : []);
const labels = (c: TextColumn | NumberColumn | null, n: number): { codes: ArrayLike<number>; dict: string[] } => {
  if (!c) return { codes: new Uint8Array(n), dict: [NONE] };
  if (c.type === 't') return { codes: c.codes, dict: [NONE, ...c.dict.slice(1)] };
  const seen = new Map<number, number>(), dict = [NONE], codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) { const v = c.values[i]; if (Number.isNaN(v)) continue; let k = seen.get(v); if (k === undefined) { seen.set(v, k = dict.length); dict.push(String(v)); } codes[i] = k; }
  return { codes, dict };
};
/** Nomor kelompok tiap baris yang lolos, -1 untuk baris yang tidak lolos. */
function group(s: Segment, by: string[], mask: Mask) {
  const n = s.n, id = new Int32Array(n).fill(-1); let keys: string[] = [''];
  if (!by.length) { for (let i = 0; i < n; i++) if (mask[i]) id[i] = 0; return { id, keys }; }
  by.forEach((name, level) => {
    const { codes, dict } = labels(s.column(name), n), next = new Map<number, number>(), out: string[] = [];
    for (let i = 0; i < n; i++) { if (!mask[i]) continue; const prev = level ? id[i] : 0, k = prev * dict.length + codes[i]; let g = next.get(k); if (g === undefined) { next.set(k, g = out.length); out.push(level ? keys[prev] + SEP + dict[codes[i]] : dict[codes[i]]); } id[i] = g; }
    keys = out;
  });
  return { id, keys };
}

/* ---------- perhitungan ---------- */
export type State = { n: number; sum: number; min: number; max: number; sk?: Sketch; hll?: Registers };
const blank = (a: Agg): State => ({ n: 0, sum: 0, min: Infinity, max: -Infinity, ...(a.fn === 'quantile' ? { sk: sketch() } : a.fn === 'unique' ? { hll: registers() } : {}) });
function join(a: State, b: State) { a.n += b.n; a.sum += b.sum; a.min = Math.min(a.min, b.min); a.max = Math.max(a.max, b.max); if (a.sk && b.sk) mergeSketch(a.sk, b.sk); if (a.hll && b.hll) mergeRegisters(a.hll, b.hll); }
function result(a: Agg, s: State): number | null {
  switch (a.fn) {
    case 'count': return s.n; case 'sum': return s.n ? s.sum : null; case 'avg': return s.n ? s.sum / s.n : null;
    case 'ratio': return s.n ? s.sum / s.n : null; case 'min': return s.n ? s.min : null; case 'max': return s.n ? s.max : null;
    case 'quantile': return s.sk!.n ? quantile(s.sk!, a.q!) : null; case 'unique': return cardinality(s.hll!);
  }
}
/** Mengisi keadaan per slot. slot[i] = -1 berarti baris dilewati. */
function accumulate(s: Segment, a: Agg, slot: Int32Array, states: State[], sets: TraceSets, next: { i: number }) {
  const n = s.n, cond = a.where ? evaluate(s, a.where, sets, next) : null;
  if (a.fn === 'count') { for (let i = 0; i < n; i++) if (slot[i] >= 0 && (!cond || cond[i])) states[slot[i]].n++; return; }
  if (a.fn === 'ratio') { for (let i = 0; i < n; i++) if (slot[i] >= 0) { const x = states[slot[i]]; x.n++; x.sum += cond![i]; } return; }
  const c = s.column(a.field!); if (!c) return;
  if (a.fn === 'unique') {
    if (c.type === 't') { const p = c.dict.map(probe); for (let i = 0; i < n; i++) if (slot[i] >= 0 && c.codes[i]) { const [r, z] = p[c.codes[i]], h = states[slot[i]].hll!; if (z > h[r]) h[r] = z; } }
    else for (let i = 0; i < n; i++) if (slot[i] >= 0 && !Number.isNaN(c.values[i])) { const [r, z] = probe(String(c.values[i])), h = states[slot[i]].hll!; if (z > h[r]) h[r] = z; }
    return;
  }
  const num = c.type === 't' ? Float64Array.from(c.dict, (v, i) => (i ? numeric(v) : NaN)) : null;
  for (let i = 0; i < n; i++) {
    if (slot[i] < 0) continue; const v = num ? num[(c as TextColumn).codes[i]] : (c as NumberColumn).values[i]; if (v !== v) continue;
    const x = states[slot[i]]; x.n++; x.sum += v; if (v < x.min) x.min = v; if (v > x.max) x.max = v; if (x.sk) insert(x.sk, v);
  }
}

/* ---------- tabel ---------- */
export const MAX_GROUPS = 10_000;
export interface TablePart { groups: Map<string, State[]>; scanned: number; matched: number; cut: boolean }
export interface Row { key: (string | null)[]; id: string; values: (number | null)[] }
export interface Table { rows: Row[]; groups: number; scanned: number; matched: number; cut: boolean }
const columnsFor = (q: Query) => { const f = new Set([TIME, ...q.by]); fieldsOf(q.where, f); for (const a of q.aggs) { if (a.field) f.add(a.field); fieldsOf(a.where, f); } return f; };
/** Tanpa pengelompokan, "tidak ada baris" tetap satu jawaban: hitung() = 0. */
export const nothing = (q: Query) => q.aggs.map(blank);
export const emptyTable = (): TablePart => ({ groups: new Map(), scanned: 0, matched: 0, cut: false });

export async function tablePart(s: Segment, q: Query, r: Range, sets: TraceSets): Promise<TablePart> {
  await s.load(columnsFor(q)); const next = { i: 0 }, mask = filter(s, q.where, r, sets, next), { id, keys } = group(s, q.by, mask), states = q.aggs.map((a) => keys.map(() => blank(a)));
  q.aggs.forEach((a, k) => accumulate(s, a, id, states[k], sets, next));
  let matched = 0; for (let i = 0; i < s.n; i++) matched += mask[i];
  return { groups: matched ? new Map(keys.map((key, g) => [key, states.map((x) => x[g])])) : new Map(), scanned: s.n, matched, cut: false };
}
export function mergeTable(a: TablePart, b: TablePart) {
  a.scanned += b.scanned; a.matched += b.matched; a.cut ||= b.cut;
  for (const [k, v] of b.groups) { const old = a.groups.get(k); if (old) old.forEach((s, i) => join(s, v[i])); else if (a.groups.size >= MAX_GROUPS) a.cut = true; else a.groups.set(k, v); }
  return a;
}
export function finishTable(p: TablePart, q: Query): Table {
  const rows = [...p.groups].map(([id, s]) => ({ id, key: splitKey(id, q.by), values: q.aggs.map((a, i) => result(a, s[i])) })), { i, desc } = q.order;
  rows.sort((a, b) => { const x = a.values[i], y = b.values[i]; if (x !== y) { if (x === null) return 1; if (y === null) return -1; return desc ? y - x : x - y; } return a.id < b.id ? -1 : 1; });
  return { rows: rows.slice(0, q.limit), groups: p.groups.size, scanned: p.scanned, matched: p.matched, cut: p.cut };
}

/* ---------- deret waktu untuk kelompok terpilih ---------- */
export interface SeriesPart { states: State[][] }
export async function seriesPart(s: Segment, q: Query, agg: number, keys: string[], r: Range, buckets: number, sets: TraceSets): Promise<SeriesPart> {
  await s.load(columnsFor(q)); const next = { i: 0 }, mask = filter(s, q.where, r, sets, next), g = group(s, q.by, mask), at = new Map(keys.map((k, i) => [k, i])), to = g.keys.map((k) => at.get(k) ?? -1), t = s.numbers(TIME), step = (r.to - r.from) / buckets, slot = new Int32Array(s.n).fill(-1);
  for (let i = 0; i < s.n; i++) { if (g.id[i] < 0) continue; const k = to[g.id[i]]; if (k >= 0) slot[i] = k * buckets + Math.min(buckets - 1, Math.floor((t[i] - r.from) / step)); }
  // Perhitungan sebelum yang dipilih tetap memajukan urutan punya(...).
  q.aggs.slice(0, agg).forEach((a) => a.where && skip(a.where, next));
  const flat = Array.from({ length: keys.length * buckets }, () => blank(q.aggs[agg])); accumulate(s, q.aggs[agg], slot, flat, sets, next);
  return { states: keys.map((_, k) => flat.slice(k * buckets, (k + 1) * buckets)) };
}
export function mergeSeries(a: SeriesPart, b: SeriesPart) { a.states.forEach((row, k) => row.forEach((s, i) => join(s, b.states[k][i]))); return a; }
export const finishSeries = (p: SeriesPart, a: Agg) => p.states.map((row) => row.map((s) => result(a, s)));

/* ---------- peta panas ---------- */
/** Sumbu durasi logaritmik: 12 baris per kelipatan sepuluh, dari 10 us sampai 100 detik. */
export const HEAT_ROWS = 84, HEAT_MIN = 10, PER_DECADE = 12;
export const rowOf = (d: number) => Math.min(HEAT_ROWS - 1, Math.max(0, Math.floor(Math.log10(Math.max(d, HEAT_MIN) / HEAT_MIN) * PER_DECADE + 1e-9)));
export const rowStart = (row: number) => HEAT_MIN * 10 ** (row / PER_DECADE);
export interface Heat { cols: number; all: Uint32Array; bad: Uint32Array }
export const emptyHeat = (cols: number): Heat => ({ cols, all: new Uint32Array(cols * HEAT_ROWS), bad: new Uint32Array(cols * HEAT_ROWS) });
export async function heatPart(s: Segment, where: Expr | null, r: Range, cols: number, sets: TraceSets): Promise<Heat> {
  await s.load(fieldsOf(where, new Set([TIME, DURATION, 'status']))); const m = filter(s, where, r, sets), t = s.numbers(TIME), d = s.numbers(DURATION), st = s.column('status'), bad = st?.type === 't' ? st.dict.indexOf('galat') : -1, codes = st?.type === 't' ? st.codes : null, h = emptyHeat(cols), step = (r.to - r.from) / cols;
  for (let i = 0; i < s.n; i++) { if (!m[i]) continue; const k = Math.min(cols - 1, Math.floor((t[i] - r.from) / step)) * HEAT_ROWS + rowOf(d[i]); h.all[k]++; if (bad > 0 && codes![i] === bad) h.bad[k]++; }
  return h;
}
export function mergeHeat(a: Heat, b: Heat) { for (let i = 0; i < a.all.length; i++) { a.all[i] += b.all[i]; a.bad[i] += b.bad[i]; } return a; }

/* ---------- apa yang membedakan pilihan ---------- */
export type Counts = Map<string, [inside: number, outside: number]>;
export interface ContrastPart { inside: number; outside: number; fields: Map<string, Counts> }
export interface Difference { field: string; value: string | null; inside: number; outside: number; score: number; others: { value: string | null; inside: number; outside: number }[]; distinct: number }
export interface Contrast { inside: number; outside: number; found: Difference[] }
export const emptyContrast = (): ContrastPart => ({ inside: 0, outside: 0, fields: new Map() });
/** Angka dengan banyak nilai dikelompokkan dalam rentang 1, 2, 5, 10, 20, ... supaya bisa dibandingkan. */
function bin(v: number) {
  if (v === 0) return '0'; const a = Math.abs(v), e = 10 ** Math.floor(Math.log10(a) + 1e-12), m = a / e, f = (x: number) => String(+x.toPrecision(6)), [lo, hi] = m < 2 ? [1, 2] : m < 5 ? [2, 5] : [5, 10];
  return v > 0 ? `${f(lo * e)} – ${f(hi * e)}` : `-${f(hi * e)} – -${f(lo * e)}`;
}
export async function contrastPart(s: Segment, where: Expr | null, pick: Expr | null, r: Range, box: Range, sets: TraceSets, numericWide: ReadonlySet<string>): Promise<ContrastPart> {
  const names = s.header.cols.filter((c) => c.type !== 'x' && c.name !== TIME && c.name !== DURATION).map((c) => c.name);
  await s.load(fieldsOf(pick, fieldsOf(where, new Set([TIME, ...names])))); const next = { i: 0 }, base = filter(s, where, r, sets, next), sel = filter(s, pick, box, sets, next), out = emptyContrast(), side = new Int8Array(s.n).fill(-1);
  for (let i = 0; i < s.n; i++) if (base[i]) { if (sel[i]) { side[i] = 0; out.inside++; } else { side[i] = 1; out.outside++; } }
  for (const name of names) {
    const c = s.column(name)!, { codes, dict } = labels(c, s.n), a = new Uint32Array(dict.length), b = new Uint32Array(dict.length), m: Counts = new Map();
    for (let i = 0; i < s.n; i++) if (side[i] === 0) a[codes[i]]++; else if (side[i] === 1) b[codes[i]]++;
    dict.forEach((v, k) => { if (!a[k] && !b[k]) return; const key = k && numericWide.has(name) && Number.isFinite(Number(v)) ? bin(Number(v)) : v, x = m.get(key); if (x) { x[0] += a[k]; x[1] += b[k]; } else m.set(key, [a[k], b[k]]); });
    out.fields.set(name, m);
  }
  return out;
}
export function mergeContrast(a: ContrastPart, b: ContrastPart) {
  // Kolom yang tidak ada di salah satu sisi berarti semua barisnya di sana tidak punya nilai.
  const missing = (p: ContrastPart): Counts => new Map(p.inside + p.outside ? [[NONE, [p.inside, p.outside]]] : []);
  for (const [name, m] of b.fields) { let to = a.fields.get(name); if (!to) a.fields.set(name, to = missing(a)); for (const [v, [x, y]] of m) { const o = to.get(v); if (o) { o[0] += x; o[1] += y; } else to.set(v, [x, y]); } }
  for (const [name, to] of a.fields) if (!b.fields.has(name)) for (const [v, [x, y]] of missing(b)) { const o = to.get(v); if (o) { o[0] += x; o[1] += y; } else to.set(v, [x, y]); }
  a.inside += b.inside; a.outside += b.outside; return a;
}
/**
 * Mengurutkan atribut dari yang paling membedakan. Skornya batas bawah selisih proporsi pada kepercayaan 99,9%
 * dengan koreksi Bonferroni kira-kira, jadi kelompok kecil yang kebetulan condong tidak naik ke atas.
 */
export function finishContrast(p: ContrastPart, ignore: ReadonlySet<string> = new Set()): Contrast {
  const found: Difference[] = [];
  if (p.inside && p.outside) for (const [field, m] of p.fields) {
    if (ignore.has(field)) continue;
    const z = 3.3 + Math.log10(1 + m.size) / 2;
    const all = [...m].map(([v, [a, b]]) => {
      const x = a / p.inside, y = b / p.outside, xx = (a + 1) / (p.inside + 2), yy = (b + 1) / (p.outside + 2), e = z * Math.sqrt((xx * (1 - xx)) / p.inside + (yy * (1 - yy)) / p.outside);
      return { value: v === NONE ? null : v, inside: x, outside: y, score: x - y - e };
    }).sort((a, b) => b.score - a.score || (String(a.value) < String(b.value) ? -1 : 1));
    if (all[0].score <= 0.02) continue;
    found.push({ field, ...all[0], distinct: m.size, others: [...all].sort((a, b) => Math.max(b.inside, b.outside) - Math.max(a.inside, a.outside)).slice(0, 12).map(({ value, inside, outside }) => ({ value, inside, outside })) });
  }
  return { inside: p.inside, outside: p.outside, found: found.sort((a, b) => b.score - a.score || (a.field < b.field ? -1 : 1)) };
}

/* ---------- jejak ---------- */
export async function traceIds(s: Segment, where: Expr, r: Range, sets: TraceSets) {
  await s.load(fieldsOf(where, new Set([TIME, TRACE]))); const m = filter(s, where, r, sets), t = s.traces(), out: string[] = [];
  for (let k = 0; k < t.ids.length; k++) for (let i = t.first[k]; i < t.first[k + 1]; i++) if (m[i]) { out.push(t.ids[k]); break; }
  return out;
}
/** id hanya pembeda baris (segmen dan nomornya), supaya kolom id rentang yang besar tidak perlu diunduh. */
export interface Hit { trace: string; id: string; start: number; duration: number; service: string; name: string; bad: boolean }
export async function hitsPart(s: Segment, where: Expr | null, r: Range, limit: number, sets: TraceSets): Promise<Hit[]> {
  await s.load(fieldsOf(where, new Set([TIME, DURATION, TRACE, 'layanan', 'nama', 'status']))); const m = filter(s, where, r, sets), d = s.numbers(DURATION), t = s.numbers(TIME), tr = s.traces(), rows: number[] = [];
  for (let i = 0; i < s.n; i++) if (m[i]) rows.push(i);
  rows.sort((a, b) => d[b] - d[a]); const text = (name: string, i: number) => { const c = s.column(name); return c?.type === 't' ? c.dict[c.codes[i]] : ''; };
  return rows.slice(0, limit).map((i) => ({ trace: tr.ids[tr.of[i]], id: `${s.key}:${i}`, start: t[i], duration: d[i], service: text('layanan', i), name: text('nama', i), bad: text('status', i) === 'galat' }));
}
export const mergeHits = (a: Hit[], b: Hit[], limit: number) => [...a, ...b].sort((x, y) => y.duration - x.duration || (x.id < y.id ? -1 : 1)).slice(0, limit);
export async function traceSpans(s: Segment, trace: string): Promise<Span[]> {
  await s.load([TRACE]); const t = s.traces(), k = t.ids.indexOf(trace); if (k < 0) return [];
  await s.load(s.header.cols.map((c) => c.name)); return s.spans(Array.from({ length: t.first[k + 1] - t.first[k] }, (_, i) => t.first[k] + i));
}

/* ---------- peta layanan ---------- */
export interface Edge { n: number; bad: number; sk: Sketch }
export interface MapPart { nodes: Map<string, Edge>; edges: Map<string, Edge>; loose: number }
export const emptyMap = (): MapPart => ({ nodes: new Map(), edges: new Map(), loose: 0 });
export async function mapPart(s: Segment, r: Range): Promise<MapPart> {
  await s.load([TIME, DURATION, 'layanan', 'status', '#induk']); const out = emptyMap(), c = s.column('layanan'), st = s.column('status'), t = s.numbers(TIME), d = s.numbers(DURATION), p = s.parents(); if (c?.type !== 't') return out;
  const add = (m: Map<string, Edge>, k: string, i: number) => { let e = m.get(k); if (!e) m.set(k, e = { n: 0, bad: 0, sk: sketch() }); e.n++; if (st?.type === 't' && st.dict[st.codes[i]] === 'galat') e.bad++; insert(e.sk, d[i]); };
  for (let i = 0; i < s.n; i++) {
    if (t[i] < r.from || t[i] >= r.to) continue; const own = c.codes[i], up = p.row[i]; if (up === -2) { out.loose++; continue; }
    // Hanya rentang yang memasuki layanan yang dihitung sebagai satu permintaan ke layanan itu.
    if (up < 0) add(out.nodes, c.dict[own], i); else if (c.codes[up] !== own) { add(out.nodes, c.dict[own], i); add(out.edges, c.dict[c.codes[up]] + SEP + c.dict[own], i); }
  }
  return out;
}
export function mergeMap(a: MapPart, b: MapPart) { for (const [x, y] of [[a.nodes, b.nodes], [a.edges, b.edges]]) for (const [k, e] of y) { const o = x.get(k); if (o) { o.n += e.n; o.bad += e.bad; mergeSketch(o.sk, e.sk); } else x.set(k, e); } a.loose += b.loose; return a; }
export interface ServiceMap { nodes: { name: string; n: number; bad: number; p95: number }[]; edges: { from: string; to: string; n: number; bad: number; p95: number }[]; loose: number }
export const finishMap = (p: MapPart): ServiceMap => ({ loose: p.loose, nodes: [...p.nodes].map(([name, e]) => ({ name, n: e.n, bad: e.bad, p95: quantile(e.sk, 0.95) })).sort((a, b) => (a.name < b.name ? -1 : 1)), edges: [...p.edges].map(([k, e]) => ({ from: k.split(SEP)[0], to: k.split(SEP)[1], n: e.n, bad: e.bad, p95: quantile(e.sk, 0.95) })) });

export const rootOnly: Expr = { k: 'cmp', field: ROOT, op: '=', value: 'true' };
