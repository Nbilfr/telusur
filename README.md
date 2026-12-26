# Telusur

Pelacak permintaan untuk aplikasi yang terdiri dari banyak layanan. Telusur menerima jejak OpenTelemetry, menampilkannya sebagai peta panas, dan mencari apa yang membedakan permintaan lambat dari yang lain.

Demo: https://telusur-ivory.vercel.app (tanpa daftar)

![Pilihan di peta panas dan atribut yang membedakannya](docs/telusur.webp)

Halaman depannya membuka rekaman 24 jam dari Loket, penjual tiket fiktif: 61.588 jejak, 544.709 rentang, 9,1 MB. Datanya simulasi. Tiga gangguan ditanam di dalamnya, dan `test/analysis.test.ts` memeriksa bahwa penyebab ketiganya ditemukan dari data saja.

## Menjalankan

Perlu Node.js 24.

```
npm install
npm run build
npm start
```

Buka http://localhost:4400. Tanpa `DATABASE_URL`, server memakai PostgreSQL tertanam (PGlite) di folder `.data`. Untuk PostgreSQL sendiri, isi `DATABASE_URL` lalu jalankan `npm run migrasi`.

`npm test` menjalankan semua tes. `npm run ukur` mengukur kecepatan mesin.

## Bahasa kueri

```
akar = true dan durasi > 500ms | p95(durasi), hitung() oleh nama | urut 1 | batas 10
punya(layanan = kursi dan status = galat) dan akar = true | hitung() oleh acara
```

Bagian kiri menyaring, bagian kanan menghitung. `punya(...)` memilih seluruh jejak yang salah satu rentangnya cocok. Atribut yang tidak ada tidak pernah cocok dengan perbandingan apa pun, termasuk `!=`.

## Cara kerjanya

**Penyimpanan.** Tiap kiriman menjadi segmen kolom yang tidak pernah diubah (`src/engine/segment.ts`): kamus dengan lebar bit minimum untuk teks, selisih varint untuk waktu, CRC per kolom. Kepalanya memuat rentang nilai dan filter Bloom, jadi kueri melewati segmen yang tidak mungkin cocok dan mengambil hanya kolom yang dibaca lewat HTTP Range.

**Kueri.** Mesin yang sama berjalan di Web Worker dan di server. Tiap segmen menghasilkan jawaban sebagian yang bisa digabung dalam urutan apa pun. Persentil memakai DDSketch dengan galat relatif paling banyak 1%, hitungan unik memakai HyperLogLog.

**Penerimaan.** `POST /api/v1/traces` menerima OTLP dalam JSON dan protobuf. Protobuf dibaca langsung dari format kabelnya. Kiriman yang diulang klien dikenali dari sidiknya dan tidak disimpan dua kali.

**Perapian.** Segmen kecil digabung di latar belakang dengan `for update skip locked`. Segmen lama disimpan 10 menit lagi supaya kueri yang sedang berjalan tetap selesai.

**Pembeda.** Untuk tiap atribut, porsi nilainya di dalam pilihan dibandingkan dengan di luar. Urutannya memakai batas bawah selisih itu, sehingga kelompok kecil yang kebetulan condong tidak naik ke atas.

**Alarm.** Laju bakar jatah gagal dengan jendela panjang dan pendek, mengikuti bab 5 Google SRE Workbook.

## Batasnya

- Hanya jejak. Metrik dan log OpenTelemetry tidak diterima.
- Data disimpan 3 hari, paling banyak 200.000 rentang per proyek per hari.
- Alarm dinilai saat ada kiriman baru dan dicatat di halaman Janji. Belum ada pemberitahuan ke luar, dan aplikasi yang berhenti mengirim sama sekali tidak memicu alarm.
- Pembeda menilai satu atribut pada satu waktu. Penyebab yang baru terlihat dari gabungan dua atribut bisa terlewat.
- Siapa pun yang memegang tautan buka bisa mengatur dan menghapus proyeknya.

## Rujukan

- [Why we built our own distributed column store](https://honeycomb.io/resources/why-we-built-our-own-distributed-column-store), Honeycomb
- [Husky: storage compaction](https://www.datadoghq.com/blog/engineering/husky-storage-compaction/), Datadog
- [DDSketch](https://www.vldb.org/pvldb/vol12/p2195-masson.pdf), Masson dkk., VLDB 2019
- [CRISP: critical path analysis](https://www.uber.com/en-IL/blog/crisp-critical-path-analysis-for-microservice-architectures), Uber
- [Latency heat maps](https://brendangregg.com/HeatMaps/latency.html), Brendan Gregg
- [Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/), Google
- [Spesifikasi OTLP](https://opentelemetry.io/docs/specs/otlp/)
