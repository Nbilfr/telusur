import { SCHEMA } from './schema.ts';

export interface Sql { query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]> }
export interface Db extends Sql { transaction<T>(work: (tx: Sql) => Promise<T>): Promise<T>; close(): Promise<void> }

export async function postgres(url: string): Promise<Db> {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 4, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 8_000 });
  // Koneksi menganggur yang diputus server tidak boleh mematikan proses.
  pool.on('error', (e) => console.error('koneksi menganggur terputus', e.message));
  const wrap = (c: { query: (t: string, p?: unknown[]) => Promise<{ rows: unknown[] }> }): Sql => ({ query: async (t, p) => (await c.query(t, p)).rows as never });
  return {
    ...wrap(pool),
    async transaction(work) {
      const client = await pool.connect();
      try { await client.query('begin'); const r = await work(wrap(client)); await client.query('commit'); client.release(); return r; }
      catch (e) { await client.query('rollback').then(() => client.release(), (bad) => client.release(bad)); throw e; }
    },
    close: () => pool.end(),
  };
}

/** PostgreSQL di dalam proses, untuk pengembangan dan tes. */
export async function embedded(dir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const lite = new PGlite(dir);
  return {
    query: async (t, p) => (await lite.query(t, p as never[])).rows as never,
    transaction: (work) => lite.transaction((tx) => work({ query: async (t, p) => (await tx.query(t, p as never[])).rows as never })) as never,
    close: () => lite.close(),
  };
}

export async function migrate(db: Db) {
  for (const s of SCHEMA.split(';').map((q) => q.trim()).filter(Boolean)) await db.query(s);
}
