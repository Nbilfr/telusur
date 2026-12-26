/**
 * Bahasa kueri.
 *
 *   layanan = pembayaran dan durasi > 500ms | hitung(), p95(durasi) oleh metode | urut 2 turun | batas 10
 *
 * Penguraiannya turun rekursif. Setiap kesalahan membawa letaknya supaya kotak kueri bisa menunjuk bagian yang salah.
 */
export type Op = '=' | '!=' | '<' | '<=' | '>' | '>=';
export type Expr =
  | { k: 'and'; a: Expr; b: Expr } | { k: 'or'; a: Expr; b: Expr } | { k: 'not'; a: Expr } | { k: 'trace'; a: Expr }
  | { k: 'cmp'; field: string; op: Op; value: string | number } | { k: 'in'; field: string; values: (string | number)[] }
  | { k: 'contains'; field: string; text: string } | { k: 'has'; field: string };
export type Fn = 'count' | 'sum' | 'avg' | 'min' | 'max' | 'quantile' | 'unique' | 'ratio';
export interface Agg { fn: Fn; field?: string; q?: number; where?: Expr; label: string }
export interface Query { where: Expr | null; aggs: Agg[]; by: string[]; order: { i: number; desc: boolean }; limit: number }

export class QueryError extends Error { readonly from: number; readonly to: number; constructor(message: string, from: number, to: number) { super(message); this.from = from; this.to = to; } }

export type TokenKind = 'word' | 'text' | 'number' | 'op' | 'mark' | 'end';
export interface Token { kind: TokenKind; text: string; value: string | number; from: number; to: number; quoted?: boolean }
/** Semua lama waktu dihitung dalam mikrodetik. */
const UNITS: Record<string, number> = { us: 1, ms: 1e3, s: 1e6, dtk: 1e6, mnt: 6e7, m: 6e7 };
const NAME = /^[\p{L}_][\p{L}\p{N}_./-]*/u;

export function tokens(src: string): Token[] {
  const out: Token[] = []; let i = 0;
  const push = (kind: TokenKind, to: number, value: string | number, quoted = false) => { out.push({ kind, text: src.slice(i, to), value, from: i, to, ...(quoted ? { quoted } : {}) }); i = to; };
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === '`') {
      let j = i + 1, s = ''; while (j < src.length && src[j] !== c) { if (src[j] === '\\' && j + 1 < src.length) j++; s += src[j++]; }
      if (j >= src.length) throw new QueryError('Tanda kutip ini belum ditutup', i, src.length);
      push(c === '"' ? 'text' : 'word', j + 1, s, true); continue;
    }
    const num = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/i.exec(src.slice(i));
    if (num) {
      const rest = /^[a-z]+/i.exec(src.slice(i + num[0].length))?.[0] ?? '';
      if (rest && !Object.hasOwn(UNITS, rest)) throw new QueryError(`Satuan "${rest}" tidak dikenal. Pakai us, ms, s, atau m`, i, i + num[0].length + rest.length);
      push('number', i + num[0].length + rest.length, Number(num[0]) * (rest ? UNITS[rest] : 1)); continue;
    }
    const word = NAME.exec(src.slice(i)); if (word) { push('word', i + word[0].length, word[0]); continue; }
    const op = /^(!=|<=|>=|=|<|>)/.exec(src.slice(i)); if (op) { push('op', i + op[0].length, op[0]); continue; }
    if ('(),|*'.includes(c)) { push('mark', i + 1, c); continue; }
    throw new QueryError(`Tanda "${c}" tidak dipakai di sini`, i, i + 1);
  }
  out.push({ kind: 'end', text: '', value: '', from: src.length, to: src.length }); return out;
}

export const RESERVED = ['dan', 'atau', 'tidak', 'ada', 'dalam', 'memuat', 'punya', 'oleh', 'urut', 'batas', 'naik', 'turun'];
const FUNCS: Record<string, Fn> = { hitung: 'count', jumlah: 'sum', rata: 'avg', min: 'min', maks: 'max', unik: 'unique', rasio: 'ratio' };
export const FUNCTIONS = ['hitung', 'rasio', 'p50', 'p95', 'p99', 'rata', 'jumlah', 'min', 'maks', 'unik'];

export function parse(src: string): Query {
  const t = tokens(src); let p = 0, depth = 0;
  const at = () => t[p], is = (w: string) => !t[p].quoted && t[p].text === w && (t[p].kind === 'word' || t[p].kind === 'mark'), take = (w: string) => is(w) && (p++, true);
  const fail = (m: string, k = at()): never => { throw new QueryError(m, k.from, Math.max(k.to, k.from + 1)); };
  const need = (w: string) => { if (!take(w)) fail(at().kind === 'end' ? `Masih kurang "${w}" di akhir` : `Seharusnya "${w}" di sini, bukan "${at().text}"`); };
  const field = () => { const k = at(); if (k.kind !== 'word' || (!k.quoted && RESERVED.includes(k.text))) fail(k.kind === 'end' ? 'Nama kolom belum ditulis' : `"${k.text}" bukan nama kolom`); p++; return String(k.value); };
  const value = () => { const k = at(); if (k.kind !== 'text' && k.kind !== 'number' && (k.kind !== 'word' || (!k.quoted && RESERVED.includes(k.text)))) fail(k.kind === 'end' ? 'Nilainya belum ditulis' : `"${k.text}" bukan nilai`); p++; return k.value; };

  const or = (): Expr => { let a = and(); while (take('atau')) a = { k: 'or', a, b: and() }; return a; };
  const and = (): Expr => { let a = unary(); while (take('dan')) a = { k: 'and', a, b: unary() }; return a; };
  const unary = (): Expr => {
    if (++depth > 60) fail('Kueri terlalu dalam');
    try {
      if (take('tidak')) return { k: 'not', a: unary() };
      if (take('(')) { const e = or(); need(')'); return e; }
      if (is('punya')) { p++; need('('); const a = or(); need(')'); return { k: 'trace', a }; }
      if (take('ada')) return { k: 'has', field: field() };
      const name = field();
      if (take('memuat')) return { k: 'contains', field: name, text: String(value()) };
      if (take('dalam')) { need('('); const values = [value()]; while (take(',')) values.push(value()); need(')'); return { k: 'in', field: name, values }; }
      const op = at(); if (op.kind !== 'op') fail(op.kind === 'end' ? `Lengkapi perbandingan untuk "${name}", misalnya = atau >` : `Setelah "${name}" seharusnya pembanding seperti = atau >`); p++;
      const vt = at(), v = value();
      if (op.text !== '=' && op.text !== '!=' && typeof v !== 'number') fail(`"${op.text}" hanya untuk angka`, vt);
      return { k: 'cmp', field: name, op: op.text as Op, value: v };
    } finally { depth--; }
  };
  const agg = (): Agg => {
    const k = at(), from = k.from; if (k.kind !== 'word') fail(k.kind === 'end' ? 'Perhitungannya belum ditulis, misalnya hitung()' : `"${k.text}" bukan perhitungan`);
    const q = /^p(\d{1,2}(?:\.\d+)?)$/.exec(k.text), fn: Fn | undefined = q ? 'quantile' : Object.hasOwn(FUNCS, k.text) ? FUNCS[k.text] : undefined;
    if (!fn) fail(`Perhitungan "${k.text}" tidak dikenal`); p++; need('(');
    const a: Agg = { fn: fn!, label: '' };
    if (fn === 'count' || fn === 'ratio') { if (!is(')')) a.where = or(); else if (fn === 'ratio') fail('rasio() perlu syarat, misalnya rasio(status = galat)'); } else a.field = field();
    if (q) a.q = Number(q[1]) / 100; need(')'); a.label = src.slice(from, t[p - 1].to).replace(/\s+/g, ' '); return a;
  };

  const out: Query = { where: null, aggs: [], by: [], order: { i: 0, desc: true }, limit: 20 };
  if (take('*')) { /* semua baris */ } else if (at().kind !== 'end' && !is('|')) out.where = or();
  if (take('|')) {
    if (!is('urut') && !is('batas')) { do out.aggs.push(agg()); while (take(',')); if (out.aggs.length > 6) fail('Paling banyak 6 perhitungan'); if (take('oleh')) { do out.by.push(field()); while (take(',')); if (out.by.length > 4) fail('Paling banyak 4 kolom pengelompokan'); } } else p--;
    while (take('|')) {
      if (take('urut')) { const k = at(), i = Number(k.value); if (k.kind !== 'number' || !Number.isInteger(i) || i < 1 || i > Math.max(1, out.aggs.length)) fail('urut memakai nomor perhitungan, dimulai dari 1'); p++; out.order = { i: i - 1, desc: !take('naik') }; take('turun'); }
      else if (take('batas')) { const k = at(), n = Number(k.value); if (k.kind !== 'number' || !Number.isInteger(n) || n < 1 || n > 1000) fail('batas antara 1 dan 1000'); p++; out.limit = n; }
      else fail('Setelah | seharusnya urut atau batas');
    }
  }
  if (at().kind !== 'end') fail(`"${at().text}" tidak terduga di sini. Sambungkan syarat dengan dan / atau`);
  if (!out.aggs.length) out.aggs.push({ fn: 'count', label: 'hitung()' });
  return out;
}

const plainName = (s: string) => NAME.exec(s)?.[0] === s && !RESERVED.includes(s), esc = (s: string, q: string) => q + s.replaceAll('\\', '\\\\').replaceAll(q, `\\${q}`) + q;
export const printField = (s: string) => (plainName(s) ? s : esc(s, '`'));
export const printValue = (v: string | number, field = '') => (typeof v === 'number' ? (field === 'durasi' ? printDuration(v) : String(v)) : plainName(v) ? v : esc(v, '"'));
/** Satuan dipilih hanya bila nilainya kembali persis sama setelah dibaca ulang. */
function printDuration(v: number) { for (const [u, m] of [['s', 1e6], ['ms', 1e3]] as const) if (Math.abs(v) >= m && Number(String(v / m)) * m === v && !String(v / m).includes('e')) return `${v / m}${u}`; return `${v}${String(v).includes('e') ? '' : 'us'}`; }
const LEVEL = { or: 1, and: 2, not: 3 } as Record<string, number>;
export function print(e: Expr, level = 0): string {
  const own = LEVEL[e.k] ?? 4, wrap = (s: string) => (own < level ? `(${s})` : s);
  switch (e.k) {
    case 'or': return wrap(`${print(e.a, 1)} atau ${print(e.b, 2)}`);
    case 'and': return wrap(`${print(e.a, 2)} dan ${print(e.b, 3)}`);
    case 'not': return wrap(`tidak ${print(e.a, 3)}`);
    case 'trace': return `punya(${print(e.a)})`;
    case 'cmp': return `${printField(e.field)} ${e.op} ${printValue(e.value, e.field)}`;
    case 'in': return `${printField(e.field)} dalam (${e.values.map((v) => printValue(v, e.field)).join(', ')})`;
    case 'contains': return `${printField(e.field)} memuat ${esc(e.text, '"')}`;
    case 'has': return `ada ${printField(e.field)}`;
  }
}
const printAgg = (a: Agg) => { const name = a.fn === 'quantile' ? `p${+(a.q! * 100).toFixed(6)}` : Object.keys(FUNCS).find((k) => FUNCS[k] === a.fn)!; return `${name}(${a.where ? print(a.where) : a.field ? printField(a.field) : ''})`; };
export function printQuery(q: Query) {
  return [q.where ? print(q.where) : '*', q.aggs.map(printAgg).join(', ') + (q.by.length ? ` oleh ${q.by.map(printField).join(', ')}` : ''), ...(q.order.i || !q.order.desc ? [`urut ${q.order.i + 1}${q.order.desc ? '' : ' naik'}`] : []), ...(q.limit !== 20 ? [`batas ${q.limit}`] : [])].join(' | ');
}
export const both = (a: Expr | null, b: Expr | null): Expr | null => (a && b ? { k: 'and', a, b } : a ?? b);

/** Kolom yang harus dibaca untuk menjawab sebuah syarat. */
export function fieldsOf(e: Expr | null | undefined, out = new Set<string>()): Set<string> {
  if (!e) return out;
  if (e.k === 'and' || e.k === 'or') { fieldsOf(e.a, out); fieldsOf(e.b, out); } else if (e.k === 'not') fieldsOf(e.a, out); else if (e.k === 'trace') out.add('#jejak'); else out.add(e.field);
  return out;
}
/** Syarat di dalam punya(...), dijalankan lebih dulu untuk mengumpulkan jejaknya. */
export function traceParts(q: { where: Expr | null; aggs?: Agg[] }) {
  const out: Expr[] = [], walk = (e: Expr | null | undefined): void => { if (!e) return; if (e.k === 'trace') { walk(e.a); out.push(e.a); } else if (e.k === 'and' || e.k === 'or') { walk(e.a); walk(e.b); } else if (e.k === 'not') walk(e.a); };
  walk(q.where); for (const a of q.aggs ?? []) walk(a.where); return out;
}
