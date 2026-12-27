import { waitUntil } from '@vercel/functions';
import { createApp } from '../src/server/app.ts';
import { postgres } from '../src/server/db.ts';
import { vercelIdentity } from '../src/server/identity.ts';
import { Store } from '../src/server/store.ts';
import { createTelemetry } from '../src/server/telemetry.ts';
import { storeExporter, traced } from '../src/server/watch.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL belum diisi');
const db = await postgres(url), telemetry = createTelemetry({ service: 'telusur', exporter: storeExporter(new Store(db)) });
const app = createApp({ store: new Store(traced(db, telemetry)), telemetry, identify: vercelIdentity(process.env.VERCEL_PROJECT_ID), clientIp: (c) => c.req.header('x-real-ip') ?? 'tidak-diketahui', salt: process.env.VERCEL_PROJECT_ID ?? 'telusur', later: (p) => waitUntil(p.catch((e) => console.error('pekerjaan latar gagal', e))) });
const handle = (r: Request) => app.fetch(r);
export { handle as GET, handle as POST, handle as DELETE, handle as OPTIONS };
