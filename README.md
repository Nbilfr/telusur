# Telusur

A request tracer for small web services. It receives OpenTelemetry traces, draws them as a latency heatmap, and works out what the slow or failing requests have in common.

https://telusur-ivory.vercel.app (the interface is in Indonesian)

The front page shows real requests to five sites: [GOR Cemara](https://github.com/Nbilfr/gor-cemara), [Selisih](https://github.com/Nbilfr/selisih), [Jangkau](https://github.com/Nbilfr/jangkau), [Sampai](https://github.com/Nbilfr/sampai) and Telusur itself. They have few visitors, so the map is often sparse. Open GOR Cemara in another tab, come back, and your own visit is on it.

![Front page with recent requests to the five sites, plotted by time and duration](docs/telusur.webp)

## Using it

- **Heatmap.** Time runs across, duration runs up, and failed requests turn red. Drag a box around the odd ones and Telusur compares every attribute inside the box with everything outside it.
- **Trace.** Open a request to see its database queries on a timeline, with the critical path marked: the parts that must get faster for the request to get faster.
- **Promises.** Set a target such as "99% answered without an error". An alarm is recorded when the allowance for failures is being used up too fast.
- **Your own application.** Create a project under "Sambungkan" and set the environment variables it prints. Any OpenTelemetry SDK works.

Queries filter on the left and calculate on the right. The keywords are Indonesian:

```
akar = true dan durasi > 500ms | p95(durasi), hitung() oleh nama | urut 1 | batas 10
punya(db.collection.name = bookings dan status = galat) dan akar = true | hitung() oleh layanan
```

The first line reads: root spans longer than 500 ms, their 95th percentile and count, by name, sorted by the first column, ten rows. `punya(...)` selects whole traces in which any span matches.

## What the public page records

Each request becomes one trace with the method, the route pattern (`/api/payments/:orderId`, never the real value), the status code, the duration, and the name of each query (`SELECT bookings`).

Addresses, IPs, headers, request bodies, SQL text, parameters and error messages are left out. [`telemetry.ts`](src/server/telemetry.ts) builds each span again from a short list of allowed fields before sending it, and the receiver drops anything outside its own list.

- **No keys to leak.** The sites prove who they are with the short-lived [identity token](https://vercel.com/docs/oidc) Vercel gives each deployment. [`identity.ts`](src/server/identity.ts) accepts only production deployments owned by the same Vercel account. Nobody holds a key for the public project, so nobody can change or delete it.
- **No loops.** Telusur does not trace the arrival of traces or the reading of stored segments. Either one would produce new traces forever.
- **No effect on the sites.** If Telusur is down, the site logs one line and answers as usual.
- **Private projects stay private.** Requests to them are not recorded on the public page.

## How it works

**Storage.** Each delivery becomes an immutable columnar segment in PostgreSQL ([`segment.ts`](src/engine/segment.ts)): dictionaries packed to the smallest bit width for text, varint deltas for time, a CRC per column. The header holds value ranges and a Bloom filter, so a query skips segments that cannot match and fetches only the columns it reads, using HTTP Range requests.

**Queries.** The same engine runs in Web Workers and on the server. Each segment gives a partial answer that can be merged in any order. Percentiles use DDSketch with at most 1% relative error, and unique counts use HyperLogLog.

**Receiving.** `POST /api/v1/traces` accepts OTLP as JSON or protobuf. The protobuf reader works from the wire format, without generated code. A delivery that is sent twice is recognised by its hash and stored once.

**Compaction.** Small segments are merged in the background with `for update skip locked`. The old ones stay for 10 minutes so that running queries can finish.

**Comparison.** For each attribute, the share of a value inside the selection is compared with its share outside. Results are ordered by the lower bound of that difference, which keeps small lopsided groups from rising to the top.

**Alarms.** Burn rates over a long and a short window, as in chapter 5 of the Google SRE Workbook.

## Running it

You need Node.js 24 or newer.

```sh
npm install
npm run build
npm start
```

Open http://localhost:4400. The public page will show your own requests to it. Data is kept in an embedded PostgreSQL (PGlite) under `.data`. To use a PostgreSQL server, set `DATABASE_URL` and run `npm run migrasi`.

On Vercel, connect a PostgreSQL database and list your sites in [`public.ts`](src/public.ts). Each Node.js site needs a copy of `telemetry.ts` and the address of your Telusur. Sampai is written in Go and has its own version, [`trace.go`](https://github.com/Nbilfr/sampai/blob/main/internal/trace/trace.go).

## Tests

```sh
npm test
npm run ukur
```

The tests compare the engine with a plain reference implementation on random data, feed it the official OpenTelemetry SDK's output and damaged protobuf, and compact segments while they are being read. They also check that tokens from other accounts are refused, that private data never reaches a stored span, and that recording does not feed itself. The only generated traffic is in [`test/fixture.ts`](test/fixture.ts), where three faults are planted and the analysis has to find their causes.

`npm run ukur` measures one core with everything in memory. On a laptop, grouping 544,709 spans by name with a percentile took 23 ms.

## Limits

- Traces only. OpenTelemetry metrics and logs are not accepted.
- Private projects keep 3 days and up to 200,000 spans a day. The public one keeps 14 days and 50,000.
- Alarms are checked when new data arrives and shown on the page. Nothing is sent out, and an application that stops sending does not raise one.
- The comparison looks at one attribute at a time and can miss a cause that needs two.
- Anyone with a project's open link can change or delete that project.

## References

- [Why we built our own distributed column store](https://honeycomb.io/resources/why-we-built-our-own-distributed-column-store), Honeycomb
- [Husky: storage compaction](https://www.datadoghq.com/blog/engineering/husky-storage-compaction/), Datadog
- [DDSketch](https://www.vldb.org/pvldb/vol12/p2195-masson.pdf), Masson et al., VLDB 2019
- [CRISP: critical path analysis](https://www.uber.com/en-IL/blog/crisp-critical-path-analysis-for-microservice-architectures), Uber
- [Latency heat maps](https://brendangregg.com/HeatMaps/latency.html), Brendan Gregg
- [Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/), Google
- [OTLP specification](https://opentelemetry.io/docs/specs/otlp/)
