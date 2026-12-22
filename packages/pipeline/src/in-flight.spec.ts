import { describe, expect, it } from 'vitest';
import { eachInFlight, readAhead } from './in-flight';

const tick = (ms = 1) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A call that records how many of its kind overlap, and what is still running. */
function tracked(work: (index: number) => Promise<unknown> = () => tick()) {
  const state = { running: 0, most: 0, started: [] as number[], finished: [] as number[] };
  const call = async (index: number) => {
    state.started.push(index);
    state.running += 1;
    state.most = Math.max(state.most, state.running);
    try {
      await work(index);
      state.finished.push(index);
      return index;
    } finally {
      state.running -= 1;
    }
  };
  return { state, call };
}

describe('readAhead', () => {
  it('yields in order, however the reads finish', async () => {
    const { call } = tracked((index) => tick(index % 2 === 0 ? 6 : 1));
    const seen: number[] = [];
    for await (const item of readAhead(7, 3, call)) seen.push(item);
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('never starts more than `ahead` past the item being worked on', async () => {
    const { state, call } = tracked();
    for await (const item of readAhead(10, 1, call)) {
      await tick(2);
      expect(state.started.length).toBeLessThanOrEqual(item + 2);
    }
    expect(state.started).toHaveLength(10);
  });

  it('reports a failed read in its turn, after the good ones before it', async () => {
    const { state, call } = tracked((index) =>
      index === 2 ? Promise.reject(new Error('read 2')) : tick(),
    );
    const seen: number[] = [];
    await expect(async () => {
      for await (const item of readAhead(6, 2, call)) seen.push(item);
    }).rejects.toThrow('read 2');
    expect(seen).toEqual([0, 1]);
    expect(state.running).toBe(0);
  });

  it('leaves nothing running when the consumer fails', async () => {
    const { state, call } = tracked(() => tick(5));
    await expect(async () => {
      for await (const item of readAhead(6, 2, call)) throw new Error(`write ${item}`);
    }).rejects.toThrow('write 0');
    expect(state.running).toBe(0);
    expect(state.started).toEqual([0, 1, 2]);
  });

  it('yields nothing for nothing', async () => {
    const { state, call } = tracked();
    for await (const _ of readAhead(0, 1, call)) expect.unreachable();
    expect(state.started).toEqual([]);
  });
});

describe('eachInFlight', () => {
  it('runs everything, at most `limit` at a time', async () => {
    const { state, call } = tracked();
    await eachInFlight(11, 4, call);
    expect(state.finished.toSorted((a, b) => a - b)).toEqual(
      Array.from({ length: 11 }, (_, i) => i),
    );
    expect(state.most).toBe(4);
  });

  it('throws only once the calls already started have settled, and starts no more', async () => {
    // The property a retry depends on: a write still in flight after the node
    // has failed would land on top of the attempt that follows.
    const { state, call } = tracked((index) =>
      index === 1 ? Promise.reject(new Error('write 1')) : tick(10),
    );
    await expect(eachInFlight(20, 4, call)).rejects.toThrow('write 1');
    expect(state.running).toBe(0);
    expect(state.finished).toEqual([0, 2, 3]);
    expect(state.started).toEqual([0, 1, 2, 3]);
  });
});
