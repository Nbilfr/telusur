/**
 * Segmen: sekumpulan rentang (span) yang disimpan per kolom dan tidak pernah diubah setelah ditulis.
 *
 * Baris diurutkan per jejak, lalu per waktu mulai. Akibatnya id jejak cukup ditulis sekali per jejak,
 * selisih waktu antarbaris kecil, dan satu jejak bisa dibaca tanpa memindai seluruh berkas.
 *
 *   "TLS1" | panjang kepala (u32) | kepala JSON | kolom | kolom | ...
 *
 * Kepala memuat letak tiap kolom dan ringkasannya, jadi kueri bisa melewati segmen yang tidak mungkin cocok
 * dan hanya mengambil kolom yang dibaca.
 */
import { crc32, deflate, fromHex, hash53, inflate, pack, Reader, toHex, unpack, Writer } from './bits.ts';

export type Value = string | number;
export interface Span { trace: string; id: string; parent: string; start: number; duration: number; attrs: Record<string, Value> }

export const TIME = 'waktu', DURATION = 'durasi', TRACE = '#jejak', ID = '#id', PARENT = '#induk', ROOT = 'akar';
/** Kolom yang paling sering dibaca ditulis berdampingan supaya terambil dalam satu permintaan. */
const HOT = [TIME, DURATION, 'layanan', 'nama', 'status', ROOT];
const DISTINCT = 32;

export interface Column { name: string; type: 't' | 'n' | 'x'; off: number; len: number; raw: number; crc: number; nulls: number; min?: number; max?: number; values?: Value[] }
export interface Header { n: number; traces: number; t0: number; t1: number; d1: number; bloom: string; cols: Column[] }

export interface TextColumn { type: 't'; dict: string[]; codes: Uint16Array | Uint32Array }
export interface NumberColumn { type: 'n'; values: Float64Array }
export interface TraceColumn { ids: string[]; of: Uint32Array; first: Uint32Array }
/** row: baris induk di segmen ini, -1 tanpa induk, -2 induknya di segmen lain (id-nya ada di `far`). */
export interface ParentColumn { row: Int32Array; far: Map<number, string> }

/* ---------- filter Bloom untuk mencari jejak ---------- */
const PROBES = 5;
const probes = (id: string, bits: number) => { const [a, b] = hash53(id); return Array.from({ length: PROBES }, (_, i) => (a + i * ((b | 1) >>> 0)) % bits); };
function bloomOf(ids: string[]) { const b = new Uint8Array(Math.max(8, ids.length)); for (const id of ids) for (const p of probes(id, b.length * 8)) b[p >> 3] |= 1 << (p & 7); return btoa(String.fromCharCode(...b.length > 60_000 ? [] : b)) || ''; }
const blooms = new WeakMap<Header, Uint8Array>();
export function mayContain(h: Header, trace: string) {
  if (!h.bloom) return true;
  let b = blooms.get(h); if (!b) { b = Uint8Array.from(atob(h.bloom), (c) => c.charCodeAt(0)); blooms.set(h, b); }
  return probes(trace, b.length * 8).every((p) => b[p >> 3] & (1 << (p & 7)));
}

/* ---------- menulis ---------- */
function encodeText(values: (string | undefined)[]) {
  const dict = new Map<string, number>(), codes = new Uint32Array(values.length); let nulls = 0;
  values.forEach((v, i) => { if (v === undefined) { nulls++; return; } let c = dict.get(v); if (!c) dict.set(v, c = dict.size + 1); codes[i] = c; });
  const w = new Writer(), width = Math.max(1, 32 - Math.clz32(dict.size));
  w.varint(dict.size); for (const s of dict.keys()) w.text(s); w.byte(width); w.bytes(pack(codes, width));
  return { bytes: w.done(), nulls, distinct: [...dict.keys()] };
}
function encodeNumber(values: (number | undefined)[], delta: boolean) {
  const w = new Writer(), whole = values.every((v) => v === undefined || (Number.isSafeInteger(v) && Math.abs(v) < 2 ** 51 && !Object.is(v, -0))), n = values.length;
  let nulls = 0, min = Infinity, max = -Infinity, last = 0; const seen = new Set<number>(), bits = new Uint8Array(Math.ceil(n / 8));
  values.forEach((v, i) => { if (v === undefined) { nulls++; bits[i >> 3] |= 1 << (i & 7); return; } if (v < min) min = v; if (v > max) max = v; if (seen.size <= DISTINCT) seen.add(v); });
  w.byte((whole ? 1 : 0) | (nulls ? 2 : 0) | (delta && whole ? 4 : 0)); if (nulls) w.bytes(bits);
  for (const v of values) { if (v === undefined) continue; if (!whole) w.f64(v); else if (delta) { w.zigzag(v - last); last = v; } else w.zigzag(v); }
  return { bytes: w.done(), nulls, min, max, distinct: [...seen] };
}

export async function encodeSegment(input: readonly Span[]): Promise<{ header: Header; bytes: Uint8Array }> {
  if (!input.length) throw new Error('Segmen kosong');
  const groups = Map.groupBy(input, (s) => s.trace), begin = new Map<string, number>();
  for (const [t, g] of groups) { g.sort((a, b) => a.start - b.start || b.duration - a.duration || (a.id < b.id ? -1 : 1)); begin.set(t, g[0].start); }
  const order = [...groups.keys()].sort((a, b) => begin.get(a)! - begin.get(b)! || (a < b ? -1 : 1)), rows = order.flatMap((t) => groups.get(t)!), n = rows.length;
  const cols: Column[] = [], parts: Uint8Array[] = []; let off = 0;
  const add = async (name: string, type: Column['type'], bytes: Uint8Array, extra: Partial<Column> = {}) => {
    const small = await deflate(bytes), body = small.length < bytes.length ? small : bytes;
    cols.push({ name, type, off, len: body.length, raw: bytes.length, crc: crc32(body), nulls: 0, ...extra }); parts.push(body); off += body.length;
  };
  const names = new Set<string>(); for (const r of rows) for (const k in r.attrs) names.add(k);
  for (const reserved of [TIME, DURATION, ROOT]) names.delete(reserved);
  const rank = (s: string) => { const i = HOT.indexOf(s); return i < 0 ? HOT.length : i; };
  for (const name of [TIME, DURATION, ROOT, ...names].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1))) {
    const values: (Value | undefined)[] = name === TIME ? rows.map((r) => r.start) : name === DURATION ? rows.map((r) => r.duration) : name === ROOT ? rows.map((r) => (r.parent ? 'false' : 'true')) : rows.map((r) => (Object.hasOwn(r.attrs, name) ? r.attrs[name] : undefined));
    // Atribut yang tipenya campur aduk dalam satu segmen disimpan sebagai teks.
    if (values.every((v) => v === undefined || typeof v === 'number')) {
      const e = encodeNumber(values as (number | undefined)[], name === TIME);
      await add(name, 'n', e.bytes, { nulls: e.nulls, min: e.min, max: e.max, ...(e.distinct.length <= DISTINCT ? { values: e.distinct.sort((a, b) => a - b) } : {}) });
    } else {
      const e = encodeText(values.map((v) => (v === undefined ? undefined : String(v))));
      await add(name, 't', e.bytes, { nulls: e.nulls, ...(e.distinct.length <= DISTINCT && e.distinct.every((s) => s.length <= 120) ? { values: e.distinct.sort() } : {}) });
    }
  }
  const t = new Writer(); t.varint(order.length); for (const id of order) { t.bytes(fromHex(id)); t.varint(groups.get(id)!.length); }
  await add(TRACE, 'x', t.done());
  const ids = new Writer(); for (const r of rows) ids.bytes(fromHex(r.id)); await add(ID, 'x', ids.done());
  const at = new Map<string, number>(); rows.forEach((r, i) => at.set(r.trace + r.id, i));
  const p = new Writer(); rows.forEach((r, i) => { if (!r.parent) { p.varint(0); return; } const j = at.get(r.trace + r.parent); if (j === undefined || j === i) { p.varint(1); p.bytes(fromHex(r.parent)); } else p.varint(2 + (j < i ? 2 * (i - j) : 2 * (j - i) + 1)); });
  await add(PARENT, 'x', p.done());

  let t0 = Infinity, t1 = -Infinity, d1 = 0; for (const r of rows) { t0 = Math.min(t0, r.start); t1 = Math.max(t1, r.start); d1 = Math.max(d1, r.duration); }
  const header: Header = { n, traces: order.length, t0, t1, d1, bloom: bloomOf(order), cols }, head = new TextEncoder().encode(JSON.stringify(header)), out = new Uint8Array(8 + head.length + off);
  out.set([84, 76, 83, 49]); new DataView(out.buffer).setUint32(4, head.length, true); out.set(head, 8);
  let q = 8 + head.length; for (const b of parts) { out.set(b, q); q += b.length; }
  return { header, bytes: out };
}

export function readHeader(b: Uint8Array): { header: Header; base: number } {
  if (b.length < 8 || b[0] !== 84 || b[1] !== 76 || b[2] !== 83 || b[3] !== 49) throw new Error('Bukan berkas segmen Telusur');
  const len = new DataView(b.buffer, b.byteOffset).getUint32(4, true); if (8 + len > b.length) throw new Error('Kepala segmen terpotong');
  return { header: JSON.parse(new TextDecoder().decode(b.subarray(8, 8 + len))) as Header, base: 8 + len };
}

/* ---------- membaca ---------- */
/** Mengambil potongan [dari, sampai) dari bagian kolom sebuah segmen. */
export type Fetch = (from: number, to: number) => Promise<Uint8Array>;
const GAP = 32 * 1024;

export class Segment {
  readonly key: string; readonly header: Header;
  private readonly fetch: Fetch;
  private readonly byName: Map<string, Column>;
  private readonly raw = new Map<string, Promise<Uint8Array>>();
  private readonly ready = new Map<string, unknown>();
  constructor(key: string, header: Header, fetch: Fetch) { this.key = key; this.header = header; this.fetch = fetch; this.byName = new Map(header.cols.map((c) => [c.name, c])); }
  get n() { return this.header.n; }
  meta(name: string) { return this.byName.get(name); }

  /** Mengambil dan membuka kolom. Kolom yang berdekatan digabung menjadi satu permintaan. */
  async load(names: Iterable<string>) {
    const want = [...new Set(names)].map((n) => this.byName.get(n)).filter((c) => c !== undefined), todo = want.filter((c) => !this.raw.has(c.name)).sort((a, b) => a.off - b.off);
    for (let i = 0; i < todo.length;) {
      let j = i + 1; while (j < todo.length && todo[j].off - (todo[j - 1].off + todo[j - 1].len) <= GAP) j++;
      const run = todo.slice(i, j), from = run[0].off, body = this.fetch(from, run.at(-1)!.off + run.at(-1)!.len);
      for (const c of run) {
        const p = body.then(async (b) => { const part = b.subarray(c.off - from, c.off - from + c.len); if (part.length !== c.len || crc32(part) !== c.crc) throw new Error(`Kolom ${c.name} rusak di perjalanan`); return c.len === c.raw ? part : inflate(part); });
        this.raw.set(c.name, p); p.catch(() => this.raw.delete(c.name));
      }
      i = j;
    }
    await Promise.all(want.map(async (c) => { if (this.ready.has(c.name)) return; const b = await this.raw.get(c.name)!; if (!this.ready.has(c.name)) this.ready.set(c.name, this.decode(c, b)); }));
  }

  private decode(c: Column, b: Uint8Array): unknown {
    const r = new Reader(b), n = this.n;
    if (c.name === TRACE) {
      const k = r.varint(), ids: string[] = [], of = new Uint32Array(n), first = new Uint32Array(k + 1); let at = 0;
      for (let i = 0; i < k; i++) { ids.push(toHex(r.bytes(16))); const m = r.varint(); if (at + m > n) throw new Error('Kolom jejak tidak sah'); of.fill(i, at, at += m); first[i + 1] = at; }
      return { ids, of, first } satisfies TraceColumn;
    }
    if (c.name === ID) return b;
    if (c.name === PARENT) {
      const row = new Int32Array(n), far = new Map<number, string>();
      for (let i = 0; i < n; i++) { const v = r.varint(); if (v === 0) row[i] = -1; else if (v === 1) { row[i] = -2; far.set(i, toHex(r.bytes(8))); } else { const d = v - 2; row[i] = d % 2 ? i + (d - 1) / 2 : i - d / 2; } }
      return { row, far } satisfies ParentColumn;
    }
    if (c.type === 't') { const k = r.varint(), dict = ['']; for (let i = 0; i < k; i++) dict.push(r.text()); const width = r.byte(); return { type: 't', dict, codes: unpack(b.subarray(r.at), n, width) } satisfies TextColumn; }
    const flags = r.byte(), nulls = flags & 2 ? r.bytes(Math.ceil(n / 8)) : null, values = new Float64Array(n); let last = 0;
    for (let i = 0; i < n; i++) { if (nulls && nulls[i >> 3] & (1 << (i & 7))) { values[i] = NaN; continue; } values[i] = !(flags & 1) ? r.f64() : flags & 4 ? (last += r.zigzag()) : r.zigzag(); }
    return { type: 'n', values } satisfies NumberColumn;
  }

  private got<T>(name: string) { const c = this.ready.get(name); if (c === undefined) throw new Error(`Kolom ${name} belum dimuat`); return c as T; }
  /** Kolom biasa, atau null bila atribut itu tidak ada di segmen ini. */
  column(name: string): TextColumn | NumberColumn | null { return this.byName.has(name) ? this.got<TextColumn | NumberColumn>(name) : null; }
  numbers(name: string) { return this.got<NumberColumn>(name).values; }
  traces() { return this.got<TraceColumn>(TRACE); }
  parents() { return this.got<ParentColumn>(PARENT); }
  spanId(row: number) { return toHex(this.got<Uint8Array>(ID).subarray(row * 8, row * 8 + 8)); }

  /** Mengembalikan baris utuh. Semua kolom harus sudah dimuat. */
  spans(rows: Iterable<number>): Span[] {
    const t = this.traces(), p = this.parents(), time = this.numbers(TIME), dur = this.numbers(DURATION), rest = this.header.cols.filter((c) => c.type !== 'x' && c.name !== TIME && c.name !== DURATION && c.name !== ROOT).map((c) => [c.name, this.column(c.name)!] as const), out: Span[] = [];
    for (const i of rows) {
      const attrs: Record<string, Value> = {};
      for (const [name, c] of rest) if (c.type === 't') { if (c.codes[i]) attrs[name] = c.dict[c.codes[i]]; } else if (!Number.isNaN(c.values[i])) attrs[name] = c.values[i];
      out.push({ trace: t.ids[t.of[i]], id: this.spanId(i), parent: p.row[i] >= 0 ? this.spanId(p.row[i]) : p.far.get(i) ?? '', start: time[i], duration: dur[i], attrs });
    }
    return out;
  }
  async all() { await this.load(this.header.cols.map((c) => c.name)); return this.spans(Array.from({ length: this.n }, (_, i) => i)); }
}
/** Membuka segmen yang sudah utuh di memori. */
export function openSegment(key: string, bytes: Uint8Array) { const { header, base } = readHeader(bytes); return new Segment(key, header, async (a, b) => bytes.subarray(base + a, base + b)); }
