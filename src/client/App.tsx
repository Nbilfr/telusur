import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Range } from '../engine/run.ts';
import { Connect } from './Connect.tsx';
import { load as open, type Source } from './data.ts';
import { Explore } from './Explore.tsx';
import { clock, reach } from './format.ts';
import { Promises } from './Promises.tsx';
import { Services } from './Services.tsx';
import { DEFAULT_QUERY, useScreen, type View } from './state.ts';
import { TraceView } from './TraceView.tsx';

const TABS: [View, string][] = [['telusuri', 'Telusuri'], ['layanan', 'Layanan'], ['janji', 'Janji'], ['sambungkan', 'Sambungkan']], LAST = [[15, '15 menit'], [60, '1 jam'], [360, '6 jam'], [1440, '24 jam'], [4320, '3 hari'], [10080, '7 hari'], [20160, '14 hari']] as const;
const address = () => { const id = /^\/p\/([0-9a-f]{12})$/.exec(location.pathname)?.[1] ?? ''; return { id, key: id ? decodeURIComponent(location.hash.slice(1)) : '' }; };
export function App() {
  const [where, setWhere] = useState(address), [source, setSource] = useState<Source | null>(null), [error, setError] = useState(''), [s, go] = useScreen();
  const load = useCallback(async (quiet = false) => { try { const n = await open(where.id, where.key); setError(''); setSource((o) => { const same = o && o.id === n.id && o.places.length === n.places.length && o.places.every((p, i) => p.key === n.places[i].key) && JSON.stringify([o.slos, o.alarms]) === JSON.stringify([n.slos, n.alarms]); return same ? o : n; }); } catch (e) { if (!quiet) setError((e as Error).message); } }, [where]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { const h = () => { const a = address(); setWhere((o) => (o.id === a.id && o.key === a.key ? o : a)); }; addEventListener('popstate', h); addEventListener('hashchange', h); return () => { removeEventListener('popstate', h); removeEventListener('hashchange', h); }; }, []);
  useEffect(() => { if (where.id) { const t = setInterval(() => { if (!document.hidden) void load(true); }, 5000); return () => clearInterval(t); }
    // Halaman depan tidak memeriksa terus-menerus, supaya databasenya bisa tidur. Sekali setelah kunjungan ini sendiri tercatat, lalu setiap kali tabnya dibuka lagi.
    const again = () => { if (!document.hidden) void load(true); }, t = setTimeout(again, 4000); let late = 0; const back = () => { again(); clearTimeout(late); late = window.setTimeout(again, 4000); };
    document.addEventListener('visibilitychange', back); return () => { clearTimeout(t); clearTimeout(late); document.removeEventListener('visibilitychange', back); };
  }, [where, load]);
  const last = s.last ?? (where.id ? 360 : source ? reach(source.places.map((p) => p.header.t0), source.to, LAST.map(([m]) => m), 4320) : 4320), keep = source ? (source.to - source.from) / 60e6 : 0;
  const range = useMemo((): Range => { if (s.range) return s.range; if (!source) return { from: 0, to: 1 }; return { from: source.to - last * 60e6, to: source.to }; }, [source, s.range, last]);
  const close = useCallback(() => go({ trace: '' }), [go]), search = (w: string, r?: Range) => go({ view: 'telusuri', trace: '', box: null, q: `${w} | hitung(), p95(durasi), rasio(status = galat) oleh nama`, ...(r ? { range: r } : {}) });
  const whole = !s.range;
  return <>
    <header className="bar" inert={!!s.trace}><a className="brand" href={where.id ? location.pathname + location.hash : '/'}><svg viewBox="0 0 46 22" aria-hidden="true"><path d="M0 14h11l3-4 4 9 6-18 6 16 3-3h13" /></svg>Telusur</a>
      <nav aria-label="Halaman">{TABS.map(([v, n]) => <button key={v} aria-current={s.view === v ? 'page' : undefined} onClick={() => go({ view: v })}>{n}</button>)}</nav>
      {source && <div className="when"><span className="src">{source.name}{where.id && <a href="/">Halaman depan</a>}</span>
        {(s.view === 'telusuri' || s.view === 'layanan') && <label><span className="hide">Rentang waktu</span><select value={s.range ? '' : last} onChange={(e) => go({ last: +e.target.value, range: null, box: null })}>{s.range && <option value="">{clock(range.from)}–{clock(range.to)}</option>}{LAST.filter(([m]) => m <= keep + 1).map(([m, n]) => <option key={m} value={m}>{n} terakhir</option>)}</select></label>}
        {!whole && (s.view === 'telusuri' || s.view === 'layanan') && <button onClick={() => go({ range: null, box: null })}>Ikuti sekarang</button>}</div>}</header>
    <div className="page" inert={!!s.trace}>
      {error && <main><p className="alert" role="alert">{error}</p>{where.id && <p>Tautan proyek harus lengkap dengan bagian setelah tanda #. <a href="/">Halaman depan</a></p>}</main>}
      {!error && !source && <main><p className="quiet">Memuat daftar segmen…</p></main>}
      {source && !error && (s.view === 'telusuri' ? <Explore source={source} screen={s} range={range} go={go} /> : s.view === 'layanan' ? <Services source={source} range={range} onOpen={(w) => search(w)} /> : s.view === 'janji' ? <Promises source={source} secret={where.key} reload={() => void load()} onOpen={search} /> : <Connect source={source} secret={where.key} reload={() => void load()} onMade={(id, key) => { history.pushState(null, '', `/p/${id}?lihat=sambungkan#${key}`); setSource(null); setWhere({ id, key }); go({ view: 'sambungkan', q: DEFAULT_QUERY, range: null, box: null, trace: '' }); }} />)}
    </div>
    {source && s.trace && <TraceView source={source} id={s.trace} onClose={close} onFilter={(w) => search(w)} />}
  </>;
}
