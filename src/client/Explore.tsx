import { useMemo, useState } from 'react';
import { both, parse, printQuery, type Expr, type Query } from '../engine/language.ts';
import { type Contrast, type Difference, type Heat, type Hit, type Range, type Row, type Table } from '../engine/run.ts';
import type { Stats } from '../engine/database.ts';
import { SITES } from '../public.ts';
import { database, type Source } from './data.ts';
import { bytes, clock, count, day, duration, percent, SERIES, ticks, value } from './format.ts';
import { cellFor, Heatmap, LEFT } from './Heatmap.tsx';
import { QueryBar } from './QueryBar.tsx';
import { useWidth, useWork, type Box, type Screen } from './state.ts';

const eq = (field: string, v: string | null, not = false): Expr => { const e: Expr = v === null ? { k: 'has', field } : { k: 'cmp', field, op: '=', value: v }; return (v === null) !== not ? { k: 'not', a: e } : e; };
const inBox = (b: Box): Expr => ({ k: 'and', a: { k: 'cmp', field: 'durasi', op: '>=', value: b.d0 }, b: { k: 'cmp', field: 'durasi', op: '<', value: b.d1 } });
/** Angka durasi di kueri yang akan dibaca orang dibulatkan ke tiga angka penting. */
const tidy = (b: Box): Box => ({ ...b, d0: +b.d0.toPrecision(3), d1: +b.d1.toPrecision(3) });
type HeatView = Heat & { stats: Stats };
const SERIES_MAX = 6, OBVIOUS = new Set(['akar']), SYMPTOMS = new Set(['status', 'pesan', 'http.kode']); // hasil permintaan, jadi bukan penyebab

export function Explore({ source, screen, range, go }: { source: Source; screen: Screen; range: Range; go: (p: Partial<Screen>) => void }) {
  const q = useMemo((): Query => { try { return parse(screen.q); } catch { return parse(''); } }, [screen.q]), [ref, width] = useWidth<HTMLDivElement>(), cell = cellFor(source.places.reduce((n, p) => n + p.header.n, 0)), cols = Math.max(20, Math.floor((width - LEFT) / cell)), where = q.where, { box } = screen, zone = source.zone, key = [source, screen.q, range.from, range.to];
  const heat = useWork<HeatView>(width ? async (s, p) => database(source, s).heat(where, range, cols, (h) => p({ ...h, stats: { segments: 0, skipped: 0, spans: 0 } })) : null, [...key, cols]);
  const table = useWork<Answer & { stats?: Stats; ms?: number }>(async (s, p) => { const t = performance.now(), r = await database(source, s).table(q, range, (v) => p({ ...v, q })); return { ...r, q, ms: performance.now() - t }; }, key);
  const contrast = useWork<Contrast>(box ? (s) => database(source, s).contrast(where, inBox(box), range, { from: box.t0, to: box.t1 }, OBVIOUS) : null, [...key, box]);
  const hits = useWork<Hit[]>((s) => database(source, s).hits(box ? both(where, inBox(box)) : where, box ? { from: Math.max(range.from, box.t0), to: Math.min(range.to, box.t1) } : range, 40), [...key, box]);
  const narrow = (e: Expr) => go({ q: printQuery({ ...q, where: both(q.where, e) }), box: null });
  const error = heat.error || table.error || contrast.error || hits.error;
  return <main className="explore">
    {source.kind === 'umum' && <Sites source={source} range={range} />}
    <QueryBar value={screen.q} places={source.places} onRun={(text) => go({ q: text, box: null })} />
    {error && <p className="alert" role="alert">{error}</p>}
    <div ref={ref} className="strip">
      <Heatmap heat={heat.value} range={range} width={width} box={box} zone={zone} busy={heat.busy} onBox={(b) => go({ box: b && tidy(b) })} />
      <div className="under">
        {box ? <p className="acts"><span>{clock(box.t0, zone)}–{clock(box.t1, zone)}, {duration(box.d0)} – {duration(box.d1)}</span><button onClick={() => go({ range: { from: Math.max(source.from, box.t0), to: Math.min(source.to, box.t1) }, box: null })}>Perbesar waktu</button><button onClick={() => narrow(inBox(box))}>Saring ke pilihan</button><button onClick={() => go({ box: null })}>Lepas</button></p> : <p className="lead">Seret di peta untuk memilih permintaan yang aneh. Telusur mencari apa yang membedakannya.</p>}
        <p className="key" aria-hidden="true"><i /> jarang ke sering <i className="r" /> banyak galat</p>
      </div>
    </div>
    <div className={`lower${box ? ' picked' : ''}`}>
      {box && <Differences c={contrast.value} busy={contrast.busy} onKeep={(d, v, not) => narrow(eq(d.field, v, not))} />}
      <Results q={q} t={table.value} busy={table.busy} source={source} range={range} keyed={key} onSort={(i) => go({ q: printQuery({ ...q, order: { i, desc: q.order.i === i ? !q.order.desc : true } }) })} onRow={(r) => { const e = table.value!.q.by.map((f, i) => eq(f, r.key[i])).reduce<Expr | null>(both, null); if (e) narrow(e); }} />
      <Slowest hits={hits.value} busy={hits.busy} zone={zone} picked={!!box} onOpen={(trace) => go({ trace })} />
    </div>
    <p className="cost" role="status">{table.busy ? 'Memindai…' : table.value?.stats ? `${count(table.value.matched)} dari ${count(table.value.scanned)} rentang cocok. ${table.value.stats.segments - table.value.stats.skipped} segmen dibaca, ${table.value.stats.skipped} dilewati, ${Math.round(table.value.ms!)} ms. Data tersimpan ${bytes(source.places.reduce((n, p) => n + p.header.cols.reduce((m, c) => m + c.len, 0), 0))}.` : ''}</p>
  </main>;
}

/** Situs yang dipantau, dengan jumlah permintaan dan waktu terakhirnya. Angkanya dihitung dari jejak yang sama dengan peta di bawahnya. */
function Sites({ source, range }: { source: Source; range: Range }) {
  const seen = useWork(async (s) => { const t = await database(source, s).table(parse('akar = true | hitung(), maks(waktu) oleh layanan'), range); return new Map(t.rows.map((r) => [r.key[0], { n: r.values[0] ?? 0, last: r.values[1] }])); }, [source, range.from, range.to]);
  return <section className="sites"><h1>Permintaan asli ke lima situs</h1><p className="lead">Buka GOR Cemara, Selisih, atau Sampai di tab lain, lalu kembali ke sini. Permintaan Anda muncul dalam beberapa detik. Punya aplikasi lain yang sudah online? <a href="/?lihat=sambungkan">Sambungkan di sini</a>.</p>
    <ul>{SITES.map((s) => { const v = seen.value?.get(s.service); return <li key={s.service}><a href={s.url} target="_blank" rel="noopener">{s.name}</a><span>{!seen.value ? ' ' : v ? `${count(v.n)} permintaan` : 'belum ada'}{v?.last ? <small>terakhir {day(v.last, source.zone)} {clock(v.last, source.zone)}</small> : <small>tercatat saat {s.when}</small>}</span></li>; })}</ul></section>;
}

function Differences({ c, busy, onKeep }: { c: Contrast | null; busy: boolean; onKeep: (d: Difference, v: string | null, not: boolean) => void }) {
  const [open, setOpen] = useState(''), name = (v: string | null) => v ?? 'tidak ada', causes = c?.found.filter((d) => !SYMPTOMS.has(d.field)) ?? [], symptoms = c?.found.filter((d) => SYMPTOMS.has(d.field)) ?? [];
  const item = (d: Difference) => <li key={d.field} className={open === d.field ? 'open' : ''}>
        <button className="head" aria-expanded={open === d.field} onClick={() => setOpen(open === d.field ? '' : d.field)}><span className="f">{d.field}</span><span className="v">{name(d.value)}</span><Bars a={d.inside} b={d.outside} /></button>
        {open === d.field && <div className="more"><p><button onClick={() => onKeep(d, d.value, false)}>Hanya {name(d.value)}</button><button onClick={() => onKeep(d, d.value, true)}>Tanpa {name(d.value)}</button></p><ul>{d.others.map((o) => <li key={String(o.value)}><span>{name(o.value)}</span><Bars a={o.inside} b={o.outside} /></li>)}</ul>{d.distinct > d.others.length && <p className="quiet">dan {count(d.distinct - d.others.length)} nilai lain</p>}</div>}
      </li>;
  return <section className="diff" aria-busy={busy}><h2>Yang membedakan pilihan</h2>
    {!c ? <p className="quiet">Membandingkan semua atribut…</p> : !c.inside ? <p className="quiet">Tidak ada rentang di dalam kotak. Geser atau perbesar pilihannya.</p> : <>
      <p className="quiet"><b className="in" />{count(c.inside)} dipilih <b className="out" />{count(c.outside)} lainnya</p>
      {!causes.length && <p>Tidak ada atribut yang jelas berbeda. Pilihan ini mirip dengan yang lain, atau penyebabnya belum tercatat sebagai atribut.</p>}
      <ol>{causes.slice(0, 9).map(item)}</ol>{symptoms.length > 0 && <><h3>Gejalanya</h3><ol>{symptoms.map(item)}</ol></>}</>}
  </section>;
}
const Bars = ({ a, b }: { a: number; b: number }) => <span className="bars"><i className="in" style={{ width: `${a * 100}%` }} /><i className="out" style={{ width: `${b * 100}%` }} /><em>{percent(a)}</em><em>{percent(b)}</em></span>;

/** Hasil lama tetap tampil selama kueri baru dihitung, jadi tiap hasil membawa kueri yang menghasilkannya. */
type Answer = Table & { q: Query };
function Results({ q, t, busy, source, range, keyed, onSort, onRow }: { q: Query; t: Answer | null; busy: boolean; source: Source; range: Range; keyed: unknown[]; onSort: (i: number) => void; onRow: (r: Row) => void }) {
  const [agg, setAgg] = useState(0), a = Math.min(agg, q.aggs.length - 1), top = t && t.q === q && !busy ? t.rows.slice(0, SERIES_MAX) : null, ids = top?.map((r) => r.id).join('\u0002');
  const lines = useWork(top?.length ? async (s) => ({ rows: top, agg: q.aggs[a], v: await database(source, s).series(q, a, top.map((r) => r.id), range, Math.min(72, Math.max(12, Math.round(t!.matched / 25)))) }) : null, [...keyed, a, ids]);
  return <section className="results" aria-busy={busy}><div className="title"><h2>Hasil</h2>{q.aggs.length > 1 && <label>Grafik <select value={a} onChange={(e) => setAgg(+e.target.value)}>{q.aggs.map((x, i) => <option key={i} value={i}>{x.label}</option>)}</select></label>}</div>
    {lines.value && <Lines {...lines.value} range={range} zone={source.zone} />}
    {t && <div className="scroll" tabIndex={0} role="region" aria-label="Tabel hasil"><table><thead><tr>{t.q.by.map((b) => <th key={b} scope="col">{b}</th>)}{t.q.aggs.map((x, i) => <th key={i} scope="col" className="n" aria-sort={t.q.order.i === i ? (t.q.order.desc ? 'descending' : 'ascending') : undefined}><button onClick={() => onSort(i)}>{x.label}{t.q.order.i === i ? (t.q.order.desc ? ' ↓' : ' ↑') : ''}</button></th>)}</tr></thead>
      <tbody>{t.rows.map((r, i) => <tr key={r.id}>{r.key.map((k, j) => <td key={j}>{j === 0 ? <button onClick={() => onRow(r)} title="Saring ke baris ini"><i style={{ background: i < SERIES_MAX ? SERIES[i] : 'transparent' }} />{k ?? 'tidak ada'}</button> : k ?? 'tidak ada'}</td>)}{r.values.map((v, j) => <td key={j} className={`n${t.q.aggs[j].fn === 'ratio' && (v ?? 0) > .05 ? ' err' : ''}`}>{value(t.q.aggs[j], v)}</td>)}</tr>)}</tbody></table>
      {!t.rows.length && !busy && <p className="quiet">Tidak ada rentang yang cocok dalam waktu ini.</p>}{t.groups > t.rows.length && <p className="quiet">{count(t.rows.length)} dari {count(t.groups)}{t.cut ? '+' : ''} kelompok. Tambahkan | batas 100 untuk melihat lebih banyak.</p>}</div>}
  </section>;
}
function Lines({ rows, agg, v, range, zone }: { rows: Row[]; agg: Query['aggs'][number]; v: (number | null)[][]; range: Range; zone?: string }) {
  const [ref, w] = useWidth<HTMLDivElement>(), [at, setAt] = useState<number | null>(null), H = 132, n = v[0]?.length ?? 1, max = Math.max(...v.flat().map((x) => x ?? 0), 1e-9), x = (i: number) => ((i + .5) / n) * w, y = (u: number) => H - 2 - (u / max) * (H - 18), t = (i: number) => range.from + (i / n) * (range.to - range.from);
  const path = (s: (number | null)[]) => { let d = '', pen = false; s.forEach((u, i) => { if (u === null) { pen = false; return; } const alone = !pen && (i + 1 >= s.length || s[i + 1] === null); d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)} ${y(u).toFixed(1)}${alone ? 'h.1' : ''}`; pen = true; }); return d; };
  return <div className="lines" ref={ref}><svg width={w} height={H + 18} role="img" aria-label={`${agg.label} dari waktu ke waktu`} onPointerMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setAt(Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - r.left) / w) * n)))); }} onPointerLeave={() => setAt(null)}>
    <line x1="0" x2={w} y1={H - 2} y2={H - 2} className="base" /><line x1="0" x2={w} y1={y(max)} y2={y(max)} className="grid" /><text x="0" y="11">{value(agg, max)}</text>
    {ticks(range.from, range.to, Math.max(2, Math.floor(w / 90)), zone).map((k, i, all) => { const p = ((k - range.from) / (range.to - range.from)) * w, long = range.to - range.from > 86400e6 * 1.01; return p < w - 34 && !(long && i && day(all[i - 1], zone) === day(k, zone)) ? <text key={k} x={p} y={H + 14}>{long ? day(k, zone) : clock(k, zone)}</text> : null; })}
    {[...v].map((_, i) => v.length - 1 - i).map((i) => <path key={i} d={path(v[i])} stroke={SERIES[i]} />)}{at !== null && <line x1={x(at)} x2={x(at)} y1="14" y2={H - 2} className="cross" />}
  </svg>{at !== null && <div className="tip" style={{ left: Math.max(0, Math.min(x(at) + 12, w - 230)), top: 14 }}><b>{clock(t(at), zone)}</b>{rows.map((r, i) => <span key={r.id}><i style={{ background: SERIES[i] }} />{r.key.map((k) => k ?? 'tidak ada').join(', ') || agg.label}<em>{value(agg, v[i][at])}</em></span>)}</div>}</div>;
}
function Slowest({ hits, busy, zone, picked, onOpen }: { hits: Hit[] | null; busy: boolean; zone?: string; picked: boolean; onOpen: (t: string) => void }) {
  const max = hits?.[0]?.duration ?? 1;
  return <section className="slow" aria-busy={busy}><h2>{picked ? 'Terlama di pilihan' : 'Terlama'}</h2><ul>{hits?.map((h) => <li key={h.trace + h.id}><button onClick={() => onOpen(h.trace)}><span className="bar" style={{ width: `${(h.duration / max) * 100}%` }} /><b>{duration(h.duration)}</b><span className="who">{h.name}<small>{h.service}</small></span><time>{day(h.start, zone)} {clock(h.start, zone, true)}</time>{h.bad && <em>galat</em>}</button></li>)}</ul>{hits && !hits.length && !busy && <p className="quiet">Tidak ada.</p>}</section>;
}

