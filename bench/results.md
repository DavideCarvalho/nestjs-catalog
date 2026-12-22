# Performance sweep, December 2026

Baseline: `43867f3` (origin/main). Node 24, 8 shared cores, engines in local containers (MySQL 8.4, Postgres 16, ClickHouse 24.8). Baseline and branch builds run in turn, alternating which goes first. Times are median [min-max]; other work was running on the machine, so the ranges are wide. Request counts are exact and are the main evidence.

## ClickHouse: one load of 60 batches of 500 rows, 20 columns (5 rounds)

| | baseline | branch | change |
|---|---|---|---|
| Requests to the server, all batch writes | 361 | 242 | -33% |
| of which counts of the whole snapshot | 60 | 0 | |
| of which rewrites of the snapshot record | 60 | 1 | |
| Time, all batch writes | 6148 ms [4110-8183] | 3102 ms [2902-4013] | -50% |
| Client CPU, all batch writes | 1251 ms [1080-1288] | 822 ms [815-889] | -34% |
| `dropSnapshot`: `DROP PARTITION` statements | 60 | 1 | -98% |
| `dropSnapshot`: time | 537 ms [502-920] | 181 ms [145-249] | -66% |
| `commit`: counts | 1 | 2 | one more, on purpose |
| `commit`: time | 65 ms [56-85] | 80 ms [49-126] | no better, within noise |

`commit` now takes the count that every batch used to take.

## DuckDB: listing the snapshots of a type (5 rounds)

200 records, 10 ms per object read (a simulated bucket). Every commit of a type already serving data reads this list.

| | baseline | branch | change |
|---|---|---|---|
| Time, `SnapshotCatalog.list` | 2250 ms [2174-2392] | 146 ms [137-177] | -94% |

Object reads are the same number, 16 at a time instead of one. On a local directory there is no such latency to save.

Batch writes (60 x 500 rows, 7 rounds): client CPU 861 ms [749-1347] to 732 ms [683-1177]. The ranges overlap and wall time did not improve (1163 ms to 1294 ms, also overlapping), so no gain is claimed.

## Workflow run: inline source, batch transform, filter, sink, 20,000 rows of 20 columns (5 rounds)

Stage store and warehouse on the same server. "+2 ms" delays every store call, standing in for a database that is not on localhost. The transform subprocess is stubbed out.

| Time of the whole run | baseline | branch | change |
|---|---|---|---|
| MySQL | 4442 ms [3871-6286] | 3555 ms [2717-4267] | -20% |
| Postgres | 2679 ms [1856-3021] | 2011 ms [1592-2135] | -25% |
| MySQL, +2 ms | 4298 ms [4280-4989] | 3701 ms [3301-3963] | -14% |
| Postgres, +2 ms | 3686 ms [2779-3953] | 2729 ms [2274-3453] | -26% |

Peak heap rises by one staged batch: 91 to 94 MB on MySQL, 130 to 133 MB on Postgres. Store calls are the same number.

## What did not improve

- **MySQL and Postgres batch writes.** Already three statements per batch (delete, insert, read the snapshot record), and each one is needed for a retry to replace its batch. About two thirds of the time is the server working on the insert.
- **Connector loads.** The connector promises not to read past the batch it is writing, and tests pin that, so its reads and writes still take turns.

## Reproduce

```sh
pnpm build   # in both checkouts
export MYSQL_URL=... POSTGRES_URL=... CLICKHOUSE_URL=...
node bench/compare.mjs <baseline> <branch> 5 stores.mjs clickhouse 60
node bench/compare.mjs <baseline> <branch> 5 records.mjs
RTT_MS=2 node bench/compare.mjs <baseline> <branch> 5 pipeline.mjs mysql
```
