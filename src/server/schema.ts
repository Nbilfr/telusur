import { PUBLIC_ID } from '../public.ts';

/** Dijalankan berulang tanpa akibat. Pernyataan dipisah titik koma. Kunci proyek publik adalah sidik dari nilai acak yang langsung dibuang, jadi tidak ada yang memegangnya. */
export const SCHEMA = `
create table if not exists proyek (
  id text primary key, nama text not null check (length(nama) between 1 and 60),
  kunci_kirim bytea not null unique, kunci_buka bytea not null,
  dibuat timestamptz not null default now(), dinilai timestamptz not null default 'epoch', dirapikan timestamptz not null default 'epoch'
);
create table if not exists segmen (
  id bigint generated always as identity primary key, proyek text not null references proyek on delete cascade,
  kepala jsonb not null, awal bigint not null, akhir bigint not null, baris int not null check (baris > 0), ukuran int not null,
  isi bytea not null, dibuat timestamptz not null default now(), diganti timestamptz
);
alter table segmen alter column isi set storage external;
create index if not exists segmen_aktif on segmen (proyek, akhir) where diganti is null;
create index if not exists segmen_diganti on segmen (proyek, diganti) where diganti is not null;
create table if not exists kiriman (proyek text not null references proyek on delete cascade, sidik bytea not null, diterima int not null, ditolak int not null, alasan text not null, waktu timestamptz not null default now(), primary key (proyek, sidik));
create table if not exists pemakaian (proyek text not null references proyek on delete cascade, hari date not null, baris int not null default 0, primary key (proyek, hari));
create table if not exists janji (
  id bigint generated always as identity primary key, proyek text not null references proyek on delete cascade,
  nama text not null check (length(nama) between 1 and 80), syarat text not null, gagal text not null, target double precision not null check (target between 0.5 and 0.9999), dibuat timestamptz not null default now()
);
create table if not exists alarm (
  janji bigint not null references janji on delete cascade, tingkat text not null, mulai timestamptz not null, selesai timestamptz, puncak double precision not null, primary key (janji, tingkat, mulai)
);
create unique index if not exists alarm_menyala on alarm (janji, tingkat) where selesai is null;
create table if not exists jatah (kunci bytea not null, jendela timestamptz not null, pakai int not null, primary key (kunci, jendela));
insert into proyek (id, nama, kunci_kirim, kunci_buka) values ('${PUBLIC_ID}', 'Situs yang dipantau', sha256(gen_random_uuid()::text::bytea), sha256(gen_random_uuid()::text::bytea)) on conflict (id) do nothing;
insert into janji (proyek, nama, syarat, gagal, target) select '${PUBLIC_ID}', nama, 'akar = true', gagal, target from (values (1, 'Dijawab tanpa galat server', 'status = galat', 0.99::float8), (2, 'Dijawab dalam 1 detik', 'durasi > 1s', 0.9::float8)) as j (urutan, nama, gagal, target) where not exists (select 1 from janji where proyek = '${PUBLIC_ID}') order by urutan
`;
