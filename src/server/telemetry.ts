/**
 * Mencatat tiap permintaan ke server ini sebagai jejak OpenTelemetry.
 *
 * Yang dikirim hanya metode, pola rute, kode jawaban, lama kerja, dan nama kueri ("SELECT bookings"). Alamat asli, IP, isi
 * permintaan, isi SQL, parameter, dan pesan galat tidak ikut, karena jejaknya tampil di halaman yang bisa dibuka siapa saja.
 *
 * Tanpa tujuan, semua fungsi di sini hanya meneruskan pekerjaannya.
 */
import { context, SpanKind, SpanStatusCode, trace, type Attributes, type Context } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, NodeTracerProvider, type ReadableSpan, type Span, type SpanExporter, type SpanProcessor } from '@opentelemetry/sdk-trace-node';
import { waitUntil } from '@vercel/functions';
import { getVercelOidcToken } from '@vercel/oidc';

export interface RequestTrace {
  /** Konteks tempat permintaan harus berjalan supaya kuerinya tercatat di jejak yang sama. */
  context: Context | null;
  end(route: string | undefined, status: number): void;
}
export interface Telemetry {
  start(method: string): RequestTrace;
  query<T>(sql: string, run: () => Promise<T>): Promise<T>;
  flush(): Promise<void>;
}
export interface TelemetryOptions {
  service: string;
  /** Situs resmi proyek ini dan Telusur yang memantaunya. Salinan yang dipasang orang lain punya alamat berbeda, jadi tidak ikut mengirim. */
  home?: { site: string; telusur: string };
  exporter?: SpanExporter;
  env?: NodeJS.ProcessEnv;
}

const SCOPE = 'permintaan', MAX_WAIT = 10_000;
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const OFF: Telemetry = { start: () => ({ context: null, end: () => undefined }), query: (_, run) => run(), flush: async () => undefined };

/** Nama kueri dari kata kerja dan tabelnya. Isi SQL tidak pernah dikembalikan. */
export function describeQuery(sql: string): { operation: string; table?: string } {
  let text = sql.toLowerCase().replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*/g, ' ');
  // `from` di dalam kurung bisa milik extract(epoch from ...) atau subkueri, jadi hanya kerangka terluar yang dibaca.
  for (let before = ''; before !== text;) { before = text; text = text.replace(/\([^()]*\)/g, ' '); }
  if (/^\s*with\b/.test(text)) text = text.replace(/^[^]*?\b(?=(?:select|insert|update|delete)\b)/, '');
  const operation = /^\s*(select|insert|update|delete|lock|call|alter|create|drop)\b/.exec(text)?.[1] ?? 'query';
  const table = (operation === 'update' ? /^\s*update\s+(?:only\s+)?"?([a-z_][a-z0-9_]*)/ : operation === 'lock' ? /^\s*lock\s+table\s+"?([a-z_][a-z0-9_]*)/ : /\b(?:from|into)\s+"?([a-z_][a-z0-9_]*)/).exec(text)?.[1];
  return { operation: operation.toUpperCase(), ...(table && { table }) };
}

const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
/** Menyusun ulang rentang dari isian yang diizinkan saja, termasuk namanya. */
function publicSpan(span: ReadableSpan): ReadableSpan {
  const a = span.attributes, attributes: Attributes = {};
  let name: string;
  if (span.kind === SpanKind.SERVER) {
    const raw = text(a['http.request.method']) ?? text(a['http.method']) ?? '', method = METHODS.has(raw) ? raw : '_OTHER';
    const route = text(a['http.route']), status = Number(a['http.response.status_code'] ?? a['http.status_code']);
    name = `${method} ${route ?? 'rute tidak dikenal'}`;
    attributes['http.request.method'] = method;
    if (route) attributes['http.route'] = route;
    if (Number.isInteger(status)) attributes['http.response.status_code'] = status;
  } else {
    const operation = text(a['db.operation.name']) ?? 'QUERY', table = text(a['db.collection.name']);
    name = table ? `${operation} ${table}` : operation;
    attributes['db.system.name'] = 'postgresql'; attributes['db.operation.name'] = operation;
    if (table) attributes['db.collection.name'] = table;
    if (text(a['error.type'])) attributes['error.type'] = a['error.type'];
  }
  return {
    name, kind: span.kind, attributes, status: { code: span.status.code }, events: [], links: [],
    spanContext: () => span.spanContext(), parentSpanContext: span.parentSpanContext,
    startTime: span.startTime, endTime: span.endTime, duration: span.duration, ended: span.ended,
    resource: span.resource, instrumentationScope: { name: SCOPE },
    droppedAttributesCount: 0, droppedEventsCount: 0, droppedLinksCount: 0,
  };
}

/** Tujuan yang mati atau menolak hanya menghasilkan satu baris log, tidak pernah menggagalkan permintaan. */
class PublicExporter implements SpanExporter {
  private readonly target: SpanExporter; private readonly sending = new Set<Promise<void>>();
  constructor(target: SpanExporter) { this.target = target; }
  export(spans: ReadableSpan[], done: Parameters<SpanExporter['export']>[1]) {
    const sent = new Promise<void>((resolve) => {
      this.target.export(spans.map(publicSpan), (result) => { if (result.error) console.warn('Jejak tidak terkirim:', result.error.message); done(result); resolve(); });
    });
    this.sending.add(sent); void sent.then(() => this.sending.delete(sent));
  }
  /** BatchSpanProcessor hanya menunggu antreannya sendiri, bukan kiriman yang sudah berangkat. */
  async settle() { await Promise.all(this.sending); }
  shutdown() { return this.target.shutdown(); }
  async forceFlush() { await this.target.forceFlush?.(); }
}

/** Permintaan yang masih berjalan, dicari lewat id jejaknya. Kuerinya ditahan sampai permintaannya selesai, supaya satu jejak berangkat utuh. */
class Requests implements SpanProcessor {
  private readonly open = new Map<string, { span: Span; queries: ReadableSpan[]; finish: () => void }>();
  private readonly batch: BatchSpanProcessor; private readonly exporter: PublicExporter; private readonly begin: () => void;
  constructor(exporter: SpanExporter, begin: () => void) { this.exporter = new PublicExporter(exporter); this.batch = new BatchSpanProcessor(this.exporter, { exportTimeoutMillis: 4000, scheduledDelayMillis: 5000 }); this.begin = begin; }
  find(id: string | undefined) { return id ? this.open.get(id)?.span : undefined; }
  onStart(span: Span, parent: Context) {
    this.batch.onStart(span, parent); if (span.kind !== SpanKind.SERVER || span.parentSpanContext) return;
    this.begin(); const id = span.spanContext().traceId;
    // Fungsi serverless dibekukan setelah menjawab. Janji ini didaftarkan di awal, selagi konteks permintaannya pasti ada, dan selesai setelah jejaknya terkirim.
    waitUntil(new Promise<void>((resolve) => {
      const timer = setTimeout(() => { this.open.delete(id); resolve(); }, MAX_WAIT); timer.unref();
      this.open.set(id, { span, queries: [], finish: () => { this.open.delete(id); this.batch.forceFlush().catch(() => undefined).finally(() => { clearTimeout(timer); resolve(); }); } });
    }));
  }
  onEnd(span: ReadableSpan) {
    const request = this.open.get(span.spanContext().traceId); if (!request) return;
    if (request.span.spanContext().spanId !== span.spanContext().spanId) { if (span.instrumentationScope.name === SCOPE) request.queries.push(span); return; }
    // Next.js juga membuat rentang untuk permintaan tanpa rute, misalnya berkas statis. Itu tidak disimpan.
    if (span.attributes['next.span_type'] === undefined || text(span.attributes['http.route'])) for (const s of [...request.queries, span]) this.batch.onEnd(s);
    request.finish();
  }
  async forceFlush() { await this.batch.forceFlush(); await this.exporter.settle(); }
  shutdown() { return this.batch.shutdown(); }
}

export function createTelemetry({ service, home, exporter, env = process.env }: TelemetryOptions): Telemetry {
  let token: Promise<string> | undefined, begin = () => { /* hanya perlu untuk token */ };
  if (!exporter && env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) exporter = new OTLPTraceExporter({ timeoutMillis: 3000 });
  else if (!exporter && home && env.VERCEL_ENV === 'production' && env.VERCEL_PROJECT_PRODUCTION_URL === home.site) {
    // Vercel memberi tiap permintaan token identitas yang berumur pendek, jadi tidak ada kunci yang perlu disimpan.
    begin = () => { token = getVercelOidcToken(); token.catch(() => undefined); };
    exporter = new OTLPTraceExporter({ url: home.telusur, timeoutMillis: 3000, headers: async () => ({ authorization: `Bearer ${await token}` }) });
  }
  if (!exporter) return OFF;

  const requests = new Requests(exporter, begin);
  const provider = new NodeTracerProvider({ resource: resourceFromAttributes({ 'service.name': service, 'deployment.environment.name': env.VERCEL_ENV ?? env.NODE_ENV ?? 'development' }), spanProcessors: [requests] });
  // Tanpa propagator: id jejak yang dikirim pengunjung tidak dipakai.
  provider.register({ propagator: null });
  const tracer = provider.getTracer(SCOPE);
  return {
    start(method) {
      const span = tracer.startSpan(method, { kind: SpanKind.SERVER, root: true, attributes: { 'http.request.method': method } }), active = trace.setSpan(context.active(), span);
      return { context: active, end(route, status) {
        span.setAttributes({ 'http.response.status_code': status, ...(route && { 'http.route': route }) });
        if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
      } };
    },
    async query(sql, run) {
      // Kueri di luar permintaan yang tercatat, misalnya saat menyimpan jejak itu sendiri, tidak menghasilkan jejak baru.
      const request = requests.find(trace.getActiveSpan()?.spanContext().traceId); if (!request) return run();
      const { operation, table } = describeQuery(sql);
      const span = tracer.startSpan(operation, { kind: SpanKind.CLIENT, attributes: { 'db.operation.name': operation, ...(table && { 'db.collection.name': table }) } }, trace.setSpan(context.active(), request));
      try { return await run(); }
      catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        span.setAttribute('error.type', typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'error'); span.setStatus({ code: SpanStatusCode.ERROR }); throw error;
      } finally { span.end(); }
    },
    flush: () => provider.forceFlush(),
  };
}
