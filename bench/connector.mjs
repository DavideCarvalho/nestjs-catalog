// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: a script run by hand, never a turbo task
/**
 * One full connector load with no transform, from a source that hands over 500 rows every PAGE_MS (a paged API).
 *
 *   BENCH_ROOT=/path/to/checkout node bench/connector.mjs <mysql|postgres> [rows]
 *
 * Prints one JSON line.
 */
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import v8 from 'node:v8';

const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, '..'));
const dialect = process.argv[2] ?? 'mysql';
const ROWS = Number(process.argv[3] ?? 20_000);
const PAGE_MS = Number(process.env.PAGE_MS ?? 20);
const sql = createRequire(join(root, 'packages/store-mikro-orm/package.json'));
sql('reflect-metadata');
const lib = sql(join(root, 'packages/store-mikro-orm'));
const { ConnectorRunnerService, SOURCES } = createRequire(
  join(root, 'packages/pipeline/package.json'),
)(join(root, 'packages/pipeline'));
const { MikroORM } = sql(dialect === 'mysql' ? '@mikro-orm/mysql' : '@mikro-orm/postgresql');
const { ReflectMetadataProvider } = sql('@mikro-orm/decorators/legacy');
const orm = await MikroORM.init({
  clientUrl: dialect === 'mysql' ? process.env.MYSQL_URL : process.env.POSTGRES_URL,
  entities: [...lib.catalogStoreEntities],
  metadataProvider: ReflectMetadataProvider,
  allowGlobalContext: true,
  forceUtcTimezone: true,
  ...(dialect === 'mysql' ? { timezone: '+00:00' } : {}),
});
await lib.ensureCatalogSchema(orm);
const warehouse = new (dialect === 'mysql' ? lib.MySqlWarehouseStore : lib.PostgresWarehouseStore)(
  orm.em,
);

const type = {
  name: `Flow${process.pid}`,
  apiVersion: 'v1',
  label: 'Flow',
  primaryKey: ['c0'],
  properties: Array.from({ length: 20 }, (_, i) => ({
    name: `c${i}`,
    label: `c${i}`,
    type: i % 3 === 1 ? 'number' : 'string',
  })),
};
await warehouse.ensureType(type);
const records = Array.from({ length: ROWS }, (_, id) =>
  Object.fromEntries(
    type.properties.map((p, i) => [p.name, p.type === 'number' ? id * i : `value ${id} of ${i}`]),
  ),
);

SOURCES.benchPages = async () => ({
  records: (async function* () {
    for (let start = 0; start < ROWS; start += 500) {
      await sleep(PAGE_MS);
      yield* records.slice(start, start + 500);
    }
  })(),
});
const connector = {
  id: 'c',
  name: 'Bench',
  kind: 'benchPages',
  targetType: type.name,
  config: {},
  state: {},
  mode: 'full',
  enabled: true,
};
const run = { id: 'r', logs: [] };
const store = {
  getConnector: async () => connector,
  getTransform: async () => undefined,
  saveConnectorState: async () => undefined,
  startRun: async () => run,
  finishRun: async (_id, outcome) => Object.assign(run, outcome),
  listRuns: async () => [],
};
let written = 0;
let batches = 0;
const publish = {
  appendRowsAsSystem: async (principalId, _type, snapshotId, rows, labels, batch) => {
    const result = await warehouse.write(type, rows, { snapshotId, principalId, batch, labels });
    written += result.written;
    batches += 1;
    return result;
  },
  commitAsSystem: async (principalId, _type, id) => ({
    id,
    rowCount: written,
    createdAt: '',
    principalId,
  }),
};
const service = new ConnectorRunnerService(store, {}, publish);
let peak = 0;
const sampler = setInterval(() => {
  peak = Math.max(peak, v8.getHeapStatistics().used_heap_size);
}, 5);
globalThis.gc?.();
const before = v8.getHeapStatistics().used_heap_size;
const start = performance.now();
await service.run('c', 'bench', `conn-${process.pid}`);
const ms = Math.round(performance.now() - start);
clearInterval(sampler);
if (written !== ROWS) throw new Error(`wrote ${written} of ${ROWS}: ${run.error}`);
console.log(
  JSON.stringify({
    rows: ROWS,
    pageMs: PAGE_MS,
    ms,
    batches,
    peakHeapMb: Math.round((peak - before) / 1e5) / 10,
  }),
);
await orm.close(true);
process.exit(0);
