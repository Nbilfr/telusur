/** Menjalankan satu permintaan di atas banyak segmen, langsung di proses ini. Browser memakai pembagian yang sama lewat worker. */
import { both, traceParts, type Expr, type Query } from './language.ts';
import * as run from './run.ts';
import { mayContain, type Header, type Segment, type Span } from './segment.ts';

export type Task =
  | { k: 'ids'; where: Expr; range: run.Range } | { k: 'table'; query: Query; range: run.Range }
  | { k: 'series'; query: Query; agg: number; keys: string[]; range: run.Range; buckets: number }
  | { k: 'heat'; where: Expr | null; range: run.Range; cols: number }
  | { k: 'contrast'; where: Expr | null; pick: Expr | null; range: run.Range; box: run.Range; wide: string[] }
  | { k: 'hits'; where: Expr | null; range: run.Range; limit: number } | { k: 'trace'; id: string } | { k: 'map'; range: run.Range };

/** Bagian yang dikerjakan per segmen. */
export function work(s: Segment, t: Task, sets: run.TraceSets): Promise<unknown> {
  switch (t.k) {
    case 'ids': return run.traceIds(s, t.where, t.range, sets); case 'table': return run.tablePart(s, t.query, t.range, sets);
    case 'series': return run.seriesPart(s, t.query, t.agg, t.keys, t.range, t.buckets, sets); case 'heat': return run.heatPart(s, t.where, t.range, t.cols, sets);
    case 'contrast': return run.contrastPart(s, t.where, t.pick, t.range, t.box, sets, new Set(t.wide)); case 'hits': return run.hitsPart(s, t.where, t.range, t.limit, sets);
    case 'trace': return run.traceSpans(s, t.id); case 'map': return run.mapPart(s, t.range);
  }
}
export function needed(h: Header, t: Task) {
  switch (t.k) {
    case 'trace': return mayContain(h, t.id); case 'map': return run.relevant(h, null, t.range);
    // rasio() dan hitung(syarat) tetap butuh semua baris yang lolos syarat utama, jadi hanya syarat utama yang memangkas.
    case 'table': case 'series': return run.relevant(h, t.query.where, t.range); default: return run.relevant(h, t.where, t.range);
  }
}
/** Mengerjakan satu tugas pada daftar segmen dan mengirim tiap hasil sebagian begitu selesai. */
export type Execute = (segments: Header[], indexes: number[], task: Task, sets: string[][], each: (part: unknown) => void) => Promise<void>;
export interface Stats { segments: number; skipped: number; spans: number }

/** Atribut angka yang nilainya terlalu banyak untuk dibandingkan satu per satu. */
export const wideNumbers = (hs: Header[]) => [...new Set(hs.flatMap((h) => h.cols.filter((c) => c.type === 'n' && !c.values).map((c) => c.name)))];

export class Database {
  private readonly headers: Header[]; private readonly execute: Execute;
  constructor(headers: Header[], execute: Execute) { this.headers = headers; this.execute = execute; }
  private async each(task: Task, sets: string[][], fn: (part: unknown) => void): Promise<Stats> {
    const idx = this.headers.flatMap((h, i) => (needed(h, task) ? [i] : [])); await this.execute(this.headers, idx, task, sets, fn);
    return { segments: this.headers.length, skipped: this.headers.length - idx.length, spans: idx.reduce((n, i) => n + this.headers[i].n, 0) };
  }
  /** punya(...) dijawab lebih dulu, dari yang paling dalam. Jejaknya dicari di seluruh data karena rentangnya bisa terpisah segmen. */
  private async sets(q: { where: Expr | null; aggs?: Query['aggs'] }, range: run.Range) {
    const out: string[][] = [], pad = 3600e6;
    for (const where of traceParts(q)) { const inner = traceParts({ where }).length, ids = new Set<string>(); await this.each({ k: 'ids', where, range: { from: range.from - pad, to: range.to + pad } }, out.slice(out.length - inner), (p) => { for (const id of p as string[]) ids.add(id); }); out.push([...ids]); }
    return out;
  }
  async table(query: Query, range: run.Range, progress?: (t: run.Table) => void) {
    const sets = await this.sets(query, range), acc = run.emptyTable(); let last = performance.now();
    const stats = await this.each({ k: 'table', query, range }, sets, (p) => { run.mergeTable(acc, p as run.TablePart); if (progress && performance.now() - last > 120) { last = performance.now(); progress(run.finishTable(acc, query)); } });
    if (!query.by.length && !acc.groups.size) acc.groups.set('', run.nothing(query));
    return { ...run.finishTable(acc, query), stats };
  }
  async series(query: Query, agg: number, keys: string[], range: run.Range, buckets: number): Promise<(number | null)[][]> {
    const sets = await this.sets(query, range); let acc: run.SeriesPart | null = null;
    await this.each({ k: 'series', query, agg, keys, range, buckets }, sets, (p) => { acc = acc ? run.mergeSeries(acc, p as run.SeriesPart) : (p as run.SeriesPart); });
    return acc ? run.finishSeries(acc, query.aggs[agg]) : keys.map(() => Array<number | null>(buckets).fill(query.aggs[agg].fn === 'count' ? 0 : null));
  }
  async heat(where: Expr | null, range: run.Range, cols: number, progress?: (h: run.Heat) => void) {
    const sets = await this.sets({ where }, range), acc = run.emptyHeat(cols); let last = performance.now();
    const stats = await this.each({ k: 'heat', where, range, cols }, sets, (p) => { run.mergeHeat(acc, p as run.Heat); if (progress && performance.now() - last > 120) { last = performance.now(); progress(acc); } });
    return { ...acc, stats };
  }
  async contrast(where: Expr | null, pick: Expr | null, range: run.Range, box: run.Range, ignore?: ReadonlySet<string>) {
    const sets = await this.sets({ where: both(where, pick) }, range), acc = run.emptyContrast();
    await this.each({ k: 'contrast', where, pick, range, box, wide: wideNumbers(this.headers) }, sets, (p) => { run.mergeContrast(acc, p as run.ContrastPart); });
    return run.finishContrast(acc, ignore);
  }
  async hits(where: Expr | null, range: run.Range, limit = 50) {
    const sets = await this.sets({ where }, range); let acc: run.Hit[] = [];
    await this.each({ k: 'hits', where, range, limit }, sets, (p) => { acc = run.mergeHits(acc, p as run.Hit[], limit); }); return acc;
  }
  async trace(id: string): Promise<Span[]> { const all = new Map<string, Span>(); await this.each({ k: 'trace', id }, [], (p) => { for (const s of p as Span[]) all.set(s.id, s); }); return [...all.values()].sort((a, b) => a.start - b.start || b.duration - a.duration); }
  async map(range: run.Range) { const acc = run.emptyMap(); await this.each({ k: 'map', range }, [], (p) => { run.mergeMap(acc, p as run.MapPart); }); return run.finishMap(acc); }
}

/** Pelaksana di proses yang sama, paling banyak `parallel` segmen bersamaan. */
export const local = (segments: Segment[], parallel = 4): Execute => async (_, idx, task, sets, each) => {
  const s = sets.map((x) => new Set(x)); let i = 0;
  await Promise.all(Array.from({ length: Math.min(parallel, idx.length) }, async () => { while (i < idx.length) each(await work(segments[idx[i++]], task, s)); }));
};
