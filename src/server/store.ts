/**
 * Penyimpanan segmen di PostgreSQL.
 *
 * Tiap kiriman langsung menjadi segmen kecil yang tidak pernah diubah. Segmen kecil lalu dirapikan menjadi segmen
 * besar di latar belakang. Yang digantikan tidak langsung dihapus: pembaca yang memegang daftar lama masih
 * bisa menyelesaikan kuerinya selama GRACE.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Database, local } from '../engine/database.ts';
import { both, parse } from '../engine/language.ts';
import type { Decoded } from '../engine/otlp.ts';
import { encodeSegment, readHeader, Segment, type Header, type Span } from '../engine/segment.ts';
import { alarms, RULES } from '../engine/slo.ts';
import { PUBLIC_ID } from '../public.ts';
import type { Db, Sql } from './db.ts';

export const LIMITS = { perDay: 200_000, retention: 3 * 86400e6, future: 600e6, slos: 10, merge: 40_000, fanIn: 32, grace: '10 minutes', idle: '30 days' };
/** Situs yang dipantau sepi pengunjung, jadi jejaknya disimpan lebih lama. Jatah hariannya lebih kecil karena siapa pun bisa memicunya. */
const PUBLIC = { perDay: 50_000, retention: 14 * 86400e6 };
export const limitsOf = (project: string) => (project === PUBLIC_ID ? PUBLIC : { perDay: LIMITS.perDay, retention: LIMITS.retention });
/** Isian yang boleh tampil untuk umum. Yang lain dibuang, walaupun pengirimnya dikenal. */
const PUBLIC_FIELDS = new Set(['layanan', 'lingkungan', 'nama', 'status', 'jenis', 'http.metode', 'http.rute', 'http.kode', 'db.system.name', 'db.operation.name', 'db.collection.name', 'error.type']);
export class Refused extends Error { readonly status: 400 | 403 | 404 | 409 | 413 | 429; readonly retry?: number; constructor(status: Refused['status'], message: string, retry?: number) { super(message); this.status = status; this.retry = retry; } }
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest();
const token = (prefix: string) => prefix + randomBytes(20).toString('base64url');
export interface Listed { key: string; base: number; header: Header }
interface SegmentRow { id: string; kepala: { base: number; header: Header }; baris: number }
export interface Slo { id: string; name: string; where: string; bad: string; target: number }

export class Store {
  readonly db: Db; private readonly now: () => number;
  constructor(db: Db, now = () => Date.now() * 1000) { this.db = db; this.now = now; }

  /** Jatah per jendela waktu. Menambah dan memeriksa dalam satu perintah supaya permintaan serentak tidak lolos bersama. */
  async quota(who: string, limit: number, seconds: number) {
    const [r] = await this.db.query<{ pakai: number; sisa: number }>(`insert into jatah values ($1, to_timestamp(floor(extract(epoch from now()) / $2::int) * $2::int), 1) on conflict (kunci, jendela) do update set pakai = jatah.pakai + 1 returning pakai, ceil(extract(epoch from jendela + make_interval(secs => $2::int) - now()))::int as sisa`, [sha(who), seconds]);
    if (r.pakai > limit) throw new Refused(429, 'Terlalu banyak permintaan, coba lagi nanti', Math.max(1, r.sisa));
  }

  async create(name: string) {
    const id = randomBytes(6).toString('hex'), send = token('tk_'), open = token('tb_');
    await this.db.query('insert into proyek (id, nama, kunci_kirim, kunci_buka) values ($1, $2, $3, $4)', [id, name, sha(send), sha(open)]); return { id, send, open };
  }
  async publicName() { const [p] = await this.db.query<{ nama: string }>('select nama from proyek where id = $1', [PUBLIC_ID]); if (!p) throw new Refused(404, 'Skema belum dipasang'); return p.nama; }
  async authorize(id: string, key: string) {
    const [p] = await this.db.query<{ nama: string; kunci_buka: Uint8Array }>('select nama, kunci_buka from proyek where id = $1', [id]);
    // Proyek yang tidak ada dan kunci yang salah dijawab sama, supaya id proyek tidak bisa ditebak-tebak.
    if (!timingSafeEqual(sha(key), p ? Buffer.from(p.kunci_buka) : Buffer.alloc(32)) || !p) throw new Refused(403, 'Kunci tidak cocok dengan proyek ini'); return p.nama;
  }
  async sender(key: string) { const [p] = await this.db.query<{ id: string }>('select id from proyek where kunci_kirim = $1', [sha(key)]); if (!p) throw new Refused(403, 'Kunci kirim tidak dikenal'); return p.id; }
  async remove(id: string) { await this.db.query('delete from proyek where id = $1', [id]); }

  /** Kiriman yang diulang klien (misalnya karena jawaban sebelumnya hilang di jaringan) dijawab sama dan tidak disimpan dua kali. */
  async ingest(project: string, body: Uint8Array, d: Decoded): Promise<{ accepted: number; rejected: number; reason: string; repeated: boolean }> {
    const { retention, perDay } = limitsOf(project), digest = sha(body), now = this.now(), fresh = (project === PUBLIC_ID ? d.spans.map((s) => ({ ...s, attrs: Object.fromEntries(Object.entries(s.attrs).filter(([k]) => PUBLIC_FIELDS.has(k))) })) : d.spans).filter((s) => s.start > now - retention && s.start < now + LIMITS.future), old = d.spans.length - fresh.length, rejected = d.rejected + old, reason = d.reason || (old ? `Waktu rentang di luar masa simpan ${retention / 86400e6} hari` : '');
    const packed = fresh.length ? await encodeSegment(fresh) : null;
    return this.db.transaction(async (tx) => {
      const first = await tx.query('insert into kiriman (proyek, sidik, diterima, ditolak, alasan) values ($1, $2, $3, $4, $5) on conflict do nothing returning 1', [project, digest, fresh.length, rejected, reason]);
      if (!first.length) { const [k] = await tx.query<{ diterima: number; ditolak: number; alasan: string }>('select diterima, ditolak, alasan from kiriman where proyek = $1 and sidik = $2', [project, digest]); return { accepted: k?.diterima ?? 0, rejected: k?.ditolak ?? 0, reason: k?.alasan ?? '', repeated: true }; }
      if (packed) {
        const [u] = await tx.query<{ baris: number }>('insert into pemakaian values ($1, current_date, $2) on conflict (proyek, hari) do update set baris = pemakaian.baris + excluded.baris returning baris', [project, fresh.length]);
        if (u.baris > perDay) throw new Refused(429, `Jatah ${perDay.toLocaleString('id-ID')} rentang per hari sudah habis`, 3600);
        await this.write(tx, project, packed);
      }
      return { accepted: fresh.length, rejected, reason, repeated: false };
    });
  }
  private async write(tx: Sql, project: string, { header, bytes }: { header: Header; bytes: Uint8Array }) { await tx.query('insert into segmen (proyek, kepala, awal, akhir, baris, ukuran, isi) values ($1, $2, $3, $4, $5, $6, $7)', [project, JSON.stringify({ base: readHeader(bytes).base, header }), Math.floor(header.t0), Math.ceil(header.t1), header.n, bytes.length, bytes]); }

  async list(project: string): Promise<Listed[]> { return (await this.db.query<SegmentRow>('select id::text, kepala, baris from segmen where proyek = $1 and diganti is null and akhir > $2 order by awal, id', [project, Math.floor(this.now() - limitsOf(project).retention)])).map((r) => ({ key: r.id, ...r.kepala })); }
  /** Potongan [from, to) dari sebuah segmen. Kolom isi disimpan tanpa kompresi supaya PostgreSQL hanya membaca halaman yang perlu. */
  async slice(project: string, key: string, from: number, to: number) {
    const [r] = await this.db.query<{ isi: Uint8Array; ukuran: number }>('select substring(isi from $3::int + 1 for $4::int) as isi, ukuran from segmen where id = $2::bigint and proyek = $1', [project, key, from, Math.max(0, to - from)]);
    if (!r) throw new Refused(404, 'Segmen sudah tidak ada'); return { bytes: new Uint8Array(r.isi), size: r.ukuran };
  }
  async open(project: string) { const list = await this.list(project), segs = list.map((l) => new Segment(l.key, l.header, async (a, b) => (await this.slice(project, l.key, l.base + a, l.base + b)).bytes)); return new Database(list.map((l) => l.header), local(segs, 3)); }

  /* ---------- merapikan ---------- */
  /** Menggabungkan segmen kecil. `skip locked` membuat beberapa perapih boleh jalan bersamaan tanpa mengambil segmen yang sama. */
  async compact(project: string): Promise<number> {
    return this.db.transaction(async (tx) => {
      const rows = await tx.query<{ id: string; baris: number; isi: Uint8Array }>('select id::text, baris, isi from segmen where proyek = $1 and diganti is null and baris < $2 order by awal, id limit $3 for update skip locked', [project, LIMITS.merge / 2, LIMITS.fanIn]);
      const take: typeof rows = []; let n = 0; for (const r of rows) { if (n + r.baris > LIMITS.merge) break; take.push(r); n += r.baris; } if (take.length < 2) return 0;
      const spans = new Map<string, Span>(); for (const r of take) { const b = new Uint8Array(r.isi), { header, base } = readHeader(b); for (const s of await new Segment(r.id, header, async (x, y) => b.subarray(base + x, base + y)).all()) spans.set(s.trace + s.id, s); }
      await this.write(tx, project, await encodeSegment([...spans.values()])); await tx.query('update segmen set diganti = now() where id = any($1::bigint[])', [take.map((r) => r.id)]); return take.length;
    });
  }
  /** Pekerjaan rutin setelah kiriman. Baris proyek dipakai sebagai giliran, jadi hanya satu proses yang mengerjakannya per interval. */
  async maintain(project: string) {
    const [turn] = await this.db.query<{ kecil: number }>(`update proyek set dirapikan = now() where id = $1 and dirapikan < now() - interval '20 seconds' returning (select count(*)::int from segmen where proyek = $1 and diganti is null and baris < $2) as kecil`, [project, LIMITS.merge / 2]);
    if (turn) {
      if (turn.kecil >= 8) for (let i = 0; i < 4 && (await this.compact(project)) === LIMITS.fanIn; i++);
      await this.db.query(`delete from segmen where proyek = $1 and (diganti < now() - $2::interval or akhir < $3)`, [project, LIMITS.grace, Math.floor(this.now() - limitsOf(project).retention)]);
      await this.db.query(`delete from kiriman where proyek = $1 and waktu < now() - interval '1 day'`, [project]); await this.db.query(`delete from jatah where jendela < now() - interval '1 day'`);
      await this.db.query(`delete from proyek p where p.id <> $2 and dibuat < now() - $1::interval and not exists (select 1 from pemakaian u where u.proyek = p.id and u.hari > current_date - $1::interval)`, [LIMITS.idle, PUBLIC_ID]);
    }
    const [judge] = await this.db.query(`update proyek set dinilai = now() where id = $1 and dinilai < now() - interval '30 seconds' returning 1 as x`, [project]); if (judge) await this.judge(project);
  }

  /* ---------- janji layanan ---------- */
  async slos(project: string): Promise<Slo[]> { return this.db.query<Slo>('select id::text, nama as name, syarat as "where", gagal as bad, target from janji where proyek = $1 order by id', [project]); }
  async addSlo(project: string, s: Omit<Slo, 'id'>) {
    return this.db.transaction(async (tx) => { await tx.query('select 1 from proyek where id = $1 for update', [project]); const [c] = await tx.query<{ n: number }>('select count(*)::int as n from janji where proyek = $1', [project]); if (c.n >= LIMITS.slos) throw new Refused(409, `Paling banyak ${LIMITS.slos} janji per proyek`); const [r] = await tx.query<{ id: string }>('insert into janji (proyek, nama, syarat, gagal, target) values ($1, $2, $3, $4, $5) returning id::text', [project, s.name, s.where, s.bad, s.target]); return r.id; });
  }
  async dropSlo(project: string, id: string) { if (!(await this.db.query('delete from janji where proyek = $1 and id = $2::bigint returning 1', [project, id])).length) throw new Refused(404, 'Janji itu tidak ada'); }
  async history(project: string) { return this.db.query<{ slo: string; level: string; from: string; to: string | null; peak: number }>('select a.janji::text as slo, a.tingkat as level, a.mulai as "from", a.selesai as "to", a.puncak as peak from alarm a join janji j on j.id = a.janji where j.proyek = $1 order by a.mulai desc limit 50', [project]); }
  /** Menilai semua janji pada menit terakhir yang sudah lengkap, lalu mencatat alarm yang baru menyala atau reda. */
  async judge(project: string) {
    const slos = await this.slos(project); if (!slos.length) return; const db = await this.open(project), minutes = 360, to = Math.floor(this.now() / 60e6) * 60e6, range = { from: to - minutes * 60e6, to };
    for (const s of slos) {
      const base = parse(s.where).where, bad = parse(s.bad).where, q = { ...parse('* | hitung(), hitung()'), where: base }; q.aggs[1] = { fn: 'count', where: bad!, label: 'gagal' };
      const [[total], [fail]] = await Promise.all([db.series(q, 0, [''], range, minutes), db.series(q, 1, [''], range, minutes)]), found = alarms(range.from, total.map((v) => v ?? 0), fail.map((v) => v ?? 0), s.target).alarms;
      for (const r of RULES) {
        const on = found.find((a) => a.level === r.name && a.to === null);
        if (on) await this.db.query('insert into alarm (janji, tingkat, mulai, puncak) values ($1::bigint, $2, to_timestamp($3::float8 / 1e6), $4) on conflict (janji, tingkat) where selesai is null do update set puncak = greatest(alarm.puncak, excluded.puncak)', [s.id, r.name, on.from, on.peak]);
        else await this.db.query('update alarm set selesai = greatest(mulai, to_timestamp($3::float8 / 1e6)) where janji = $1::bigint and tingkat = $2 and selesai is null', [s.id, r.name, to]);
      }
    }
  }
}
/** Syarat janji harus bisa dibaca dan memakai syarat saja, tanpa perhitungan. */
export function checkCondition(text: string, required: boolean) { const q = parse(text); if (required && !q.where) throw new Refused(400, 'Syarat gagal belum ditulis'); if (q.by.length || q.aggs.length !== 1 || q.aggs[0].label !== 'hitung()' || text.includes('|')) throw new Refused(400, 'Tulis syaratnya saja, tanpa perhitungan setelah |'); return both(q.where, null); }
