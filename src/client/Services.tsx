import { useMemo } from 'react';
import { printField, printValue } from '../engine/language.ts';
import type { Range, ServiceMap } from '../engine/run.ts';
import { database, type Source } from './data.ts';
import { count, duration, percent } from './format.ts';
import { useWork } from './state.ts';

const SEP = '\u0001', W = 196, H = 74, GX = 92, GY = 28, THIN = 18;
/**
 * Lapisan menurut jarak terjauh dari pintu masuk. Panggilan yang melompati lapisan diberi titik bantu di tiap lapisan
 * yang dilewati, supaya garisnya punya jalur sendiri dan tidak lewat di belakang layanan lain.
 */
function layout(m: ServiceMap) {
  const level = new Map(m.nodes.map((n) => [n.name, 0])); for (let i = 0; i < m.nodes.length; i++) { let moved = false; for (const e of m.edges) { const want = level.get(e.from)! + 1; if (want > level.get(e.to)! && want < m.nodes.length) { level.set(e.to, want); moved = true; } } if (!moved) break; }
  const deep = Math.max(...level.values()) + 1, layers: string[][] = Array.from({ length: deep }, () => []), links: [string, string][] = [], routes = new Map<string, string[]>(); for (const [n, l] of level) layers[l].push(n);
  for (const e of m.edges) { const a = level.get(e.from)!, b = level.get(e.to)!, via = [e.from]; for (let l = a + 1; l < b; l++) { const id = `\0${e.from}\0${e.to}\0${l}`; layers[l].push(id); via.push(id); } via.push(e.to); routes.set(e.from + SEP + e.to, via); for (let i = 1; i < via.length; i++) links.push([via[i - 1], via[i]]); }
  const tall = (n: string) => (n.startsWith('\0') ? THIN : H), y = new Map<string, number>(), place = () => { for (const c of layers) { let at = -(c.reduce((h, n) => h + tall(n) + GY, -GY)) / 2; for (const n of c) { y.set(n, at + tall(n) / 2); at += tall(n) + GY; } } }; place();
  const crossings = () => { let k = 0; for (let i = 0; i < links.length; i++) for (let j = i + 1; j < links.length; j++) { const [a, b] = links[i], [c, d] = links[j]; if (at(a) === at(c) && at(b) === at(d) && (y.get(a)! - y.get(c)!) * (y.get(b)! - y.get(d)!) < 0) k++; } return k; }, col = new Map(layers.flatMap((c, i) => c.map((n) => [n, i] as const))), at = (n: string) => col.get(n)!;
  let best = crossings(), keep = layers.map((c) => [...c]);
  for (let k = 0; k < 12 && best; k++) { for (const c of k % 2 ? [...layers].reverse() : layers) { const mean = new Map(c.map((n) => { const near = links.flatMap(([a, b]) => (a === n ? [y.get(b)!] : b === n ? [y.get(a)!] : [])); return [n, near.length ? near.reduce((a, b) => a + b, 0) / near.length : y.get(n)!]; })); c.sort((a, b) => mean.get(a)! - mean.get(b)! || (a < b ? -1 : 1)); place(); } const now = crossings(); if (now < best) { best = now; keep = layers.map((c) => [...c]); } }
  keep.forEach((c, i) => { layers[i] = c; }); place(); const h = Math.max(...layers.map((c) => c.reduce((s, n) => s + tall(n) + GY, -GY))), pos = (n: string) => ({ x: at(n) * (W + GX), y: y.get(n)! + h / 2 });
  const path = (from: string, to: string) => { const via = routes.get(from + SEP + to)!, start = pos(from); let x = start.x + W, py = start.y, d = `M${x} ${py}`; for (const n of via.slice(1)) { const p = pos(n), bend = Math.max(36, Math.abs(p.x - x) / 2); d += `C${x + bend} ${py} ${p.x - bend} ${p.y} ${p.x} ${p.y}`; x = p.x; py = p.y; if (n.startsWith('\0')) { x += W; d += `H${x}`; } } return d; };
  return { pos, path, w: deep * (W + GX) - GX, h };
}
export function Services({ source, range, onOpen }: { source: Source; range: Range; onOpen: (where: string) => void }) {
  const got = useWork((s) => database(source, s).map(range), [source, range.from, range.to]), m = got.value, l = useMemo(() => (m?.nodes.length ? layout(m) : null), [m]), max = Math.max(1, ...(m?.edges.map((e) => e.n) ?? [])), seconds = (range.to - range.from) / 1e6;
  const rate = (n: number) => { const v = n / seconds; return v >= 1 ? `${v.toFixed(1).replace('.', ',')}/dtk` : v * 60 >= 1 ? `${count(Math.round(v * 60))}/mnt` : `${count(n)}×`; }, by = (n: string) => `${printField('layanan')} = ${printValue(n)}`;
  return <main className="services"><h1>Layanan</h1><p className="lead">{m && !m.edges.length ? 'Belum ada layanan yang memanggil layanan lain dalam waktu ini, jadi tiap layanan berdiri sendiri.' : 'Disusun dari jejak, bukan dari konfigurasi. Garis tebal berarti ramai, garis merah berarti lebih dari 1% panggilannya gagal.'}</p>{got.error && <p className="alert" role="alert">{got.error}</p>}{!m && <p className="quiet">Menyusun peta…</p>}{m && !l && <p className="quiet">Belum ada rentang dalam waktu ini.</p>}
    {m && l && !m.edges.length && <div className="scroll alone" tabIndex={0} role="region" aria-label="Tabel layanan"><table><thead><tr><th scope="col">layanan</th><th scope="col" className="n">permintaan</th><th scope="col" className="n">p95</th><th scope="col" className="n">galat</th></tr></thead><tbody>{[...m.nodes].sort((a, b) => b.n - a.n).map((n) => <tr key={n.name}><td><button onClick={() => onOpen(by(n.name))}>{n.name}</button></td><td className="n">{count(n.n)}</td><td className="n">{duration(n.p95)}</td><td className={`n${n.bad / n.n > .01 ? ' err' : ''}`}>{percent(n.bad / n.n)}</td></tr>)}</tbody></table></div>}
    {m && l && m.edges.length > 0 && <><div className="map" tabIndex={0} role="region" aria-label="Peta layanan" aria-busy={got.busy}><svg width={l.w + 4} height={l.h + 4} viewBox={`-2 -2 ${l.w + 4} ${l.h + 4}`}>
      {m.edges.map((e) => <path key={e.from + SEP + e.to} className={e.bad / e.n > .01 ? 'bad' : ''} strokeWidth={1.2 + 6 * Math.sqrt(e.n / max)} d={l.path(e.from, e.to)}><title>{`${e.from} ke ${e.to}: ${rate(e.n)}, p95 ${duration(e.p95)}, galat ${percent(e.bad / e.n)}`}</title></path>)}
      {m.nodes.map((n) => { const p = l.pos(n.name); return <foreignObject key={n.name} x={p.x} y={p.y - H / 2} width={W} height={H}><button className={n.bad / n.n > .01 ? 'bad' : ''} onClick={() => onOpen(by(n.name))}><b>{n.name}</b><span>{rate(n.n)}</span><span>p95 {duration(n.p95)}</span><span className="e">galat {percent(n.bad / n.n)}</span></button></foreignObject>; })}</svg></div>
      <div className="scroll" tabIndex={0} role="region" aria-label="Tabel panggilan"><table><thead><tr><th scope="col">dari</th><th scope="col">ke</th><th scope="col" className="n">panggilan</th><th scope="col" className="n">p95</th><th scope="col" className="n">galat</th></tr></thead><tbody>{[...m.edges].sort((a, b) => b.n - a.n).map((e) => <tr key={e.from + e.to}><td>{e.from}</td><td>{e.to}</td><td className="n">{count(e.n)}</td><td className="n">{duration(e.p95)}</td><td className={`n${e.bad / e.n > .01 ? ' err' : ''}`}>{percent(e.bad / e.n)}</td></tr>)}</tbody></table></div>
      {m.loose > 0 && <p className="quiet">{count(m.loose)} rentang belum tersambung karena induknya tiba di kiriman lain. Biasanya hilang setelah segmen dirapikan.</p>}</>}
  </main>;
}
