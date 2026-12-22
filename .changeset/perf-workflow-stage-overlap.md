---
"@dudousxd/nestjs-catalog-pipeline": patch
---

Workflow nodes wait less on the stage store. Every node that reads a stage now reads one batch ahead of the one it is working on, and a node that already holds all of its rows writes (and reads) up to four staged batches at once. Batch numbers, batch contents and row order are unchanged, and a failed node still settles every call it started before it reports the failure, so a retry never races its own earlier attempt. A `CatalogStageStore` of your own must accept overlapping calls for different batches.
