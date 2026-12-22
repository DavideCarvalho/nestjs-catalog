// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: a script run by hand, never a turbo task
/**
 * Listing a DuckDB type's snapshots when every object read costs a round trip.
 *
 *   BENCH_ROOT=/path/to/checkout node bench/records.mjs [records] [latencyMs]
 *
 * The object store is in memory with a fixed delay per GET, standing in for a bucket.
 */
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, '..'));
const count = Number(process.argv[2] ?? 200);
const latency = Number(process.argv[3] ?? 10);
const lib = createRequire(join(root, 'packages/store-duckdb/package.json'))(
  join(root, 'packages/store-duckdb'),
);
const bodies = new Map();
const catalog = lib.objectSnapshotCatalog({
  get: async (key) => {
    await sleep(latency);
    return bodies.has(key) ? { body: bodies.get(key), etag: '' } : undefined;
  },
  put: async (key, body) => {
    bodies.set(key, body);
    return { etag: '' };
  },
  list: async (prefix) => [...bodies.keys()].filter((key) => key.startsWith(prefix)),
});
for (let index = 0; index < count; index += 1) {
  const createdAt = new Date(index * 1000).toISOString();
  await catalog.put('t', { id: `run-${index}`, createdAt, rowCount: 1, principalId: 'bench' });
}
const start = performance.now();
const listed = await catalog.list('t', count);
if (listed.length !== count) throw new Error(`listed ${listed.length}`);
console.log(JSON.stringify({ list: { ms: Math.round(performance.now() - start) } }));
