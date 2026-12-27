/** Telusur memantau dirinya sendiri. Jejaknya langsung masuk ke proyek publik, tanpa lewat jaringan. */
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import type { SpanExporter } from '@opentelemetry/sdk-trace-node';
import { decodeJson } from '../engine/otlp.ts';
import { PUBLIC_ID } from '../public.ts';
import type { Db, Sql } from './db.ts';
import type { Store } from './store.ts';
import type { Telemetry } from './telemetry.ts';

export function storeExporter(store: Store): SpanExporter {
  return {
    export(spans, done) {
      const body = JsonTraceSerializer.serializeRequest(spans)!;
      store.ingest(PUBLIC_ID, body, decodeJson(new TextDecoder().decode(body))).then(() => store.maintain(PUBLIC_ID)).then(() => done({ code: 0 }), (error: Error) => done({ code: 1, error }));
    },
    shutdown: async () => undefined,
  };
}
export function traced(db: Db, telemetry: Telemetry): Db {
  const wrap = (sql: Sql): Sql => ({ query: (text, params) => telemetry.query(text, () => sql.query(text, params)) });
  return { ...wrap(db), transaction: (work) => db.transaction((tx) => work(wrap(tx))), close: () => db.close() };
}
/**
 * Yang tidak dicatat: kiriman jejak dan pembacaan segmen, karena keduanya akan melahirkan jejak baru terus-menerus,
 * dan apa pun yang dilakukan orang di proyek pribadinya.
 */
export function watched(path: string) {
  if (path === '/api/v1/traces') return false;
  const m = /^\/api\/proyek\/([^/]+)\/([^/]+)/.exec(path); return !m || (m[1] === PUBLIC_ID && m[2] === 'isi');
}
