import { migrate, postgres } from './db.ts';
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL belum diisi');
const db = await postgres(process.env.DATABASE_URL);
await migrate(db); await db.close(); console.log('Skema siap');
