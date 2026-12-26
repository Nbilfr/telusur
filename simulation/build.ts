import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { encodeSegment, type Header, type Span } from '../src/engine/segment.ts';
import { END, INCIDENTS, simulate, START } from './system.ts';

const PER_SEGMENT = 24_000, dir = 'public/demo';
await rm(dir, { recursive: true, force: true }); await mkdir(dir, { recursive: true });
const segments: { key: string; base: number; header: Header }[] = []; let batch: Span[] = [], spans = 0, traces = 0, bytes = 0;
async function flush() {
  if (!batch.length) return; const { header, bytes: b } = await encodeSegment(batch), key = createHash('sha256').update(b).digest('hex').slice(0, 16);
  await writeFile(`${dir}/${key}.tls`, b); segments.push({ key, base: b.length - header.cols.reduce((n, c) => n + c.len, 0), header }); spans += header.n; traces += header.traces; bytes += b.length; batch = [];
}
for (const t of simulate()) { batch.push(...t); if (batch.length >= PER_SEGMENT) await flush(); }
await flush();
await writeFile(`${dir}/daftar.json`, JSON.stringify({ from: START, to: END, incidents: INCIDENTS, segments }));
console.log(`${traces} jejak, ${spans} rentang, ${segments.length} segmen, ${(bytes / 1e6).toFixed(1)} MB (${(bytes / spans).toFixed(1)} byte per rentang)`);
