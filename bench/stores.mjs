// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: a script run by hand, never a turbo task
/**
 * What one load costs each store: requests to the engine, wall clock, client CPU.
 *
 *   BENCH_ROOT=/path/to/checkout node bench/stores.mjs <mysql|postgres|clickhouse|duckdb> [batches]
 *
 * BENCH_ROOT is a built checkout (`pnpm build`), so the same script measures the baseline and the
 * branch. Engines come from MYSQL_URL, POSTGRES_URL and CLICKHOUSE_URL. Prints one JSON line.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { stripVTControlCharacters } from 'node:util';

const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, '..'));
const engine = process.argv[2];
const batches = Number(process.argv[3] ?? 100);
const ROWS = Number(process.env.ROWS ?? 500);
const from = (pkg) => createRequire(join(root, 'packages', pkg, 'package.json'));

const KINDS = ['string', 'number', 'date', 'boolean', 'string'];
const type = {
  name: `Bench${process.pid}`,
  apiVersion: 'v1',
  label: 'Bench',
  primaryKey: ['c0'],
  titleProperty: 'c0',
  properties: Array.from({ length: 20 }, (_, index) => ({
    name: `c${index}`,
    label: `c${index}`,
    type: KINDS[index % KINDS.length],
  })),
};
const row = (id) =>
  Object.fromEntries(
    type.properties.map(({ name, type: kind }, index) => [
      name,
      index === 0
        ? `key-${id}`
        : kind === 'number'
          ? id * index
          : kind === 'date'
            ? '2026-01-02T03:04:05.000Z'
            : kind === 'boolean'
              ? id % 2 === 0
              : `value ${id} of column ${index}`,
    ]),
  );
const batchRows = (batch) => Array.from({ length: ROWS }, (_, index) => row(batch * ROWS + index));

/** Requests by leading keywords, so a table can say which statement went away. */
const requests = new Map();
let counting = false;
const count = (label) => counting && requests.set(label, (requests.get(label) ?? 0) + 1);

async function openSql(dialect) {
  const need = from('store-mikro-orm');
  need('reflect-metadata');
  const lib = need(join(root, 'packages/store-mikro-orm'));
  const { MikroORM } = need(dialect === 'mysql' ? '@mikro-orm/mysql' : '@mikro-orm/postgresql');
  const { ReflectMetadataProvider } = need('@mikro-orm/decorators/legacy');
  const orm = await MikroORM.init({
    clientUrl: dialect === 'mysql' ? process.env.MYSQL_URL : process.env.POSTGRES_URL,
    entities: [...lib.catalogStoreEntities],
    forceUtcTimezone: true,
    ...(dialect === 'mysql' ? { timezone: '+00:00' } : {}),
    metadataProvider: ReflectMetadataProvider,
    allowGlobalContext: true,
    debug: process.env.COUNT ? ['query'] : false,
    logger: (line) =>
      count(
        stripVTControlCharacters(line)
          .replace(/^\[query\] /, '')
          .split(/\s+/)
          .slice(0, 1)
          .join(' ')
          .toLowerCase(),
      ),
  });
  await lib.ensureCatalogSchema(orm);
  const Store = dialect === 'mysql' ? lib.MySqlWarehouseStore : lib.PostgresWarehouseStore;
  return { store: new Store(orm.em), orm, lib, close: () => orm.close(true) };
}

async function openClickHouse() {
  const need = from('store-clickhouse');
  const { createClient } = need('@clickhouse/client');
  const lib = need(join(root, 'packages/store-clickhouse'));
  const client = createClient({
    url: process.env.CLICKHOUSE_URL,
    clickhouse_settings: { date_time_input_format: 'best_effort' },
  });
  await lib.ensureCatalogClickHouseSchema(client);
  for (const method of ['command', 'query', 'insert']) {
    const original = client[method].bind(client);
    client[method] = (input) => {
      const text = String(input.query ?? '').replace(/\s+/g, ' ');
      const verb = /DROP PARTITION|REPLACE PARTITION|count\(\)/i.exec(text)?.[0];
      count(
        method === 'insert'
          ? `insert ${/^catalog_ch/.test(input.table) ? 'record' : 'rows'}`
          : (verb ?? method),
      );
      return original(input);
    };
  }
  return { store: new lib.ClickHouseWarehouseStore(client), close: () => client.close() };
}

async function openDuck() {
  const need = from('store-duckdb');
  const lib = need(join(root, 'packages/store-duckdb'));
  const directory = await mkdtemp(join(tmpdir(), 'bench-duck-'));
  const store = new lib.DuckDbWarehouseStore({ root: directory, threads: 2 });
  return {
    store,
    close: async () => {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const opened =
  engine === 'clickhouse'
    ? await openClickHouse()
    : engine === 'duckdb'
      ? await openDuck()
      : await openSql(engine);
const { store } = opened;
if (opened.lib) {
  // `commit` moves a pointer on the type's own row, so the row has to exist.
  const em = opened.orm.em.fork();
  em.persist(
    em.create(
      opened.lib.ObjectTypeRow,
      {
        name: type.name,
        ownerPrincipalId: 'bench',
        displayName: type.name,
        pluralDisplayName: type.name,
        primaryKey: ['c0'],
        physicalTable: opened.lib.tableFor(type.name),
      },
      { partial: true },
    ),
  );
  await em.flush();
}

async function phase(run) {
  requests.clear();
  counting = true;
  const cpu = process.cpuUsage();
  const start = performance.now();
  await run();
  const ms = performance.now() - start;
  const used = process.cpuUsage(cpu);
  counting = false;
  return {
    ms: Math.round(ms * 10) / 10,
    cpuMs: Math.round((used.user + used.system) / 100) / 10,
    requests: Object.fromEntries([...requests].sort()),
  };
}

await store.ensureType(type);
const load = (snapshotId, n) => async () => {
  for (let batch = 1; batch <= n; batch += 1) {
    await store.write(type, batchRows(batch), {
      snapshotId,
      principalId: 'bench',
      batch,
      labels: { source: 'bench' },
    });
  }
};
await load('warm', 5)();
await store.commit(type, 'warm');
const result = { engine, batches, rows: ROWS };
result.write = await phase(load('one', batches));
let ref;
result.commit = await phase(async () => {
  ref = await store.commit(type, 'one');
});
if (ref.rowCount !== batches * ROWS) throw new Error(`committed ${ref.rowCount} rows`);
await store.commit(type, 'warm');
result.drop = await phase(() => store.dropSnapshot(type, 'one'));
console.log(JSON.stringify(result));
await opened.close();
process.exit(0);
