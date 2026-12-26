import { useEffect, useMemo, useRef, useState } from 'react';
import { FUNCTIONS, parse, printField, printValue, QueryError, RESERVED, tokens, type Token } from '../engine/language.ts';
import type { Place } from './worker.ts';

interface Hint { text: string; note: string; caret?: number }
export function fieldsIn(places: Place[]) {
  const m = new Map<string, { n: number; values: Set<string | number>; number: boolean }>();
  for (const p of places) for (const c of p.header.cols) { if (c.type === 'x') continue; let f = m.get(c.name); if (!f) m.set(c.name, f = { n: 0, values: new Set(), number: c.type === 'n' }); f.n += p.header.n - c.nulls; if (c.type === 't') f.number = false; for (const v of c.values ?? []) if (f.values.size < 200) f.values.add(v); }
  return m;
}
const softTokens = (s: string): Token[] => { for (let end = s.length; end >= 0; end--) try { return tokens(s.slice(0, end)); } catch { /* pendekkan sampai terbaca */ } return []; };
/** Saran dipilih dari apa yang secara tata bahasa boleh muncul di posisi kursor. */
function suggest(text: string, caret: number, fields: ReturnType<typeof fieldsIn>): { from: number; items: Hint[] } {
  const all = softTokens(text.slice(0, caret)).filter((t) => t.kind !== 'end'), last = all.at(-1), typing = last && last.to === caret && last.kind !== 'mark' && last.kind !== 'op' ? last : null, prev = typing ? all.at(-2) : last, before = typing ? all.at(-3) : all.at(-2), word = String(typing?.value ?? '').toLowerCase(), from = typing?.from ?? caret, piped = all.some((t) => t.text === '|');
  const pick = (hs: Hint[]) => ({ from, items: hs.filter((h) => h.text.toLowerCase().replace(/^["`]/, '').includes(word) && h.text !== typing?.text).slice(0, 9) }), names = () => [...fields].sort((a, b) => b[1].n - a[1].n || (a[0] < b[0] ? -1 : 1)).map(([k, f]) => ({ text: printField(k), note: f.number ? 'angka' : 'teks' }));
  const isName = (t?: Token) => t?.kind === 'word' && (t.quoted || !RESERVED.includes(t.text)), values = (f?: Token) => [...(fields.get(String(f?.value))?.values ?? [])].map((v) => ({ text: printValue(v, String(f?.value)), note: '' }));
  if (prev?.kind === 'op') return pick(values(before)); if ((prev?.text === '(' || prev?.text === ',') && all.findLast((t) => t.text === 'dalam')) { const i = all.findLastIndex((t) => t.text === 'dalam'); if (!all.slice(i).some((t) => t.text === ')')) return pick(values(all[i - 1])); }
  if (piped) {
    if (prev?.text === '|') return pick([...FUNCTIONS.map((f) => ({ text: `${f}()`, note: '', caret: f === 'hitung' ? 0 : -1 })), { text: 'urut ', note: '' }, { text: 'batas ', note: '' }]);
    if (prev?.text === '(' || prev?.text === 'oleh') return pick(names()); if (prev?.text === ',') return all.some((t) => t.text === 'oleh') ? pick(names()) : pick(FUNCTIONS.map((f) => ({ text: `${f}()`, note: '', caret: f === 'hitung' ? 0 : -1 }))); if (prev?.text === ')' && !typing) return pick([{ text: 'oleh ', note: 'kelompokkan' }, { text: '| urut ', note: '' }, { text: '| batas ', note: '' }]); return { from, items: [] };
  }
  if (!prev || ['dan', 'atau', 'tidak', '(', 'ada'].includes(prev.text)) return pick([...names(), ...(prev?.text === 'ada' ? [] : [{ text: 'punya()', note: 'jejak yang berisi', caret: -1 }])]);
  if (isName(prev) && before?.kind !== 'op') return pick(['=', '!=', '>', '<', 'memuat', 'dalam ('].map((t) => ({ text: `${t} `, note: '' }))); return typing ? { from, items: [] } : pick([{ text: 'dan ', note: '' }, { text: 'atau ', note: '' }, { text: '| ', note: 'hitung' }]);
}
const klass = (t: Token) => (t.kind === 'word' && !t.quoted && RESERVED.includes(t.text) ? 'kw' : t.kind === 'word' && !t.quoted && (FUNCTIONS.includes(t.text) || /^p\d/.test(t.text) || t.text === 'punya') ? 'fn' : t.kind === 'number' ? 'nu' : t.kind === 'text' ? 'tx' : t.kind === 'op' || t.kind === 'mark' ? 'op' : '');

export function QueryBar({ value, places, onRun }: { value: string; places: Place[]; onRun: (q: string) => void }) {
  const [text, setText] = useState(value), [caret, setCaret] = useState(value.length), [open, setOpen] = useState(false), [at, setAt] = useState(-1), box = useRef<HTMLTextAreaElement>(null), move = useRef<number | null>(null), fields = useMemo(() => fieldsIn(places), [places]);
  useEffect(() => { setText(value); setOpen(false); }, [value]);
  useEffect(() => { if (move.current !== null) { box.current?.setSelectionRange(move.current, move.current); move.current = null; } });
  const error = useMemo(() => { try { parse(text); return null; } catch (e) { return e as QueryError; } }, [text]), hint = useMemo(() => suggest(text, caret, fields), [text, caret, fields]), show = open && hint.items.length > 0, typing = error && error.from >= text.trimEnd().length;
  const parts = useMemo(() => { const ts = softTokens(text).filter((t) => t.kind !== 'end'), out: { s: string; c: string; bad: boolean }[] = []; let i = 0; const add = (a: number, b: number, c: string) => { if (b > a) out.push({ s: text.slice(a, b), c, bad: !!error && a < error.to && b > error.from }); }; for (const t of ts) { add(i, t.from, ''); add(t.from, t.to, klass(t)); i = t.to; } add(i, text.length, ''); return out; }, [text, error]);
  const run = () => { setOpen(false); if (!error) onRun(text.trim()); else box.current?.focus(); };
  const accept = (h: Hint) => { const plain = !h.text.endsWith(' ') && !h.caret && !h.text.endsWith(')'), s = h.text + (plain ? ' ' : ''), next = text.slice(0, hint.from) + s + text.slice(caret).replace(/^ /, ''), c = hint.from + s.length + (h.caret ?? 0); move.current = c; setText(next); setCaret(c); setAt(-1); box.current?.focus(); };
  return <div className="query">
    <div className="field">
      <pre aria-hidden="true">{parts.map((p, i) => <span key={i} className={`${p.c}${p.bad ? ' bad' : ''}`}>{p.s}</span>)}{'\n'}</pre>
      <textarea ref={box} rows={1} value={text} spellCheck={false} autoCapitalize="off" autoCorrect="off" aria-label="Kueri" role="combobox" aria-expanded={show} aria-controls="saran" aria-activedescendant={show && at >= 0 ? `saran-${at}` : undefined} aria-invalid={!!error} aria-describedby="kueri-pesan"
        onChange={(e) => { setText(e.target.value.replaceAll('\n', ' ')); setCaret(e.target.selectionStart); setOpen(true); setAt(-1); }} onSelect={(e) => setCaret(e.currentTarget.selectionStart)} onClick={() => setOpen(true)} onBlur={() => setOpen(false)}
        onKeyDown={(e) => { if (show && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); const n = hint.items.length; setAt((a) => (e.key === 'ArrowDown' ? (a + 1) % n : (a <= 0 ? n : a) - 1)); } else if (show && ((e.key === 'Enter' && at >= 0) || (e.key === 'Tab' && !e.shiftKey && at >= 0))) { e.preventDefault(); accept(hint.items[at]); } else if (e.key === 'Enter') { e.preventDefault(); run(); } else if (e.key === 'Escape') setOpen(false); }} />
      {show && <ul id="saran" role="listbox">{hint.items.map((h, i) => <li key={h.text} id={`saran-${i}`} role="option" aria-selected={i === at} onPointerDown={(e) => { e.preventDefault(); accept(h); }}><b>{h.text}</b><span>{h.note}</span></li>)}</ul>}
    </div>
    <button className="main" onClick={run} disabled={!!error}>Jalankan</button>
    <p id="kueri-pesan" className="message" role="status">{error && !(open && typing) ? error.message : ''}</p>
  </div>;
}
