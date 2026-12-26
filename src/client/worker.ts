import { work, type Task } from '../engine/database.ts';
import { Segment, type Header } from '../engine/segment.ts';

export interface Place { key: string; url: string; base: number; auth: string; header: Header }
export interface Job { id: number; place: Place; task: Task; sets: string[][] }
export interface Done { id: number; part?: unknown; error?: string; bytes: number; requests: number; started: number; ended: number }

const open = new Map<string, Segment>();
// Yang sudah diunduh tapi belum dilaporkan. Tugas di sini tumpang tindih, jadi laporannya per balasan, bukan per tugas.
let bytes = 0, requests = 0;
async function range(p: Place, from: number, to: number) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(p.url, { headers: { Range: `bytes=${p.base + from}-${p.base + to - 1}`, ...(p.auth ? { Authorization: `Bearer ${p.auth}` } : {}) } }); if (!r.ok) throw Object.assign(new Error(r.status === 404 ? 'Segmen sudah dirapikan, muat ulang daftarnya' : `Segmen gagal diambil (${r.status})`), { final: r.status < 500 && r.status !== 429 });
      const b = new Uint8Array(await r.arrayBuffer()); requests++; bytes += b.length;
      // Server yang mengabaikan Range mengirim seluruh berkas; ambil bagiannya sendiri.
      return r.status === 200 ? b.subarray(p.base + from, p.base + to) : b;
    } catch (e) { if (attempt >= 2 || (e as { final?: boolean }).final) throw e; await new Promise((r) => setTimeout(r, 300 * 3 ** attempt)); }
  }
}
self.onmessage = async ({ data }: MessageEvent<Job>) => {
  const { id, place, task, sets } = data, started = performance.timeOrigin + performance.now(), reply = (d: Partial<Done>) => { self.postMessage({ id, bytes, requests, started, ended: performance.timeOrigin + performance.now(), ...d }); bytes = 0; requests = 0; };
  try { let s = open.get(place.key); if (!s) open.set(place.key, s = new Segment(place.key, place.header, (a, b) => range(place, a, b))); reply({ part: await work(s, task, sets.map((x) => new Set(x))) }); }
  catch (e) { reply({ error: e instanceof Error ? e.message : String(e) }); }
};
