// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: a script run by hand, never a turbo task
/**
 * One whole workflow run — inline source, batch transform, filter, sink — over a real SQL stage store and warehouse.
 *
 *   BENCH_ROOT=/path/to/checkout node bench/pipeline.mjs <mysql|postgres> [rows]
 *
 * RTT_MS adds a one-way delay to every store call, standing in for a database that is not on
 * localhost. Prints one JSON line: time, client CPU, peak heap over the run, calls per store.
 */
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import v8 from 'node:v8';

const root = resolve(process.env.BENCH_ROOT ?? join(import.meta.dirname, '..'));
const dialect = process.argv[2] ?? 'mysql';
const ROWS = Number(process.argv[3] ?? 20_000);
const RTT_MS = Number(process.env.RTT_MS ?? 0);
const sql = createRequire(join(root, 'packages/store-mikro-orm/package.json'));
sql('reflect-metadata');
const lib = sql(join(root, 'packages/store-mikro-orm'));
const { WorkflowRunnerService } = createRequire(join(root, 'packages/pipeline/package.json'))(
  join(root, 'packages/pipeline'),
);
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
const pipeline = new (
  dialect === 'mysql'
    ? lib.MySqlPipelineStore
    : (lib.PostgresPipelineStore ?? lib.MySqlPipelineStore)
)(orm.em);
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
const workflow = {
  id: 'wf',
  name: 'Bench',
  nodes: [
    { id: 'src', kind: 'source', name: 'Rows', sourceKind: 'inline', config: { records } },
    { id: 'shape', kind: 'transform', name: 'Shape', transformId: 't' },
    {
      id: 'keep',
      kind: 'filter',
      name: 'Keep',
      predicate: { kind: 'compare', column: 'c1', operator: 'greaterThanOrEqual', value: 0 },
      narrows: [type.name],
    },
    { id: 'load', kind: 'sink', name: 'Load', targetType: type.name },
  ],
  edges: [
    { from: 'src', to: 'shape' },
    { from: 'shape', to: 'keep' },
    { from: 'keep', to: 'load' },
  ],
  status: 'ready',
  enabled: true,
  version: 1,
  graphHash: 'abcdef0123456789',
  targetType: type.name,
  createdBy: 'bench',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const calls = {};
const timed =
  (name, run) =>
  async (...args) => {
    calls[name] = (calls[name] ?? 0) + 1;
    if (RTT_MS) await sleep(RTT_MS);
    return run(...args);
  };
const runs = [];
const store = {
  listWorkflows: async () => [workflow],
  getWorkflow: async () => workflow,
  getTransform: async () => ({
    id: 't',
    name: 'Shape',
    language: 'javascript',
    version: 1,
    code: '',
    createdBy: 'b',
  }),
  getConnector: async () => undefined,
  getConnection: async () => undefined,
  saveConnectorState: async () => undefined,
  saveWorkflow: async () => workflow,
  publishWorkflow: async () => workflow,
  saveWorkflowSchedule: async () => workflow,
  connectorsUsingWorkflow: async () => [],
  readStage: timed('readStage', (ref) => pipeline.readStage(ref)),
  writeStage: timed('writeStage', (input) => pipeline.writeStage(input)),
  dropStages: (id) => pipeline.dropStages(id),
  startRun: async (input) => {
    const run = {
      id: `run-${runs.length}`,
      ...input,
      status: 'running',
      logs: [],
      startedAt: new Date().toISOString(),
    };
    runs.push(run);
    return run;
  },
  finishRun: async (id, outcome) =>
    Object.assign(
      runs.find((run) => run.id === id),
      outcome,
    ),
  listRuns: async () => runs,
};
// The subprocess is not what is under test, so it hands back what it was given.
const transforms = { run: async (_transform, rows) => ({ rows, logs: [], elapsedMs: 0 }) };
let written = 0;
const publish = {
  appendRowsAsSystem: timed(
    'warehouseWrite',
    async (principalId, _type, snapshotId, rows, labels, batch) => {
      const result = await warehouse.write(type, rows, { snapshotId, principalId, batch, labels });
      written += result.written;
      return result;
    },
  ),
  commitAsSystem: async (principalId, _type, id) => ({
    id,
    rowCount: written,
    createdAt: '',
    principalId,
  }),
};
const service = new WorkflowRunnerService(store, transforms, publish);
let peak = 0;
const sampler = setInterval(() => {
  peak = Math.max(peak, v8.getHeapStatistics().used_heap_size);
}, 5);
globalThis.gc?.();
const before = v8.getHeapStatistics().used_heap_size;
const cpu = process.cpuUsage();
const start = performance.now();
await service.runInline({
  workflow,
  connectorId: 'c',
  principalId: 'bench',
  snapshotId: `flow-${process.pid}`,
});
const ms = performance.now() - start;
const used = process.cpuUsage(cpu);
clearInterval(sampler);
if (written !== ROWS)
  throw new Error(`wrote ${written} of ${ROWS}: ${runs.at(-1)?.logs.join('; ')}`);
console.log(
  JSON.stringify({
    dialect,
    rows: ROWS,
    rttMs: RTT_MS,
    ms: Math.round(ms),
    cpuMs: Math.round((used.user + used.system) / 1000),
    peakHeapMb: Math.round((peak - before) / 1e5) / 10,
    calls,
  }),
);
await orm.close(true);
process.exit(0);
