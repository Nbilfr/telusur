/** Server lokal: API ditambah berkas dist. Memakai DATABASE_URL bila ada, selain itu PostgreSQL di dalam proses. */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { createApp } from './app.ts';
import { embedded, migrate, postgres } from './db.ts';
import { Store } from './store.ts';

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.tls': 'application/octet-stream', '.webp': 'image/webp' };
const port = Number(process.env.PORT ?? 4400);
const db = process.env.DATABASE_URL ? await postgres(process.env.DATABASE_URL) : await embedded('.data');
await migrate(db);
const app = createApp({ store: new Store(db), clientIp: () => 'lokal', salt: 'lokal', later: (p) => { p.catch(console.error); } });

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${port}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      const r = await app.fetch(new Request(url, { method: req.method, headers: req.headers as Record<string, string>, body: chunks.length ? Buffer.concat(chunks) : undefined }));
      res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer())); return;
    }
    const path = normalize(url.pathname).replaceAll('\\', '/'), file = extname(path) ? path : '/index.html';
    if (path.includes('..')) { res.writeHead(400).end(); return; }
    const body = await readFile(join('dist', file)), range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (range) { const part = body.subarray(+range[1], +range[2] + 1); res.writeHead(206, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Content-Range': `bytes ${range[1]}-${+range[1] + part.length - 1}/${body.length}` }).end(part); return; }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') { res.writeHead(404).end('Tidak ada'); return; }
    console.error(e); res.writeHead(500).end();
  }
}).listen(port, () => console.log(`http://localhost:${port}`));
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => server.close(async () => { await db.close(); process.exit(0); }));
