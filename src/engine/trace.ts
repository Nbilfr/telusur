/** Menyusun rentang menjadi pohon dan mencari jalur kritis: bagian yang benar-benar menentukan lamanya permintaan. */
import type { Span } from './segment.ts';

export interface Node { span: Span; children: Node[]; depth: number; self: number; critical: number }
export interface Piece { id: string; from: number; to: number }
export interface Trace { rows: Node[]; start: number; end: number; path: Piece[]; orphans: number }

export function assemble(spans: readonly Span[]): Trace {
  const nodes = new Map(spans.map((s) => [s.id, { span: s, children: [], depth: 0, self: 0, critical: 0 } as Node])), roots: Node[] = []; let orphans = 0;
  for (const n of nodes.values()) { const p = n.span.parent && n.span.parent !== n.span.id ? nodes.get(n.span.parent) : undefined; if (p) p.children.push(n); else { if (n.span.parent) orphans++; roots.push(n); } }
  const rows: Node[] = [], seen = new Set<Node>(), byStart = (a: Node, b: Node) => a.span.start - b.span.start || b.span.duration - a.span.duration || (a.span.id < b.span.id ? -1 : 1);
  const visit = (first: Node) => { const stack = [first]; while (stack.length) { const n = stack.pop()!; if (seen.has(n)) continue; seen.add(n); rows.push(n); n.children = n.children.filter((c) => !seen.has(c)).sort(byStart); for (let i = n.children.length - 1; i >= 0; i--) { n.children[i].depth = n.depth + 1; stack.push(n.children[i]); } } };
  roots.sort(byStart).forEach(visit);
  // Data rusak bisa berisi lingkaran induk. Rentangnya tetap ditampilkan sebagai akar sendiri.
  for (const n of [...nodes.values()].sort(byStart)) if (!seen.has(n)) { orphans++; visit(n); }

  for (const n of rows) {
    const a = n.span.start, b = a + n.span.duration; let covered = 0, at = a;
    for (const c of n.children) { const s = Math.max(at, c.span.start), e = Math.min(b, c.span.start + c.span.duration); if (e > s) { covered += e - s; at = e; } }
    n.self = n.span.duration - covered;
  }
  const path: Piece[] = [], main = roots.reduce<Node | null>((m, n) => (!m || (!n.span.parent && m.span.parent) || (!n.span.parent === !m.span.parent && n.span.duration > m.span.duration) ? n : m), null) ?? rows[0];
  if (main) walk(main, main.span.start, main.span.start + main.span.duration, path);
  for (const p of path) nodes.get(p.id)!.critical += p.to - p.from;
  return { rows, orphans, path: path.reverse(), start: spans.reduce((m, s) => Math.min(m, s.start), Infinity), end: spans.reduce((m, s) => Math.max(m, s.start + s.duration), -Infinity) };
}
/**
 * Mundur dari akhir rentang. Pekerjaan terakhir yang selesai adalah yang ditunggu, jadi waktu berpindah ke sana,
 * lalu diteruskan dari saat pekerjaan itu dimulai. Potongannya selalu menutup tepat [from, to] tanpa tumpang tindih.
 */
function walk(n: Node, from: number, to: number, out: Piece[]) {
  let t = to; const push = (a: number, b: number) => { if (b > a) out.push({ id: n.span.id, from: a, to: b }); }, end = (c: Node) => Math.min(c.span.start + c.span.duration, to);
  for (const c of [...n.children].sort((a, b) => end(b) - end(a) || b.span.start - a.span.start)) {
    const e = end(c), s = Math.max(c.span.start, from); if (e > t || e <= s) continue;
    push(e, t); walk(c, s, e, out); t = s; if (t <= from) break;
  }
  push(from, t);
}
