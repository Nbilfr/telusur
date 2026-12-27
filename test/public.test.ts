import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { createApp } from '../src/server/app.ts';
import { embedded, migrate, type Db } from '../src/server/db.ts';
import { vercelIdentity } from '../src/server/identity.ts';
import { limitsOf, Store } from '../src/server/store.ts';
import { createTelemetry, type Telemetry } from '../src/server/telemetry.ts';
import { storeExporter, traced } from '../src/server/watch.ts';
import { PUBLIC_ID } from '../src/public.ts';

let db: Db, store: Store, app: ReturnType<typeof createApp>, telemetry: Telemetry, key: CryptoKey, stranger: CryptoKey, own: string; const jobs: Promise<unknown>[] = [];
const sign = (claims: Record<string, unknown> = {}, by = key, exp = '1h') => { const c = { owner: 'akun', owner_id: 'team_1', project: 'gor-cemara', project_id: 'prj_gor', environment: 'production', iss: 'https://oidc.vercel.com/akun', aud: 'https://vercel.com/akun', sub: 'x', ...claims }; return new SignJWT(c).setProtectedHeader({ alg: 'RS256', kid: 'uji' }).setIssuedAt().setExpirationTime(exp).sign(by); };
before(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true }); key = pair.privateKey; stranger = (await generateKeyPair('RS256')).privateKey;
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'uji', alg: 'RS256' }] });
  db = await embedded(); await migrate(db); await migrate(db); store = new Store(db); telemetry = createTelemetry({ service: 'telusur', exporter: storeExporter(store) });
  own = await sign({ project: 'telusur', project_id: 'prj_telusur' });
  app = createApp({ store: new Store(traced(db, telemetry)), telemetry, clientIp: () => '203.0.113.9', salt: 'x', later: (p) => { jobs.push(p); }, identify: vercelIdentity('prj_telusur', keys) });
});
after(async () => { await Promise.allSettled(jobs); await db.close(); });
const payload = (attributes: object[] = [], id = 'cd') => JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'mengaku-lain' } }] }, scopeSpans: [{ spans: [{ traceId: 'ab'.repeat(16), spanId: id.repeat(8), name: 'GET /api/schedule', kind: 2, startTimeUnixNano: String(BigInt(Date.now() - 1000) * 1000000n), endTimeUnixNano: String(BigInt(Date.now()) * 1000000n), status: { code: 2, message: 'pesan rahasia' }, attributes }] }] }] });
const send = (token: string, body = payload(), mine: string | null = own) => app.request('/api/v1/traces', { method: 'POST', body, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(mine && { 'x-vercel-oidc-token': mine }) } });
const spans = async () => (await store.open(PUBLIC_ID)).trace('ab'.repeat(16));
const stored = async () => (await db.query<{ n: number }>('select coalesce(sum(baris), 0)::int as n from segmen where proyek = $1 and diganti is null', [PUBLIC_ID]))[0].n;

test('server dari akun yang sama dikenali dari token Vercel, tanpa kunci', async () => {
  assert.equal((await send(await sign(), payload([{ key: 'http.route', value: { stringValue: '/api/schedule' } }, { key: 'client.address', value: { stringValue: '198.51.100.7' } }, { key: 'url.full', value: { stringValue: 'https://x/?hp=0812' } }]))).status, 200);
  const [s] = await spans(); assert.equal(s.attrs.layanan, 'gor-cemara', 'nama layanan dari token'); assert.equal(s.attrs['http.rute'], '/api/schedule');
  assert.ok(!/198\.51|0812|rahasia|mengaku/.test(JSON.stringify(s)), JSON.stringify(s));
});
test('token yang bukan dari akun ini ditolak', async () => {
  const before = await stored(), bad: [string, string, string | null][] = [
    ['akun lain', await sign({ owner: 'lain', owner_id: 'team_2', iss: 'https://oidc.vercel.com/lain', aud: 'https://vercel.com/lain' }), own], ['pratinjau', await sign({ environment: 'preview' }), own], ['tanda tangan lain', await sign({}, stranger), own],
    ['kedaluwarsa', await sign({}, key, '-1h'), own], ['audiens lain', await sign({ aud: 'https://contoh.id' }), own], ['penerbit lain', await sign({ iss: 'https://contoh.id' }), own], ['server tanpa token', await sign(), null],
    // Penyerang yang bisa mengisi header token server tetap tidak bisa memakai tokennya sendiri di dua tempat.
    ['token server milik proyek lain', await sign({ owner_id: 'team_2' }), await sign({ owner_id: 'team_2', project_id: 'prj_penyerang' })],
  ];
  for (const [what, token, mine] of bad) assert.equal((await send(token, payload([], 'ee'), mine)).status, 403, what); assert.equal(await stored(), before);
});
test('halaman depan bisa dibaca tanpa kunci, tapi tidak bisa diubah siapa pun', async () => {
  const r = await app.request(`/api/proyek/${PUBLIC_ID}/isi`), body = await r.json() as { name: string; segments: { key: string }[]; slos: { id: string }[]; retention: number };
  assert.equal(r.status, 200); assert.equal(body.slos.length, 2, 'migrasi dua kali tidak menggandakan janji'); assert.equal(body.retention, limitsOf(PUBLIC_ID).retention);
  assert.ok(!/tk_|tb_|kunci/.test(JSON.stringify(body))); assert.equal((await app.request(`/api/proyek/${PUBLIC_ID}/segmen/${body.segments[0].key}`, { headers: { range: 'bytes=0-3' } })).status, 206);
  for (const [path, method, data] of [['hapus', 'DELETE', null], [`janji/${body.slos[0].id}`, 'DELETE', null], ['janji', 'POST', '{"nama":"x","syarat":"","gagal":"status = galat","target":0.9}'], ['kueri', 'POST', '{"kueri":"*","dari":1,"sampai":2}']] as const)
    for (const k of ['', 'x'.repeat(30)]) assert.equal((await app.request(`/api/proyek/${PUBLIC_ID}/${path}`, { method, body: data, headers: k ? { authorization: `Bearer ${k}` } : {} })).status, 403, path);
});
test('Telusur mencatat dirinya, tanpa jejak yang melahirkan jejak', async () => {
  await telemetry.flush(); const start = await stored(); await app.request(`/api/proyek/${PUBLIC_ID}/isi`); await telemetry.flush(); const once = await stored(); assert.ok(once > start);
  const list = await store.list(PUBLIC_ID); for (const l of list) await app.request(`/api/proyek/${PUBLIC_ID}/segmen/${l.key}`, { headers: { range: 'bytes=0-3' } }); await send(await sign(), payload([], 'aa')); await Promise.allSettled(jobs); await telemetry.flush();
  await app.request('/api/proyek/0123456789ab/isi'); await telemetry.flush(); await telemetry.flush(); assert.equal(await stored(), once + 1, 'hanya rentang dari kiriman');
});
test('proyek publik tidak ikut terhapus saat sepi', async () => {
  await db.query("update proyek set dibuat = now() - interval '90 days', dirapikan = 'epoch' where id = $1", [PUBLIC_ID]); await db.query("update pemakaian set hari = current_date - 80 where proyek = $1", [PUBLIC_ID]);
  await db.query("insert into proyek (id, nama, kunci_kirim, kunci_buka, dibuat) values ('aaaaaaaaaaaa', 'lama', '\\x01', '\\x02', now() - interval '90 days')"); await store.maintain(PUBLIC_ID);
  assert.deepEqual((await db.query<{ id: string }>('select id from proyek')).map((p) => p.id), [PUBLIC_ID]);
});
