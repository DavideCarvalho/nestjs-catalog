---
"@dudousxd/nestjs-catalog-store-clickhouse": patch
---

A load asks ClickHouse for fewer requests per batch: four waits instead of seven. A batch no longer counts the whole snapshot and rewrites its record; `commit` counts what it publishes, and `listSnapshots`, `listSnapshotsWithRows` and `findSnapshot` count a snapshot that is still loading, in one statement. `dropSnapshot` sends up to 200 `DROP PARTITION` commands per statement instead of one statement per batch.

The `row_count` stored in `catalog_ch_snapshot` for an uncommitted snapshot is now a placeholder, as it already was in the MikroORM and DuckDB stores. During a rolling deploy, a load written by the new version must be committed by the new version too: the old version commits the stored number.
