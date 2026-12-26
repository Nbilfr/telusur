import { waitUntil } from '@vercel/functions';
import { createApp } from '../src/server/app.ts';
import { postgres } from '../src/server/db.ts';
import { Store } from '../src/server/store.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL belum diisi');
const app = createApp({ store: new Store(await postgres(url)), clientIp: (c) => c.req.header('x-real-ip') ?? 'tidak-diketahui', salt: process.env.VERCEL_PROJECT_ID ?? 'telusur', later: (p) => waitUntil(p.catch((e) => console.error('pekerjaan latar gagal', e))) });
const handle = (r: Request) => app.fetch(r);
export { handle as GET, handle as POST, handle as DELETE, handle as OPTIONS };
