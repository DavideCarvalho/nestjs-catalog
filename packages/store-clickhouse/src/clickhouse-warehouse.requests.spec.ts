import type { ClickHouseClient } from '@clickhouse/client';
import type { CatalogObjectTypeDef } from '@dudousxd/nestjs-catalog';
import { describe, expect, it } from 'vitest';
import { ClickHouseWarehouseStore } from './clickhouse-warehouse.store';

/**
 * How many requests a load costs, against a client that only records them.
 *
 * What the statements DO is `clickhouse-warehouse.db.spec.ts`'s question and
 * needs a server. How MANY there are is not visible in any answer a store gives,
 * so it is pinned here.
 */

const type = {
  name: 'Part',
  apiVersion: 'v1',
  label: 'Part',
  primaryKey: ['id'],
  properties: [{ name: 'id', label: 'id', type: 'string' }],
} as unknown as CatalogObjectTypeDef;

function harness(options: { batches?: number[]; rows?: number } = {}) {
  const sent: string[] = [];
  const records = new Map<string, Record<string, unknown>>();
  const total = options.rows ?? 0;
  const snapshotRecords = (id: unknown) =>
    [...records.values()].filter((record) => id === undefined || record.snapshot_id === id);
  /** First match wins, so the bookkeeping table is told apart before the counts are. */
  const answers: Array<[RegExp, (params: Record<string, unknown>) => unknown[]]> = [
    [/catalog_ch_snapshot/, (params) => snapshotRecords(params.s)],
    [/DISTINCT.*stage/, () => []],
    [/DISTINCT/, () => (options.batches ?? []).map((batch) => ({ batch }))],
    [/GROUP BY/, () => [...records.keys()].map((snapshot) => ({ snapshot, total }))],
    [/count\(\)/, () => [{ total }]],
  ];
  const answer = (query: string, params: Record<string, unknown> = {}): unknown[] =>
    answers.find(([pattern]) => pattern.test(query.replace(/\s+/g, ' ')))?.[1](params) ?? [];
  const client = {
    query: async (input: { query: string; query_params?: Record<string, unknown> }) => {
      sent.push(input.query.replace(/\s+/g, ' ').trim());
      return { json: async () => answer(input.query, input.query_params) };
    },
    command: async (input: { query: string }) => {
      sent.push(input.query.replace(/\s+/g, ' ').trim());
    },
    insert: async (input: { table: string; values: Array<Record<string, unknown>> }) => {
      sent.push(`INSERT ${input.table}`);
      if (input.table === 'catalog_ch_snapshot') {
        for (const value of input.values) records.set(String(value.snapshot_id), value);
      }
    },
  } as unknown as ClickHouseClient;
  const store = new ClickHouseWarehouseStore(client, client, {});
  // The layout guard reads the server's own catalogue, which is not under test.
  (store as unknown as { ensured: Set<string> }).ensured.add('obj_part');
  const write = (batch: number) =>
    store.write(type, [{ id: `p${batch}` }], { snapshotId: 's1', principalId: 'ana', batch });
  const count = (pattern: RegExp) => sent.filter((query) => pattern.test(query)).length;
  return { store, sent, records, write, count };
}

describe('what a load asks of ClickHouse', () => {
  it('neither counts the snapshot nor rewrites its record on every batch', async () => {
    const { write, count, records } = harness();
    for (let batch = 1; batch <= 5; batch += 1) await write(batch);

    expect(count(/count\(\)/)).toBe(0);
    expect(count(/INSERT catalog_ch_snapshot/)).toBe(1);
    expect(records.get('s1')).toMatchObject({ row_count: 0, committed: 0 });
  });

  it('counts at the commit, and records that number', async () => {
    const { store, write, records } = harness({ rows: 7 });
    await write(1);
    const ref = await store.commit(type, 's1');

    expect(ref.rowCount).toBe(7);
    expect(records.get('s1')).toMatchObject({ row_count: 7, committed: 1 });
  });

  it('counts again when a batch lands in a committed snapshot', async () => {
    const { store, write, count, records } = harness({ rows: 7 });
    await write(1);
    await store.commit(type, 's1');
    const before = count(/count\(\)/);
    records.set('s1', { ...records.get('s1'), row_count: 1 });
    await write(2);

    expect(count(/count\(\)/)).toBe(before + 1);
    expect(records.get('s1')).toMatchObject({ row_count: 7 });
  });

  it('reports a live count for a snapshot still loading, in one statement', async () => {
    // The row-count bound reads this number before the commit. A placeholder
    // zero reaching it would refuse every load as a collapse.
    const { store, write, count } = harness({ rows: 7 });
    await write(1);

    expect((await store.listSnapshots(type))[0]?.rowCount).toBe(7);
    expect((await store.listSnapshotsWithRows(type))[0]?.rowCount).toBe(7);
    expect((await store.findSnapshot(type, 's1'))?.rowCount).toBe(7);
    expect(count(/GROUP BY/)).toBe(3);

    await store.commit(type, 's1');
    await store.listSnapshots(type);
    expect(count(/GROUP BY/)).toBe(3);
  });

  it('drops a snapshot in a bounded number of statements, not one per batch', async () => {
    const batches = [-1, ...Array.from({ length: 450 }, (_, index) => index + 1)];
    const { store, write, sent, count } = harness({ batches, rows: 7 });
    await write(1);
    const before = count(/DROP PARTITION/);
    await store.dropSnapshot(type, 's1');

    const drops = sent.filter((query) => query.includes('DROP PARTITION')).slice(before);
    expect(drops).toHaveLength(3);
    expect(drops.flatMap((query) => query.match(/DROP PARTITION/g) ?? [])).toHaveLength(451);
    expect(drops[0]).toContain('DROP PARTITION tuple({s:String}, -1)');
  });
});
