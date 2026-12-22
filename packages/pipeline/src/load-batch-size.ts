/**
 * Rows per warehouse batch and per staged batch.
 *
 * A batch is what a retry replaces, by its number. So this number is part of the
 * identity of a load in progress: a run that started under another value must not
 * be retried under this one, or the old batches past the new last one stay behind.
 */
export const LOAD_BATCH_SIZE = 2_000;
