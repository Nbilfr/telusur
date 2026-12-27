/** Proyek yang tampil di halaman depan. Bisa dibaca siapa saja, dan tidak punya kunci kirim maupun kunci buka. */
export const PUBLIC_ID = '000000000000';

/** Situs yang dipantau. `service` sama dengan nama proyeknya di Vercel. */
export const SITES: { service: string; name: string; url: string; when: string }[] = [
  { service: 'gor-cemara', name: 'GOR Cemara', url: 'https://gor-cemara.vercel.app', when: 'membuka jadwal lapangan' },
  { service: 'selisih', name: 'Selisih', url: 'https://selisih-omega.vercel.app', when: 'membuka halaman mana pun' },
  { service: 'jangkau', name: 'Jangkau', url: 'https://jangkau-indol.vercel.app', when: 'menyimpan skenario' },
  { service: 'sampai', name: 'Sampai', url: 'https://sampai-nine.vercel.app', when: 'membuka halaman mana pun' },
  { service: 'telusur', name: 'Telusur', url: 'https://telusur-ivory.vercel.app', when: 'membuka halaman ini' },
];
