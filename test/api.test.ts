import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { createApp } from '../src/server/app.ts';
import { embedded, migrate, postgres, type Db } from '../src/server/db.ts';
import { LIMITS, Store } from '../src/server/store.ts';

let db: Db, store: Store, app: ReturnType<typeof createApp>; const jobs: Promise<unknown>[] = []; let clock = Date.now() * 1000, ip = 0;
before(async () => { db = process.env.TEST_DATABASE_URL ? await postgres(process.env.TEST_DATABASE_URL) : await embedded(); await migrate(db); await migrate(db); store = new Store(db, () => clock); app = createApp({ store, clientIp: () => `ip${ip}`, salt: randomBytes(4).toString('hex'), later: (p) => { jobs.push(p); } }); });
after(async () => { await Promise.allSettled(jobs); await db.close(); });
const hex = (n: number) => randomBytes(n).toString('hex'), settle = () => Promise.all(jobs.splice(0));
const req = (path: string, key = '', init: RequestInit = {}) => app.request(`/api${path}`, { ...init, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json', ...init.headers } });
const make = async () => { ip++; const r = await req('/proyek', '', { method: 'POST', body: '{"nama":"Uji"}' }); assert.equal(r.status, 201); return (await r.json()) as { id: string; send: string; open: string }; };
const payload = (n: number, { bad = 0, ago = 60e6, trace = '' } = {}) => JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'toko' } }] }, scopeSpans: [{ spans: Array.from({ length: n }, (_, i) => ({ traceId: trace || hex(16), spanId: hex(8), name: 'GET /', kind: 2, startTimeUnixNano: String((BigInt(Math.floor(clock - ago)) + BigInt(i)) * 1000n), endTimeUnixNano: String((BigInt(Math.floor(clock - ago)) + BigInt(i) + 5000n) * 1000n), status: { code: i < bad ? 2 : 0 } })) }] }] });
const send = (key: string, body: string | Uint8Array, headers: Record<string, string> = {}) => req('/v1/traces', key, { method: 'POST', body: body as BodyInit, headers });
const count = async (p: { id: string; open: string }, q = '* | hitung()') => ((await (await req(`/proyek/${p.id}/kueri`, p.open, { method: 'POST', body: JSON.stringify({ kueri: q, dari: 1, sampai: Math.floor(clock + 1e9) }) })).json()) as { baris: number[][] }).baris;

test('kirim, daftar, baca sebagian, lalu kueri di server', async () => {
  const p = await make(), r = await send(p.send, gzipSync(payload(30, { bad: 6 })), { 'content-encoding': 'gzip' }); assert.equal(r.status, 200); assert.deepEqual(await r.json(), {}); await settle();
  assert.deepEqual(await count(p, '* | hitung(), rasio(status = galat) oleh layanan'), [['toko', 30, .2]]);
  const isi = await req(`/proyek/${p.id}/isi`, p.open), body = (await isi.json()) as { name: string; segments: { key: string; base: number }[] }; assert.equal(body.name, 'Uji'); assert.equal((await req(`/proyek/${p.id}/isi`, p.open, { headers: { 'if-none-match': isi.headers.get('etag')! } })).status, 304);
  const s = await req(`/proyek/${p.id}/segmen/${body.segments[0].key}`, p.open, { headers: { range: 'bytes=0-3' } }); assert.equal(s.status, 206); assert.equal(await s.text(), 'TLS1'); assert.match(s.headers.get('content-range')!, /^bytes 0-3\/\d+$/);
  assert.equal((await req(`/proyek/${p.id}/segmen/${body.segments[0].key}`, p.open)).status, 416); assert.equal((await req(`/proyek/${p.id}/segmen/${body.segments[0].key}`, p.open, { headers: { range: 'bytes=99999999-999999999' } })).status, 416);
});
test('kunci dan proyek terpisah satu sama lain', async () => {
  const a = await make(), b = await make(); await send(a.send, payload(3)); await settle(); const seg = ((await (await req(`/proyek/${a.id}/isi`, a.open)).json()) as { segments: { key: string }[] }).segments[0].key;
  for (const [path, key] of [[`/proyek/${a.id}/isi`, b.open], [`/proyek/${a.id}/isi`, a.send], [`/proyek/${a.id}/isi`, ''], [`/proyek/ffffffffffff/isi`, a.open], ['/proyek/x/isi', a.open]]) assert.equal((await req(path, key)).status, 403);
  assert.equal((await req(`/proyek/${b.id}/segmen/${seg}`, b.open, { headers: { range: 'bytes=0-3' } })).status, 404); assert.equal((await send(a.open, payload(1))).status, 403);
  const rows = await db.query<Record<string, unknown>>('select * from proyek where id = $1', [a.id]); assert.ok(!JSON.stringify(rows).includes(a.open) && !JSON.stringify(rows).includes(a.send));
});
test('kiriman ulang tidak tersimpan dua kali, juga saat serentak', async () => {
  const p = await make(), body = payload(10), rs = await Promise.all(Array.from({ length: 12 }, () => send(p.send, body))); assert.ok(rs.every((r) => r.status === 200)); assert.equal(rs.filter((r) => !r.headers.has('telusur-diulang')).length, 1); await settle(); assert.deepEqual(await count(p), [[10]]);
});
test('rentang terlalu lama ditolak sebagian dan dilaporkan', async () => { const p = await make(), r = await send(p.send, payload(4, { ago: LIMITS.retention + 1e9 })); assert.deepEqual(await r.json(), { partialSuccess: { rejectedSpans: '4', errorMessage: 'Waktu rentang di luar masa simpan 3 hari' } }); });
test('perapian serentak tidak menghilangkan atau menggandakan data, dan pembaca lama tetap bisa selesai', async () => {
  const p = await make(), trace = hex(16); await Promise.all(Array.from({ length: 40 }, (_, i) => send(p.send, payload(5, { trace, bad: i % 2 })))); await settle();
  const before = await store.list(p.id), old = await store.open(p.id); let done = false; const readers = (async () => { while (!done) assert.deepEqual(await count(p), [[200]]); })();
  const sender = Promise.all(Array.from({ length: 5 }, () => store.compact(p.id))); await sender; done = true; await readers; for (let i = 0; i < 5; i++) await store.compact(p.id);
  const after = await store.list(p.id); assert.equal(after.length, 1, `${before.length} menjadi ${after.length}`); assert.deepEqual(await count(p), [[200]]); assert.equal((await old.trace(trace)).length, 200); assert.equal((await (await store.open(p.id)).trace(trace)).length, 200);
  await db.query("update segmen set diganti = now() - interval '1 hour' where proyek = $1 and diganti is not null", [p.id]); await db.query("update proyek set dirapikan = 'epoch' where id = $1", [p.id]); await store.maintain(p.id); assert.equal((await db.query('select 1 from segmen where proyek = $1', [p.id])).length, 1);
});
test('jatah harian dan jatah permintaan', async () => {
  const p = await make(); await db.query('insert into pemakaian values ($1, current_date, $2)', [p.id, LIMITS.perDay - 5]); const r = await send(p.send, payload(6)); assert.equal(r.status, 429); assert.ok(Number(r.headers.get('retry-after')) > 0); assert.equal((await send(p.send, payload(5))).status, 200); await settle(); assert.deepEqual(await count(p), [[5]]);
  ip = 5000; const codes = []; for (let i = 0; i < 6; i++) codes.push((await req('/proyek', '', { method: 'POST', body: '{"nama":"x"}' })).status); assert.deepEqual(codes, [201, 201, 201, 201, 201, 429]);
});
test('janji layanan: alarm menyala, tercatat sekali, lalu reda', async () => {
  const p = await make(), add = (b: object) => req(`/proyek/${p.id}/janji`, p.open, { method: 'POST', body: JSON.stringify(b) }); assert.equal((await add({ nama: 'Buka', syarat: 'akar = true', gagal: 'status = galat', target: .99 })).status, 201);
  for (const [bad, re] of [[{ nama: 'x', syarat: '', gagal: 'a = ', target: .9 }, /Nilainya/], [{ nama: 'x', syarat: '* | hitung()', gagal: 'a = 1', target: .9 }, /syaratnya saja/], [{ nama: 'x', syarat: '', gagal: '', target: .9 }, /gagal/], [{ nama: 'x', syarat: '', gagal: 'a = 1', target: 2 }, /target/]] as const) { const r = await add(bad); assert.equal(r.status, 400); assert.match(((await r.json()) as { message: string }).message, re); }
  await send(p.send, payload(100, { bad: 60, ago: 120e6 })); await settle(); await store.judge(p.id); await Promise.all([store.judge(p.id), store.judge(p.id)]); const on = await store.history(p.id); assert.deepEqual(on.map((a) => a.level).sort(), ['periksa', 'segera']); assert.ok(on.every((a) => !a.to && a.peak > 14));
  clock += 40 * 60e6; await send(p.send, payload(200, { ago: 120e6 })); await settle(); await store.judge(p.id); assert.ok((await store.history(p.id)).every((a) => a.to)); assert.equal((await store.history(p.id)).length, 2);
});
test('permintaan yang salah ditolak dengan jelas', async () => {
  const p = await make(); assert.equal((await send(p.send, 'x')).status, 400); assert.equal((await send(p.send, 'x', { 'content-type': 'text/plain' })).status, 415); assert.equal((await send(p.send, 'bukan gzip', { 'content-encoding': 'gzip' })).status, 400); assert.equal((await send(p.send, new Uint8Array([255, 255]), { 'content-type': 'application/x-protobuf' })).status, 400);
  assert.equal((await send(p.send, gzipSync(Buffer.alloc(20_000_000)), { 'content-encoding': 'gzip' })).status, 413); assert.equal((await send(p.send, 'x'.repeat(4_100_000))).status, 413); assert.equal((await req('/tidak-ada')).status, 404);
  const o = await req('/v1/traces', '', { method: 'OPTIONS' }); assert.equal(o.status, 204); assert.equal(o.headers.get('access-control-allow-origin'), '*'); assert.equal((await req(`/proyek/${p.id}/isi`, p.open)).headers.get('access-control-allow-origin'), null);
  assert.equal((await req(`/proyek/${p.id}/hapus`, p.open, { method: 'DELETE' })).status, 204); assert.equal((await send(p.send, payload(1))).status, 403);
});
