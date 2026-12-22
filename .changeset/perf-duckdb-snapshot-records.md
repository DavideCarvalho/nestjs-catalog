---
"@dudousxd/nestjs-catalog-store-duckdb": patch
---

Snapshot records are read 16 at a time instead of one after another, so `listSnapshots` and every commit of a type with a long history on S3 stop paying one round trip per load ever made. Batch writes resolve each column name once per batch instead of once per value.
