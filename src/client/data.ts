import { Database, type Execute, type Task } from '../engine/database.ts';
import type { Listed, Slo } from '../server/store.ts';
import type { Done, Job, Place } from './worker.ts';

/* ---------- kumpulan worker ---------- */
interface Waiting extends Job { done: (d: Done) => void }
/** Beberapa tugas berjalan bersamaan di satu worker, karena sebagian besar waktunya habis menunggu unduhan. */
const PER_LANE = 4;
class Lane {
  private queue: Waiting[] = []; private readonly busy = new Map<number, Waiting>(); private readonly w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  constructor() {
    this.w.onmessage = ({ data }: MessageEvent<Done>) => { const j = this.busy.get(data.id); this.busy.delete(data.id); j?.done(data); this.next(); };
    this.w.onerror = () => { const lost = [...this.busy.values()]; this.busy.clear(); for (const j of lost) j.done({ id: j.id, error: 'Worker berhenti mendadak', bytes: 0, requests: 0, started: 0, ended: 0 }); this.next(); };
  }
  push(j: Waiting) { this.queue.push(j); this.next(); }
  drop(jobs: readonly Waiting[]) { this.queue = this.queue.filter((q) => !jobs.includes(q)); }
  private next() { while (this.busy.size < PER_LANE && this.queue.length) { const j = this.queue.shift()!, { done, ...job } = j; void done; this.busy.set(j.id, j); this.w.postMessage(job); } }
}
let lanes: Lane[] | null = null, serial = 0;
/** Satu segmen selalu ke worker yang sama, supaya kolom yang sudah dibuka tidak diambil dan diurai lagi. */
const laneOf = (key: string) => { lanes ??= Array.from({ length: Math.min(6, Math.max(2, (navigator.hardwareConcurrency || 4) - 1)) }, () => new Lane()); let h = 0; for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0; return lanes[h % lanes.length]; };

/* ---------- jejak milik halaman ini sendiri ---------- */
export interface OwnSpan { trace: string; id: string; parent: string; name: string; start: number; end: number; attrs: Record<string, string | number>; bad: boolean }
export const own: OwnSpan[] = [];
const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');
const keep = (s: OwnSpan) => { own.push(s); if (own.length > 600) own.splice(0, own.length - 600); };

export function pool(places: Place[], signal?: AbortSignal): Execute {
  return async (_, idx, task: Task, sets, each) => {
    if (!idx.length) return; const root = { trace: hex(16), id: hex(8) }, start = performance.timeOrigin + performance.now(); let bad = false, fetched = 0;
    try {
      await new Promise<void>((ok, no) => {
        let left = idx.length; const jobs = idx.map((i): Waiting => ({ id: ++serial, place: places[i], task, sets, done: (d) => {
          if (d.started) keep({ ...root, id: hex(8), parent: root.id, name: 'pindai segmen', start: d.started, end: d.ended, bad: !!d.error, attrs: { segmen: places[i].key, baris: places[i].header.n, 'unduh.byte': d.bytes, 'unduh.permintaan': d.requests } }); fetched += d.bytes;
          if (signal?.aborted) return; if (d.error) { stop(); no(new Error(d.error)); return; } each(d.part); if (!--left) { signal?.removeEventListener('abort', cancel); ok(); }
        } }));
        const stop = () => { for (const l of lanes ?? []) l.drop(jobs); signal?.removeEventListener('abort', cancel); }, cancel = () => { stop(); no(new DOMException('dibatalkan', 'AbortError')); };
        if (signal?.aborted) { cancel(); return; } signal?.addEventListener('abort', cancel); for (const j of jobs) laneOf(j.place.key).push(j);
      });
    } catch (e) { bad = !(e instanceof DOMException); throw e; }
    finally { keep({ ...root, parent: '', name: `kueri ${task.k}`, start, end: performance.timeOrigin + performance.now(), bad, attrs: { segmen: idx.length, 'unduh.byte': fetched } }); }
  };
}

/* ---------- sumber data ---------- */
export interface Case { id: string; from: number; to: number; route: string; title: string }
export interface AlarmRow { slo: string; level: 'segera' | 'periksa'; from: number; to: number | null; peak: number }
export interface Source { kind: 'demo' | 'proyek'; id: string; name: string; from: number; to: number; zone: string | undefined; places: Place[]; cases: Case[]; slos: Slo[]; alarms: AlarmRow[] }
export const database = (s: Source, signal?: AbortSignal) => new Database(s.places.map((p) => p.header), pool(s.places, signal));

export async function api<T>(path: string, key = '', init: RequestInit = {}): Promise<T> {
  let r: Response; try { r = await fetch(`/api${path}`, { ...init, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers } }); } catch { throw new Error('Server tidak bisa dihubungi'); }
  if (!r.ok) throw new Error(((await r.json().catch(() => null)) as { message?: string } | null)?.message ?? `Server menjawab ${r.status}`); return (r.status === 204 ? undefined : await r.json()) as T;
}
export async function demo(): Promise<Source> {
  const r = await fetch('/demo/daftar.json'); if (!r.ok) throw new Error('Rekaman contoh gagal dimuat'); const d = (await r.json()) as { from: number; to: number; incidents: Case[]; segments: Listed[] };
  return { kind: 'demo', id: 'demo', name: 'Loket, penjual tiket (simulasi)', from: d.from, to: d.to, zone: 'Asia/Jakarta', cases: d.incidents, alarms: [], places: d.segments.map((s) => ({ ...s, url: `/demo/${s.key}.tls`, auth: '' })),
    slos: [{ id: 'a', name: 'Pesanan diterima', where: 'akar = true dan nama = "POST /pesanan"', bad: 'status = galat', target: .995 }, { id: 'b', name: 'Halaman acara terbuka', where: 'akar = true dan nama = "GET /acara/:id"', bad: 'status = galat', target: .995 }, { id: 'c', name: 'Pembayaran di bawah 2 detik', where: 'akar = true dan nama = "POST /pembayaran"', bad: 'status = galat atau durasi > 2s', target: .995 }] };
}
export async function project(id: string, key: string): Promise<Source> {
  const d = await api<{ name: string; segments: Listed[]; slos: Slo[]; alarms: AlarmRow[]; retention: number }>(`/proyek/${id}/isi`, key), now = Date.now() * 1000;
  return { kind: 'proyek', id, name: d.name, from: now - d.retention, to: now, zone: undefined, cases: [], slos: d.slos, alarms: d.alarms, places: d.segments.map((s) => ({ ...s, key: `${id}-${s.key}`, url: `/api/proyek/${id}/segmen/${s.key}`, auth: key })) };
}
/** Jejak kueri halaman ini dalam bentuk OTLP/JSON, untuk dikirim ke proyek pengguna sebagai data pertama. */
export function ownPayload() {
  const v = (x: string | number) => (typeof x === 'number' ? { intValue: String(Math.round(x)) } : { stringValue: x }), ns = (ms: number) => String(BigInt(Math.round(ms * 1000)) * 1000n), roots = new Set(own.filter((s) => !s.parent).map((s) => s.trace));
  return JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'telusur-web' } }] }, scopeSpans: [{ spans: own.filter((s) => roots.has(s.trace)).map((s) => ({ traceId: s.trace, spanId: s.id, ...(s.parent ? { parentSpanId: s.parent } : {}), name: s.name, kind: 1, startTimeUnixNano: ns(s.start), endTimeUnixNano: ns(s.end), status: { code: s.bad ? 2 : 0 }, attributes: Object.entries(s.attrs).map(([key, x]) => ({ key, value: v(x) })) })) }] }] });
}
