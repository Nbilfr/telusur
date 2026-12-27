/**
 * Data uji untuk mesin analisis. Hanya dipakai tes, tidak pernah ikut ke aplikasi.
 *
 * Tiga gangguan sengaja ditanam di lalu lintas buatan selama 24 jam. Penyebabnya tertulis di INCIDENTS, dan tes
 * memeriksa apakah mesinnya menemukan sendiri penyebab itu. Benih acaknya tetap, jadi hasilnya selalu sama.
 */
import type { Span, Value } from '../src/engine/segment.ts';

export const START = Date.UTC(2026, 10, 14, 17) * 1000, HOUR = 3600e6, END = START + 24 * HOUR; // 15 November 2026, 00.00 WIB
const at = (h: number, m = 0) => START + h * HOUR + m * 60e6;
export const INCIDENTS = [
  { id: 'kursi', from: at(10), to: at(10, 26), route: 'POST /pesanan', field: 'acara', value: 'Senja Raya 2027', title: 'Penjualan dibuka, kunci kursi berebut' },
  { id: 'android', from: at(14, 5), to: at(15, 40), route: 'GET /acara/:id', field: 'aplikasi', value: 'android 5.2.0', title: 'Rilis Android gagal membuka halaman acara' },
  { id: 'bank', from: at(19, 2), to: at(19, 41), route: 'POST /pembayaran', field: 'bayar.bank', value: 'Bank Kelana', title: 'Satu bank lambat menjawab' },
] as const;

export function random(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const EVENTS = [['Senja Raya 2027', 26], ['Festival Pesisir', 22], ['Ruang Dengar', 17], ['Orkes Kota Tua', 14], ['Panggung Kecil', 12], ['Malam Akustik', 9]] as const;
const APPS = [['web', 46], ['android', 38], ['ios', 16]] as const, CITIES = [['Jakarta', 38], ['Bandung', 19], ['Surabaya', 16], ['Yogyakarta', 11], ['Medan', 9], ['Makassar', 7]] as const;
const BANKS = [['Bank Arunika', 41], ['Bank Kelana', 23], ['Bank Teluk', 21], ['Bank Merapi', 15]] as const, PAY = [['va', 48], ['qris', 37], ['kartu', 15]] as const;
const ROUTES = [['GET /acara', 30], ['GET /acara/:id', 34], ['GET /acara/:id/kursi', 17], ['POST /pesanan', 9], ['POST /pembayaran', 6], ['GET /tiket', 4]] as const;
/** Jam sepi sampai jam ramai, dalam permintaan per detik relatif. */
const LOAD = [.18, .12, .08, .07, .08, .14, .3, .5, .7, 1, 1.5, 1.05, 1.1, 1, .9, .85, .85, .95, 1.15, 1.35, 1.4, 1.2, .8, .4];

export function* simulate(perHour = 3300, seed = 20261115): Generator<Span[]> {
  const rnd = random(seed), pick = <T,>(xs: readonly (readonly [T, number])[]) => { let r = rnd() * xs.reduce((n, x) => n + x[1], 0); for (const [v, w] of xs) if ((r -= w) < 0) return v; return xs[0][0]; };
  const hex = (n: number) => { let s = ''; while (s.length < n) s += Math.floor(rnd() * 0x100000000).toString(16).padStart(8, '0'); return s.slice(0, n); };
  const normal = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  /** Lama kerja lognormal: median dalam milidetik, ekor makin panjang dengan spread. */
  const ms = (median: number, spread = .35) => Math.max(20, Math.round(median * 1000 * Math.exp(normal() * spread)));

  let t = START;
  while (true) {
    const h = (t - START) / HOUR, i = Math.floor(h), f = h - i, a = LOAD[i % 24], b = LOAD[(i + 1) % 24]; let rate = perHour * (a + (b - a) * f);
    const sale = t >= INCIDENTS[0].from && t < INCIDENTS[0].to; if (sale) rate *= 2.6;
    t += Math.max(1, Math.round((-Math.log(1 - rnd()) / rate) * HOUR)); if (t >= END) return;

    const route = sale && rnd() < .35 ? 'POST /pesanan' : pick(ROUTES), app = pick(APPS), event = sale && rnd() < .55 ? 'Senja Raya 2027' : pick(EVENTS), trace = hex(32), spans: Span[] = [];
    const rolled = Math.min(.75, Math.max(0, (t - at(13, 50)) / (1.5 * HOUR))), fixed = t > at(15, 40);
    const version = app === 'web' ? '2026.11.3' : app === 'ios' ? (rnd() < .8 ? '5.1.4' : '5.1.2') : rnd() < rolled ? (fixed ? '5.2.1' : '5.2.0') : '5.1.4';
    const span = (service: string, name: string, kind: string, parent: string, start: number, attrs: Record<string, Value> = {}): Span => { const s: Span = { trace, id: hex(16), parent, start: Math.round(start), duration: 0, attrs: { layanan: service, nama: name, jenis: kind, status: 'ok', ...attrs } }; spans.push(s); return s; };
    const end = (s: Span, at: number) => { s.duration = Math.max(1, Math.round(at) - s.start); return s.start + s.duration; }, fail = (s: Span, why: string) => { s.attrs.status = 'galat'; s.attrs.pesan = why; };
    /** Panggilan antarlayanan: rentang klien di pemanggil, rentang server di penerima, dengan ongkos jaringan di antaranya. */
    const call = (from: Span, service: string, name: string, start: number, body: (server: Span, t: number) => number) => { const c = span(String(from.attrs.layanan), name, 'klien', from.id, start, { tujuan: service }), s = span(service, name, 'server', c.id, c.start + ms(.35, .4), { instans: `${service}-${1 + Math.floor(rnd() * 3)}` }), done = end(s, body(s, s.start + ms(.3))); if (s.attrs.status === 'galat') { c.attrs.status = 'galat'; } return end(c, done + ms(.35, .4)); };
    const db = (parent: Span, text: string, start: number, d: number, rows = 1) => { const q = span(String(parent.attrs.layanan), text, 'klien', parent.id, start, { 'db.sistem': 'postgresql', 'db.baris': rows }); return end(q, q.start + d); };
    const cache = (parent: Span, start: number, hit: boolean) => { const q = span(String(parent.attrs.layanan), 'redis GET', 'klien', parent.id, start, { 'db.sistem': 'redis', 'cache.kena': String(hit) }); return end(q, q.start + ms(.5, .3)); };

    const root = span('gerbang', route, 'server', '', t, { 'http.rute': route.split(' ')[1], 'http.metode': route.split(' ')[0], 'http.kode': 200, aplikasi: `${app} ${version}`, platform: app, kota: pick(CITIES), pengguna: `u-${Math.floor(rnd() * 18_000).toString(36).padStart(3, '0')}`, instans: `gerbang-${1 + Math.floor(rnd() * 4)}` });
    if (route !== 'GET /acara') root.attrs.acara = event; if (rnd() < .06) root.attrs.percobaan = 2;
    let u = call(root, 'sesi', 'periksa sesi', t + ms(.4), (s, x) => { const hit = rnd() < .93; x = cache(s, x, hit); return (hit ? x : db(s, 'SELECT sesi', x, ms(2.1))) + ms(.2); });
    const broken = root.attrs.aplikasi === 'android 5.2.0' && route === 'GET /acara/:id' && rnd() < .71;
    const code = (n: number, why: string) => { root.attrs['http.kode'] = n; if (n >= 500) fail(root, why); };

    if (route === 'GET /acara') u = call(root, 'katalog', 'daftar acara', u, (s, x) => { const hit = rnd() < .88; x = cache(s, x, hit); if (!hit) x = db(s, 'SELECT acara', x, ms(14, .5), 24); return x + ms(1.2); });
    else if (route === 'GET /acara/:id') {
      const k = call(root, 'katalog', 'rincian acara', u, (s, x) => { if (broken) { fail(s, 'TypeError: zona_waktu bukan teks'); return x + ms(.9); } const hit = rnd() < .8; x = cache(s, x, hit); return (hit ? x : db(s, 'SELECT acara', x, ms(5, .5))) + ms(1.5); });
      if (broken) { code(500, 'katalog gagal membaca permintaan'); u = k; } else u = Math.max(k, call(root, 'kursi', 'sisa kursi', u, (s, x) => db(s, 'SELECT kursi', x, ms(6, .5), 40) + ms(.5)));
    } else if (route === 'GET /acara/:id/kursi') u = call(root, 'kursi', 'denah kursi', u, (s, x) => db(s, 'SELECT kursi', x, ms(19, .45), 400 + Math.floor(rnd() * 2600)) + ms(5));
    else if (route === 'POST /pesanan') {
      const n = 1 + Math.floor(rnd() ** 2 * 5); root.attrs['tiket.jumlah'] = n; let out = false;
      u = call(root, 'pesanan', 'buat pesanan', u, (s, x) => {
        x = call(s, 'kursi', 'kunci kursi', x, (k, y) => { const hot = sale && event === 'Senja Raya 2027', wait = hot ? ms(820, .8) : ms(4, .5); y = db(k, 'SELECT kursi FOR UPDATE', y, Math.min(wait, 5e6), n); if (wait > 5e6) { fail(k, 'Batas tunggu kunci 5 dtk terlampaui'); out = true; return y; } return db(k, 'UPDATE kursi', y, ms(3), n); });
        if (out) { fail(s, 'Kursi tidak bisa dikunci'); return x; } return db(s, 'INSERT pesanan', x, ms(4)) + ms(1);
      });
      if (out) code(503, 'Kursi tidak bisa dikunci'); else root.attrs['http.kode'] = 201;
    } else if (route === 'POST /pembayaran') {
      const pay = pick(PAY), bank = pick(BANKS), slow = t >= INCIDENTS[2].from && t < INCIDENTS[2].to && bank === 'Bank Kelana'; root.attrs['bayar.metode'] = pay; root.attrs['bayar.bank'] = bank; root.attrs['bayar.rupiah'] = (1 + Math.floor(rnd() * 4)) * [175_000, 350_000, 650_000][Math.floor(rnd() * 3)]; let bad = false;
      u = call(root, 'pembayaran', 'buat tagihan', u, (s, x) => {
        x = db(s, 'SELECT pesanan', x, ms(3)); const c = span('pembayaran', `POST ${bank}`, 'klien', s.id, x, { tujuan: bank, 'bayar.bank': bank }), d = slow ? ms(3400, .45) : ms(170, .4); x = end(c, c.start + Math.min(d, 8e6));
        if (d > 8e6 || rnd() < .004) { fail(c, 'Bank tidak menjawab'); fail(s, 'Tagihan gagal dibuat'); bad = true; return x; } return db(s, 'INSERT tagihan', x, ms(4)) + ms(1);
      });
      // Notifikasi dikirim setelah jawaban, jadi berjalan melewati akhir permintaan dan bukan bagian jalur kritis.
      if (bad) code(502, 'Tagihan gagal dibuat'); else { root.attrs['http.kode'] = 201; const q = span('gerbang', 'antre notifikasi', 'kirim', root.id, u, { tujuan: 'notifikasi' }); end(q, q.start + ms(.6)); const w = span('notifikasi', 'kirim surel', 'terima', q.id, u + ms(40, .6), { instans: 'notifikasi-1' }); end(w, w.start + ms(210, .5)); }
    } else u = call(root, 'pesanan', 'tiket saya', u, (s, x) => db(s, 'SELECT tiket', x, ms(7, .5), 1 + Math.floor(rnd() * 6)) + ms(1));
    if (rnd() < .0008 && root.attrs.status === 'ok') code(500, 'Koneksi ke layanan terputus');
    end(root, u + ms(.6)); yield spans;
  }
}
