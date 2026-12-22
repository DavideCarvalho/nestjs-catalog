# Next major: breaking performance changes

Built on `perf/2026-12`. Everything in `results.md` is included; the numbers here compare this branch with that one, so they are on top of it. Same machine and method: 5 interleaved rounds, median [min-max].

| | `perf/2026-12` | this branch | change |
|---|---|---|---|
| Connector load, 20,000 rows, a page of 500 every 20 ms, MySQL: time | 2076 ms [2029-2159] | 1099 ms [1065-1125] | -47% |
| Same, Postgres: time | 1752 ms [1695-2682] | 1001 ms [954-1357] | -43% |
| Same, both: warehouse batches | 40 | 10 | -75% |
| Same, MySQL: peak heap | 69.5 MB | 72.6 MB | +4% |
| Same, Postgres: peak heap | 63.9 MB | 70.8 MB | +11% |
| Workflow run, 20,000 rows, MySQL: time | 3750 ms [3478-4588] | 2703 ms [2528-4404] | -28% |
| Workflow run, 20,000 rows, Postgres: time | 2384 ms [2065-2757] | 1487 ms [1372-1612] | -38% |
| Same, both: stage writes | 120 | 30 | -75% |
| Same, MySQL: peak heap | 93.2 MB | 110.5 MB | +19% |
| Postgres store alone, 40 batches of 500 rows: time of the writes | 1220 ms [1096-1495] | 832 ms [830-899] | -32% |

## Breaking changes

1. **Batches are 2,000 rows, not 500**, in the warehouse and in the stage store. A batch number is what a retry replaces, so a run that started under 500 must not be retried under 2,000: its old batches past the new last one would stay in the snapshot. Custom stores get larger batches, and a stored stage row is up to four times as large (check `max_allowed_packet` on MySQL).
   *Migration:* let running loads finish, or abandon them and start new snapshots, before upgrading.
2. **A connector reads ahead of its writes by one batch.** Writes are still one at a time and in order. A failed write is reported up to one batch of source reads later, and the source may have been read further than what was written.
   *Migration:* nothing, unless a custom source counts on being paused exactly at each write.
3. **Postgres batches are inserted from one JSON document** (`json_to_recordset`) instead of a literal per value. Values are cast to the type the model declares, where a literal took the type of the column. A column whose physical type no longer matches its property can now refuse a load that used to be accepted.
   *Migration:* alter such columns to the declared type first.

## Not done

- Writing several batches at once. On SQL the row order of a snapshot is the insert order, so it would have to become `(_batch, _row)` first.
- MySQL has no equivalent of the JSON insert that was tried; its gain here comes from the batch size alone.
