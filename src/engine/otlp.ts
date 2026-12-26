/**
 * Penerima OpenTelemetry (OTLP/HTTP), JSON maupun protobuf.
 * Protobuf dibaca langsung dari nomor field di opentelemetry/proto/trace/v1/trace.proto, tanpa kode hasil generate.
 */
import { toHex } from './bits.ts';
import type { Span, Value } from './segment.ts';

export class BadPayload extends Error {}
interface Raw { trace: string; id: string; parent: string; name: string; kind: number; start: bigint; end: bigint; status: number; message: string; attrs: [string, unknown][]; error?: string }
export interface Decoded { spans: Span[]; rejected: number; reason: string }

const LIMIT = { attrs: 64, name: 80, text: 400, spans: 20_000, depth: 12 };
const KIND = ['', 'dalam', 'server', 'klien', 'kirim', 'terima'];
/** Nama semantik OpenTelemetry yang paling sering dipakai diberi nama kolom yang lebih pendek. */
const ALIAS: Record<string, string> = { 'service.name': 'layanan', 'http.request.method': 'http.metode', 'http.method': 'http.metode', 'http.response.status_code': 'http.kode', 'http.status_code': 'http.kode', 'http.route': 'http.rute', 'deployment.environment.name': 'lingkungan', 'deployment.environment': 'lingkungan', 'service.version': 'versi' };
const SKIP = /^(telemetry\.|process\.|os\.|host\.)/, OWN = new Set(['waktu', 'durasi', 'akar', 'nama', 'status', 'jenis']);

/* ---------- protobuf ---------- */
class Wire {
  at = 0; private readonly b: Uint8Array; private readonly v: DataView;
  constructor(b: Uint8Array) { this.b = b; this.v = new DataView(b.buffer, b.byteOffset, b.byteLength); }
  get more() { return this.at < this.b.length; }
  varint() { let v = 0n; for (let s = 0n; s < 70n; s += 7n) { if (!this.more) throw new BadPayload('Protobuf terpotong'); const c = this.b[this.at++]; v |= BigInt(c & 127) << s; if (c < 128) return BigInt.asUintN(64, v); } throw new BadPayload('Varint terlalu panjang'); }
  private take(n: number) { if (n > this.b.length - this.at) throw new BadPayload('Protobuf terpotong'); this.at += n; return this.at - n; }
  bytes() { const n = Number(this.varint()), a = this.take(n); return this.b.subarray(a, a + n); }
  fixed64() { return this.v.getBigUint64(this.take(8), true); }
  double() { return this.v.getFloat64(this.take(8), true); }
  /** Memanggil `on` per field. Field yang tidak dikenal dilewati supaya versi protokol yang lebih baru tetap terbaca. */
  each(on: (field: number, wire: number) => boolean | void) {
    while (this.more) { const tag = Number(this.varint()), wire = tag & 7; if (tag >> 3 === 0) throw new BadPayload('Tag protobuf tidak sah'); if (on(tag >> 3, wire) === true) continue; if (wire === 0) this.varint(); else if (wire === 1) this.take(8); else if (wire === 2) this.bytes(); else if (wire === 5) this.take(4); else throw new BadPayload('Tipe protobuf tidak dikenal'); }
  }
}
const utf8 = new TextDecoder();
function anyValue(b: Uint8Array, depth = 0): unknown {
  if (depth > LIMIT.depth) throw new BadPayload('Atribut terlalu dalam'); const w = new Wire(b); let out: unknown;
  w.each((f, t) => {
    if (f === 1 && t === 2) out = utf8.decode(w.bytes()); else if (f === 2 && t === 0) out = w.varint() !== 0n; else if (f === 3 && t === 0) out = Number(BigInt.asIntN(64, w.varint())); else if (f === 4 && t === 1) out = w.double(); else if (f === 7 && t === 2) out = toHex(w.bytes());
    else if (f === 5 && t === 2) { const a: unknown[] = [], x = new Wire(w.bytes()); x.each((g, u) => { if (g === 1 && u === 2) { a.push(anyValue(x.bytes(), depth + 1)); return true; } }); out = a; }
    else if (f === 6 && t === 2) { const a: [string, unknown][] = [], x = new Wire(w.bytes()); x.each((g, u) => { if (g === 1 && u === 2) { a.push(keyValue(x.bytes(), depth + 1)); return true; } }); out = Object.fromEntries(a); }
    else return false; return true;
  });
  return out;
}
function keyValue(b: Uint8Array, depth = 0): [string, unknown] { const w = new Wire(b); let k = '', v: unknown; w.each((f, t) => { if (t !== 2) return; if (f === 1) k = utf8.decode(w.bytes()); else if (f === 2) v = anyValue(w.bytes(), depth); else return; return true; }); return [k, v]; }
function protoSpan(b: Uint8Array): Raw {
  const w = new Wire(b), s: Raw = { trace: '', id: '', parent: '', name: '', kind: 0, start: 0n, end: 0n, status: 0, message: '', attrs: [] };
  w.each((f, t) => {
    if (t === 2) { if (f === 1) s.trace = toHex(w.bytes()); else if (f === 2) s.id = toHex(w.bytes()); else if (f === 4) s.parent = toHex(w.bytes()); else if (f === 5) s.name = utf8.decode(w.bytes()); else if (f === 9) s.attrs.push(keyValue(w.bytes())); else if (f === 15) { const x = new Wire(w.bytes()); x.each((g, u) => { if (g === 2 && u === 2) s.message = utf8.decode(x.bytes()); else if (g === 3 && u === 0) s.status = Number(x.varint()); else return; return true; }); } else if (f === 11) { const x = new Wire(w.bytes()); let name = ''; const a: [string, unknown][] = []; x.each((g, u) => { if (u !== 2) return; if (g === 2) name = utf8.decode(x.bytes()); else if (g === 3) a.push(keyValue(x.bytes())); else return; return true; }); if (name === 'exception') s.error = exception(a); } else return; }
    else if (t === 0 && f === 6) s.kind = Number(w.varint()); else if (t === 1 && f === 7) s.start = w.fixed64(); else if (t === 1 && f === 8) s.end = w.fixed64(); else return;
    return true;
  });
  return s;
}
const exception = (a: [string, unknown][]) => { const o = new Map(a); return [o.get('exception.type'), o.get('exception.message')].filter(Boolean).join(': '); };
const inner = (b: Uint8Array, field: number, fn: (b: Uint8Array) => void, other?: (f: number, b: Uint8Array) => void) => { const w = new Wire(b); w.each((f, t) => { if (t !== 2) return; const x = w.bytes(); if (f === field) fn(x); else other?.(f, x); return true; }); };

export function decodeProto(body: Uint8Array): Decoded {
  const c = new Collector();
  inner(body, 1, (rs) => { let res: [string, unknown][] = []; const scopes: Uint8Array[] = []; inner(rs, 2, (x) => scopes.push(x), (f, x) => { if (f === 1) { res = []; inner(x, 1, (kv) => res.push(keyValue(kv))); } }); const base = c.resource(res); for (const s of scopes) inner(s, 2, (x) => c.add(protoSpan(x), base)); });
  return c.done();
}

/* ---------- JSON ---------- */
type J = Record<string, unknown>;
const list = (v: unknown, where: string): J[] => { if (v === undefined || v === null) return []; if (!Array.isArray(v) || v.some((x) => typeof x !== 'object' || !x)) throw new BadPayload(`${where} harus berupa daftar objek`); return v as J[]; };
function jsonValue(v: unknown, depth = 0): unknown {
  if (depth > LIMIT.depth) throw new BadPayload('Atribut terlalu dalam'); if (typeof v !== 'object' || !v) return undefined; const o = v as J;
  if (o.stringValue !== undefined) return String(o.stringValue); if (o.boolValue !== undefined) return o.boolValue === true || o.boolValue === 'true'; if (o.intValue !== undefined) return Number(o.intValue); if (o.doubleValue !== undefined) return Number(o.doubleValue); if (o.bytesValue !== undefined) return String(o.bytesValue);
  if (o.arrayValue) return list((o.arrayValue as J).values, 'arrayValue.values').map((x) => jsonValue(x, depth + 1)); if (o.kvlistValue) return Object.fromEntries(list((o.kvlistValue as J).values, 'kvlistValue.values').map((x) => [String(x.key), jsonValue(x.value, depth + 1)]));
  return undefined;
}
const jsonAttrs = (v: unknown) => list(v, 'attributes').map((a) => [String(a.key ?? ''), jsonValue(a.value)] as [string, unknown]);
const nano = (v: unknown) => { if ((typeof v === 'string' && /^\d{1,20}$/.test(v)) || (typeof v === 'number' && Number.isFinite(v) && v >= 0)) return BigInt(typeof v === 'number' ? Math.trunc(v) : v); return 0n; };
export function decodeJson(text: string): Decoded {
  let root: unknown; try { root = JSON.parse(text); } catch { throw new BadPayload('Isi permintaan bukan JSON yang sah'); }
  if (typeof root !== 'object' || !root || Array.isArray(root)) throw new BadPayload('Isi permintaan harus objek dengan resourceSpans'); const c = new Collector(), str = (v: unknown) => (typeof v === 'string' ? v : '');
  for (const rs of list((root as J).resourceSpans, 'resourceSpans')) {
    const base = c.resource(jsonAttrs((rs.resource as J | undefined)?.attributes));
    for (const ss of list(rs.scopeSpans, 'scopeSpans')) for (const s of list(ss.spans, 'spans')) {
      const ev = list(s.events, 'events').findLast((e) => e.name === 'exception'), st = (s.status ?? {}) as J;
      c.add({ trace: str(s.traceId).toLowerCase(), id: str(s.spanId).toLowerCase(), parent: str(s.parentSpanId).toLowerCase(), name: str(s.name), kind: Number(s.kind ?? 0), start: nano(s.startTimeUnixNano), end: nano(s.endTimeUnixNano), status: Number(st.code ?? 0), message: str(st.message), attrs: jsonAttrs(s.attributes), error: ev && exception(jsonAttrs(ev.attributes)) }, base);
    }
  }
  return c.done();
}

/* ---------- menjadi baris ---------- */
const clean = (v: unknown): Value | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) ? (v === 0 ? 0 : v) : undefined; if (v === undefined || v === null || v === '') return undefined;
  const s = typeof v === 'string' ? v : typeof v === 'boolean' ? String(v) : JSON.stringify(v); return s.replaceAll('\u0000', '').slice(0, LIMIT.text) || undefined;
};
class Collector {
  private readonly spans: Span[] = []; private rejected = 0; private reason = '';
  resource(attrs: [string, unknown][]) { const out: Record<string, Value> = {}; for (const [k, v] of attrs) if (!SKIP.test(k)) this.put(out, k, v); out.layanan ??= 'tanpa-nama'; return out; }
  private put(to: Record<string, Value>, key: string, v: unknown) { const k = Object.hasOwn(ALIAS, key) ? ALIAS[key] : OWN.has(key) || key.startsWith('#') || key === '__proto__' ? `atribut.${key}` : key, c = clean(v); if (!k || k.length > LIMIT.name || c === undefined || (!Object.hasOwn(to, k) && Object.keys(to).length >= LIMIT.attrs)) return; to[k] = c; }
  private refuse(why: string) { this.rejected++; this.reason ||= why; }
  add(r: Raw, base: Record<string, Value>) {
    if (this.spans.length >= LIMIT.spans) return this.refuse(`Paling banyak ${LIMIT.spans} rentang per kiriman`);
    if (!/^[0-9a-f]{32}$/.test(r.trace) || /^0+$/.test(r.trace)) return this.refuse('traceId harus 32 digit heksadesimal dan tidak nol');
    if (!/^[0-9a-f]{16}$/.test(r.id) || /^0+$/.test(r.id)) return this.refuse('spanId harus 16 digit heksadesimal dan tidak nol');
    if (r.parent && !/^[0-9a-f]{16}$/.test(r.parent)) return this.refuse('parentSpanId tidak sah');
    if (!r.start || r.end < r.start) return this.refuse('Waktu mulai atau selesai tidak sah');
    if (r.start / 1000n > 8_000_000_000_000_000n) return this.refuse('Waktu di luar jangkauan');
    const attrs: Record<string, Value> = { ...base }; for (const [k, v] of r.attrs) this.put(attrs, k, v);
    attrs.nama = clean(r.name) ?? 'tanpa-nama'; attrs.status = r.status === 2 ? 'galat' : 'ok'; if (KIND[r.kind]) attrs.jenis = KIND[r.kind]; const err = clean(r.error || r.message); if (err && r.status === 2) attrs.pesan = err;
    this.spans.push({ trace: r.trace, id: r.id, parent: /^0*$/.test(r.parent) ? '' : r.parent, start: Number(r.start / 1000n), duration: Number(r.end - r.start) / 1000, attrs });
  }
  done(): Decoded { return { spans: this.spans, rejected: this.rejected, reason: this.reason }; }
}

/** Balasan ExportTraceServiceResponse dalam protobuf. Kosong berarti semuanya diterima. */
export function protoReply(rejected: number, message: string) {
  if (!rejected) return new Uint8Array(0); const m = new TextEncoder().encode(message), v = (n: number) => { const o: number[] = []; while (n >= 128) { o.push((n % 128) | 128); n = Math.floor(n / 128); } o.push(n); return o; };
  const body = [8, ...v(rejected), 18, ...v(m.length), ...m]; return Uint8Array.from([10, ...v(body.length), ...body]);
}
