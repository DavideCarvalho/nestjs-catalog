---
"@dudousxd/nestjs-catalog": patch
"@dudousxd/nestjs-catalog-pipeline": patch
---

Workflow nodes wait less on the stage store. Filter, lookup, aggregate, transform and sink nodes now read one batch ahead of the one they are working on, and a node that already holds all of its rows writes (and reads) up to four staged batches at once. Batch numbers, batch contents and row order are unchanged, and a failed node still settles every call it started before it reports the failure, so a retry never races its own earlier attempt. A `CatalogStageStore` of your own must accept overlapping calls for different batches; the interface now says so. Rename nodes are unchanged.
