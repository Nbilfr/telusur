import { context } from '@opentelemetry/api';
import { Hono, type Context } from 'hono';
import { routePath } from 'hono/route';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { parse, QueryError } from '../engine/language.ts';
import { BadPayload, decodeJson, decodeProto, protoReply } from '../engine/otlp.ts';
import { PUBLIC_ID } from '../public.ts';
import type { Identify } from './identity.ts';
import { checkCondition, limitsOf, Refused, type Store } from './store.ts';
import type { Telemetry } from './telemetry.ts';
import { watched } from './watch.ts';

export interface Options { store: Store; clientIp: (c: Context) => string; salt: string; later: (work: Promise<unknown>) => void; identify?: Identify; telemetry?: Telemetry }
const MAX_BODY = 4_000_000, MAX_OPEN = 16_000_000, MAX_SLICE = 4_000_000;

/** Membuka gzip dengan batas, supaya kiriman kecil tidak bisa mengembang memenuhi memori. */
async function unzip(body: Uint8Array) {
  const out: Uint8Array[] = []; let n = 0;
  try { for await (const c of new Blob([body as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip')) as unknown as AsyncIterable<Uint8Array>) { n += c.length; if (n > MAX_OPEN) throw new Refused(413, 'Isi kiriman terlalu besar setelah dibuka'); out.push(c); } }
  catch (e) { if (e instanceof Refused) throw e; throw new BadPayload('Gzip rusak'); }
  const all = new Uint8Array(n); let at = 0; for (const c of out) { all.set(c, at); at += c.length; } return all;
}
const text = (max: number) => z.string().trim().min(1).max(max);
const Project = z.strictObject({ nama: text(60) }), NewSlo = z.strictObject({ nama: text(80), syarat: z.string().trim().max(500), gagal: text(500), target: z.number().min(0.5).max(0.9999) });
const Ask = z.strictObject({ kueri: z.string().max(2000), dari: z.number().int().positive(), sampai: z.number().int().positive() }).refine((x) => x.sampai > x.dari, 'sampai harus setelah dari');
async function read<T>(c: Context, schema: z.ZodType<T>) { let raw: unknown; try { raw = await c.req.json(); } catch { throw new Refused(400, 'Isi permintaan bukan JSON yang sah'); } const r = schema.safeParse(raw); if (!r.success) throw new Refused(400, `Isian tidak sah: ${r.error.issues[0].path.join('.') || 'isi'}`); return r.data; }
const bearer = (c: Context) => /^Bearer (\S{10,80})$/.exec(c.req.header('authorization') ?? '')?.[1] ?? '';

const identityToken = (c: Context) => /^Bearer ([\w-]{10,}\.[\w-]{20,3000}\.[\w-]{40,1000})$/.exec(c.req.header('authorization') ?? '')?.[1];

export function createApp({ store, clientIp, salt, later, identify, telemetry }: Options) {
  const app = new Hono<{ Variables: { project: string; name: string } }>(), who = (c: Context, what: string) => `${what}:${salt}:${clientIp(c)}`;
  if (telemetry) app.use('*', async (c, next) => {
    if (!watched(c.req.path)) return next(); const request = telemetry.start(c.req.method);
    try { await (request.context ? context.with(request.context, next) : next()); } finally { const route = routePath(c, -1); request.end(route.includes('*') ? undefined : route, c.res.status); }
  });
  app.use('*', bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ message: 'Isi permintaan terlalu besar' }, 413) }));
  app.use('/api/*', async (c, next) => { await next(); if (!c.res.headers.has('Cache-Control')) c.res.headers.set('Cache-Control', 'no-store'); });

  /* ---------- OpenTelemetry ---------- */
  // Pengirimnya bisa berupa halaman web di domain lain, jadi hanya jalur ini yang membuka CORS.
  const cors = (c: Context) => { c.header('Access-Control-Allow-Origin', '*'); c.header('Access-Control-Expose-Headers', 'Retry-After'); };
  app.options('/api/v1/traces', (c) => { cors(c); c.header('Access-Control-Allow-Methods', 'POST'); c.header('Access-Control-Allow-Headers', 'authorization, content-type, content-encoding'); c.header('Access-Control-Max-Age', '86400'); return c.body(null, 204); });
  app.post('/api/v1/traces', async (c) => {
    cors(c); const token = identityToken(c); let project: string, sender: string | null = null;
    if (token) { sender = (await identify?.(c.req.header('x-vercel-oidc-token'), token)) ?? null; if (!sender) throw new Refused(403, 'Identitas pengirim tidak dikenal'); project = PUBLIC_ID; } else project = await store.sender(bearer(c));
    await store.quota(`kirim:${project}`, 600, 60);
    const type = (c.req.header('content-type') ?? '').split(';')[0].trim(), proto = type === 'application/x-protobuf'; if (!proto && type !== 'application/json') return c.json({ message: 'Content-Type harus application/json atau application/x-protobuf' }, 415);
    let body: Uint8Array = new Uint8Array(await c.req.arrayBuffer()); const enc = c.req.header('content-encoding'); if (enc === 'gzip') body = await unzip(body); else if (enc && enc !== 'identity') return c.json({ message: 'Content-Encoding hanya mendukung gzip' }, 415);
    const decoded = proto ? decodeProto(body) : decodeJson(new TextDecoder().decode(body));
    // Nama layanan diambil dari token, bukan dari isi kirimannya.
    if (sender) for (const s of decoded.spans) s.attrs.layanan = sender;
    const r = await store.ingest(project, body, decoded);
    if (!r.repeated && r.accepted) later(store.maintain(project)); if (r.repeated) c.header('Telusur-Diulang', '1');
    if (proto) return c.body(protoReply(r.rejected, r.reason) as Uint8Array<ArrayBuffer>, 200, { 'Content-Type': 'application/x-protobuf' });
    return c.json(r.rejected ? { partialSuccess: { rejectedSpans: String(r.rejected), errorMessage: r.reason } } : {});
  });

  /* ---------- proyek ---------- */
  app.post('/api/proyek', async (c) => { const { nama } = await read(c, Project); await store.quota(who(c, 'proyek'), 5, 3600); return c.json(await store.create(nama), 201); });
  app.use('/api/proyek/:id/*', async (c, next) => { const id = c.req.param('id'); if (!/^[0-9a-f]{12}$/.test(id)) throw new Refused(403, 'Kunci tidak cocok dengan proyek ini'); await store.quota(who(c, 'buka'), 1200, 60); c.set('name', id === PUBLIC_ID && c.req.method === 'GET' ? await store.publicName() : await store.authorize(id, bearer(c))); c.set('project', id); await next(); });
  app.get('/api/proyek/:id/isi', async (c) => {
    const p = c.var.project, [segments, slos, alarms] = await Promise.all([store.list(p), store.slos(p), store.history(p)]), body = JSON.stringify({ name: c.var.name, segments, slos, alarms: alarms.map((a) => ({ ...a, from: new Date(a.from).getTime() * 1000, to: a.to && new Date(a.to).getTime() * 1000 })), retention: limitsOf(p).retention });
    const tag = `"${Buffer.from(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(body))).toString('base64url')}"`; c.header('ETag', tag); if (c.req.header('if-none-match')?.replace(/^W\//, '') === tag) return c.body(null, 304); return c.body(body, 200, { 'Content-Type': 'application/json' });
  });
  app.get('/api/proyek/:id/segmen/:key', async (c) => {
    const key = c.req.param('key'), m = /^bytes=(\d{1,10})-(\d{1,10})$/.exec(c.req.header('range') ?? ''); if (!/^\d{1,18}$/.test(key)) throw new Refused(404, 'Segmen sudah tidak ada'); if (!m || +m[2] < +m[1]) return c.json({ message: 'Header Range wajib ada, misalnya bytes=0-1023' }, 416);
    const from = +m[1], { bytes, size } = await store.slice(c.var.project, key, from, Math.min(+m[2] + 1, from + MAX_SLICE)); if (!bytes.length) { c.header('Content-Range', `bytes */${size}`); return c.body(null, 416); }
    return c.body(bytes as Uint8Array<ArrayBuffer>, 206, { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes ${from}-${from + bytes.length - 1}/${size}`, 'Cache-Control': 'private, max-age=86400, immutable' });
  });
  /** Kueri di server, untuk skrip dan alat lain. Aplikasi webnya menjalankan mesin yang sama di browser. */
  app.post('/api/proyek/:id/kueri', async (c) => { const a = await read(c, Ask), q = parse(a.kueri); await store.quota(`kueri:${c.var.project}`, 60, 60); const t = await (await store.open(c.var.project)).table(q, { from: a.dari, to: a.sampai }); return c.json({ kolom: [...q.by, ...q.aggs.map((x) => x.label)], baris: t.rows.map((r) => [...r.key, ...r.values]), cocok: t.matched, dibaca: t.scanned, segmen: t.stats.segments, dilewati: t.stats.skipped, terpotong: t.cut }); });
  app.post('/api/proyek/:id/janji', async (c) => { const s = await read(c, NewSlo); checkCondition(s.syarat, false); checkCondition(s.gagal, true); return c.json({ id: await store.addSlo(c.var.project, { name: s.nama, where: s.syarat, bad: s.gagal, target: s.target }) }, 201); });
  app.delete('/api/proyek/:id/janji/:slo', async (c) => { const id = c.req.param('slo'); if (!/^\d{1,18}$/.test(id)) throw new Refused(404, 'Janji itu tidak ada'); await store.dropSlo(c.var.project, id); return c.body(null, 204); });
  app.delete('/api/proyek/:id/hapus', async (c) => { await store.remove(c.var.project); return c.body(null, 204); });

  app.notFound((c) => c.json({ message: 'Alamat tidak ada' }, 404));
  app.onError((e, c) => {
    if (e instanceof Refused) { if (e.retry) c.header('Retry-After', String(e.retry)); return c.json({ message: e.message }, e.status); }
    if (e instanceof QueryError) return c.json({ message: e.message, dari: e.from, sampai: e.to }, 400); if (e instanceof BadPayload) return c.json({ message: e.message }, 400);
    console.error(e); return c.json({ message: 'Ada yang salah di server' }, 500);
  });
  return app;
}
