import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { SpanKind, SpanStatusCode, trace, context } from '@opentelemetry/api';
import { OTLPTraceExporter as Json } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPTraceExporter as Proto } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BasicTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { random } from '../simulation/system.ts';
import { BadPayload, decodeJson, decodeProto, type Decoded } from '../src/engine/otlp.ts';

test('SDK OpenTelemetry resmi terbaca sama lewat JSON dan protobuf', async () => {
  const got: Record<string, Decoded[]> = { json: [], proto: [] }, raw: Uint8Array[] = [];
  const server = createServer(async (q, s) => { const c: Buffer[] = []; for await (const x of q) c.push(x as Buffer); const b = Buffer.concat(c); if (q.url === '/json') got.json.push(decodeJson(b.toString())); else { raw.push(b); got.proto.push(decodeProto(b)); } s.writeHead(200, { 'content-type': 'application/json' }).end('{}'); }); await new Promise<void>((r) => server.listen(0, r)); const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const provider = new BasicTracerProvider({ resource: resourceFromAttributes({ 'service.name': 'toko', 'service.version': '1.2.3', 'process.pid': 7 }), spanProcessors: [new SimpleSpanProcessor(new Json({ url: `${url}/json` })), new SimpleSpanProcessor(new Proto({ url: `${url}/proto` }))] }), tracer = provider.getTracer('uji');
  const root = tracer.startSpan('GET /barang', { kind: SpanKind.SERVER, startTime: [1_790_000_000, 123_456_789], attributes: { 'http.response.status_code': 500, negatif: -5, pecahan: .25, 'bénar': true, daftar: ['a', 'b'], waktu: 'jangan menimpa' } });
  const child = tracer.startSpan('SELECT', { kind: SpanKind.CLIENT, startTime: [1_790_000_000, 124_000_000] }, trace.setSpan(context.active(), root)); child.recordException(new TypeError('kolom hilang')); child.setStatus({ code: SpanStatusCode.ERROR }); child.end([1_790_000_000, 130_500_250]); root.end([1_790_000_001, 0]);
  await provider.shutdown(); server.close();
  const flat = (d: Decoded[]) => d.flatMap((x) => x.spans).sort((a, b) => a.start - b.start), a = flat(got.json), b = flat(got.proto); assert.deepEqual(a, b); assert.equal(a.length, 2);
  assert.deepEqual(a[0], { trace: root.spanContext().traceId, id: root.spanContext().spanId, parent: '', start: 1_790_000_000_123_456, duration: 876543.211, attrs: { layanan: 'toko', versi: '1.2.3', 'http.kode': 500, negatif: -5, pecahan: .25, 'bénar': 'true', daftar: '["a","b"]', 'atribut.waktu': 'jangan menimpa', nama: 'GET /barang', status: 'ok', jenis: 'server' } });
  assert.equal(a[1].parent, a[0].id); assert.equal(a[1].attrs.status, 'galat'); assert.equal(a[1].attrs.pesan, 'TypeError: kolom hilang');
  // Protobuf yang dirusak boleh ditolak atau terbaca sebagian, tapi tidak boleh melempar galat lain.
  const r = random(4); for (let i = 0; i < 4000; i++) { const x = Uint8Array.from(raw[i % raw.length]); for (let k = 0; k < 1 + r() * 4; k++) x[Math.floor(r() * x.length)] = Math.floor(r() * 256); try { decodeProto(x.subarray(0, r() < .3 ? Math.floor(r() * x.length) : x.length)); } catch (e) { assert.ok(e instanceof BadPayload, String(e)); } }
});
test('rentang yang tidak sah ditolak satu per satu, sisanya tetap diterima', () => {
  const ok = { traceId: 'AB'.repeat(16), spanId: 'cd'.repeat(8), name: 'x', startTimeUnixNano: '1000000', endTimeUnixNano: '3000000' }, wrap = (spans: unknown[]) => JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
  const d = decodeJson(wrap([ok, { ...ok, traceId: '0'.repeat(32) }, { ...ok, spanId: 'zz' }, { ...ok, endTimeUnixNano: '1' }, { ...ok, startTimeUnixNano: 'x' }, { ...ok, attributes: [{ key: '__proto__', value: { stringValue: 'p' } }, { key: 'n', value: { doubleValue: 'NaN' } }] }]));
  assert.equal(d.spans.length, 2); assert.equal(d.rejected, 4); assert.match(d.reason, /traceId/); assert.equal(d.spans[0].trace, 'ab'.repeat(16)); assert.equal(d.spans[1].attrs['atribut.__proto__'], 'p'); assert.ok(!('n' in d.spans[1].attrs));
  for (const bad of ['', '[]', '{"resourceSpans":5}', '{"resourceSpans":[null]}', wrap(['x'])]) assert.throws(() => decodeJson(bad), BadPayload);
});
