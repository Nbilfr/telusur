/** Penulis dan pembaca byte untuk format segmen. */
export class Writer {
  private buf = new Uint8Array(1024);
  private at = 0;
  private grow(n: number) { if (this.at + n <= this.buf.length) return; const b = new Uint8Array(Math.max(this.buf.length * 2, this.at + n)); b.set(this.buf); this.buf = b; }
  byte(v: number) { this.grow(1); this.buf[this.at++] = v; }
  bytes(b: Uint8Array) { this.grow(b.length); this.buf.set(b, this.at); this.at += b.length; }
  /** Bilangan bulat sampai 2^53. Memakai pembagian karena operator bit JavaScript hanya 32 bit. */
  varint(v: number) { this.grow(8); while (v >= 128) { this.buf[this.at++] = (v % 128) + 128; v = Math.floor(v / 128); } this.buf[this.at++] = v; }
  zigzag(v: number) { this.varint(v < 0 ? -2 * v - 1 : 2 * v); }
  f64(v: number) { this.grow(8); new DataView(this.buf.buffer).setFloat64(this.at, v, true); this.at += 8; }
  text(s: string) { const b = utf8.encode(s); this.varint(b.length); this.bytes(b); }
  done() { return this.buf.slice(0, this.at); }
}
const utf8 = new TextEncoder(), utf8d = new TextDecoder();

export class Reader {
  at = 0;
  private readonly buf: Uint8Array; private readonly view: DataView;
  constructor(buf: Uint8Array) { this.buf = buf; this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength); }
  private need(n: number) { if (this.at + n > this.buf.length) throw new Error('Data segmen terpotong'); }
  byte() { this.need(1); return this.buf[this.at++]; }
  bytes(n: number) { this.need(n); const b = this.buf.subarray(this.at, this.at + n); this.at += n; return b; }
  varint() { let v = 0, m = 1; for (let i = 0; i < 8; i++) { const b = this.byte(); v += (b & 127) * m; if (b < 128) return v; m *= 128; } throw new Error('Bilangan segmen terlalu panjang'); }
  zigzag() { const v = this.varint(); return v % 2 ? -(v + 1) / 2 : v / 2; }
  f64() { this.need(8); const v = this.view.getFloat64(this.at, true); this.at += 8; return v; }
  text() { return utf8d.decode(this.bytes(this.varint())); }
}

/** Kode kamus dikemas rapat dengan lebar bit sesedikit mungkin. */
export function pack(codes: ArrayLike<number>, width: number) {
  const out = new Uint8Array(Math.ceil((codes.length * width) / 8)); let bit = 0;
  for (let i = 0; i < codes.length; i++) { let v = codes[i], left = width; while (left > 0) { const o = bit & 7, take = Math.min(8 - o, left); out[bit >> 3] |= (v & ((1 << take) - 1)) << o; v >>>= take; bit += take; left -= take; } }
  return out;
}
export function unpack(b: Uint8Array, n: number, width: number) {
  if (b.length < Math.ceil((n * width) / 8)) throw new Error('Data segmen terpotong');
  const out = width <= 16 ? new Uint16Array(n) : new Uint32Array(n); let bit = 0;
  for (let i = 0; i < n; i++) { let v = 0, got = 0; while (got < width) { const o = bit & 7, take = Math.min(8 - o, width - got); v |= ((b[bit >> 3] >> o) & ((1 << take) - 1)) << got; got += take; bit += take; } out[i] = v >>> 0; }
  return out;
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
export function crc32(b: Uint8Array) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

const pump = async (b: Uint8Array, t: CompressionStream | DecompressionStream) => new Uint8Array(await new Response(new Blob([b as BlobPart]).stream().pipeThrough(t as unknown as ReadableWritablePair<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>)).arrayBuffer());
export const deflate = (b: Uint8Array) => pump(b, new CompressionStream('deflate-raw'));
export const inflate = (b: Uint8Array) => pump(b, new DecompressionStream('deflate-raw'));

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
export const toHex = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i++) s += HEX[b[i]]; return s; };
export const fromHex = (s: string) => { const b = new Uint8Array(s.length / 2); for (let i = 0; i < b.length; i++) b[i] = parseInt(s.substr(i * 2, 2), 16); return b; };

/** cyrb53: sidik 53 bit yang sama di browser dan server. */
export function hash53(s: string) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909); b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return [a >>> 0, b >>> 0] as const;
}
