import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getCrossRepoAssociationStatus,
  getCrossRepoAssociationSummary,
  resetCrossRepoAssociationForTests,
  runCrossRepoAssociationNow,
  scheduleCrossRepoAssociation,
  startCrossRepoAssociationBackfill,
  stopCrossRepoAssociation,
} from '../../src/core/neo4j/cross-repo-coordinator.js';
import { isNeo4jBackendEnabled } from '../../src/core/neo4j/config.js';
import { applyNeo4jSchema } from '../../src/core/neo4j/graph-loader.js';
import { listRegisteredRepos } from '../../src/storage/repo-manager.js';
import { runCrossRepoAssociation } from '../../src/core/neo4j/cross-repo-association.js';
import {
  runCrossRepoAssociationInWorker,
  stopAssociationWorker,
} from '../../src/core/neo4j/association-worker-client.js';

vi.mock('../../src/core/neo4j/config.js', () => ({
  isNeo4jBackendEnabled: vi.fn(() => true),
}));
vi.mock('../../src/core/neo4j/graph-loader.js', () => ({
  applyNeo4jSchema: vi.fn(async () => {}),
}));
vi.mock('../../src/core/neo4j/cross-repo-association.js', () => ({
  runCrossRepoAssociation: vi.fn(async (input: { repoId: string }) => ({
    repoId: input.repoId,
    providerRoutes: 1,
    callers: 1,
    edges: 1,
    candidates: 0,
    updatedAt: '2026-12-24T00:00:00.000Z',
  })),
}));
vi.mock('../../src/core/neo4j/association-worker-client.js', () => ({
  runCrossRepoAssociationInWorker: vi.fn(async (input: { repoId: string }) => ({
    repoId: input.repoId,
    providerRoutes: 1,
    callers: 1,
    edges: 1,
    candidates: 0,
    updatedAt: '2026-12-24T00:00:00.000Z',
  })),
  stopAssociationWorker: vi.fn(async () => {}),
}));
vi.mock('../../src/storage/repo-manager.js', () => ({
  listRegisteredRepos: vi.fn(async () => []),
}));
vi.mock('../../src/core/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

const flush = async () => {
  await vi.advanceTimersByTimeAsync(0);
};

describe('cross-repo association coordinator', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetCrossRepoAssociationForTests();
    vi.clearAllMocks();
    vi.mocked(isNeo4jBackendEnabled).mockReturnValue(true);
    vi.mocked(applyNeo4jSchema).mockResolvedValue(undefined);
    vi.mocked(runCrossRepoAssociationInWorker).mockImplementation(async (input) => ({
      repoId: input.repoId,
      providerRoutes: 1,
      callers: 1,
      edges: 1,
      candidates: 0,
      updatedAt: '2026-12-24T00:00:00.000Z',
    }));
    vi.mocked(stopAssociationWorker).mockResolvedValue(undefined);
    vi.mocked(listRegisteredRepos).mockResolvedValue([]);
  });

  afterEach(async () => {
    await stopCrossRepoAssociation();
    resetCrossRepoAssociationForTests();
    vi.useRealTimers();
  });

  it('does nothing when the Neo4j backend is disabled', async () => {
    vi.mocked(isNeo4jBackendEnabled).mockReturnValue(false);
    expect(scheduleCrossRepoAssociation({ repoId: 'dev-a', repoPath: '/repos/a' })).toBe(false);
    startCrossRepoAssociationBackfill();
    await flush();
    expect(runCrossRepoAssociation).not.toHaveBeenCalled();
    expect(runCrossRepoAssociationInWorker).not.toHaveBeenCalled();
    expect(listRegisteredRepos).not.toHaveBeenCalled();
    expect(await runCrossRepoAssociationNow({ repoId: 'dev-a', repoPath: '/repos/a' })).toBeNull();
  });

  it('serializes queued repositories, deduplicates, and applies schema once', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const order: string[] = [];
    vi.mocked(runCrossRepoAssociationInWorker).mockImplementation(async (input) => {
      order.push(input.repoId);
      if (input.repoId === 'dev-a') await firstGate;
      return {
        repoId: input.repoId,
        providerRoutes: 1,
        callers: 1,
        edges: 1,
        candidates: 0,
        updatedAt: '2026-12-24T00:00:00.000Z',
      };
    });

    expect(scheduleCrossRepoAssociation({ repoId: 'dev-a', repoPath: '/repos/a' })).toBe(true);
    expect(scheduleCrossRepoAssociation({ repoId: 'dev-b', repoPath: '/repos/b' })).toBe(true);
    expect(scheduleCrossRepoAssociation({ repoId: 'dev-a', repoPath: '/repos/a' })).toBe(false);
    await flush();
    expect(order).toEqual(['dev-a']);
    expect(getCrossRepoAssociationStatus('dev-a').state).toBe('updating');
    expect(getCrossRepoAssociationStatus('dev-b').state).toBe('queued');
    expect(getCrossRepoAssociationSummary()).toMatchObject({ state: 'updating', updating: 1, queued: 1 });

    releaseFirst();
    await flush();
    expect(order).toEqual(['dev-a', 'dev-b']);
    expect(runCrossRepoAssociation).not.toHaveBeenCalled();
    expect(getCrossRepoAssociationStatus('dev-a')).toMatchObject({
      state: 'ready',
      attempts: 1,
      lastUpdatedAt: '2026-12-24T00:00:00.000Z',
    });
    expect(getCrossRepoAssociationStatus('dev-b').state).toBe('ready');
    expect(getCrossRepoAssociationSummary()).toMatchObject({ state: 'ready', ready: 2 });
    expect(applyNeo4jSchema).toHaveBeenCalledTimes(1);
  });

  it('retries failed syncs with exponential backoff until success', async () => {
    let attempts = 0;
    vi.mocked(runCrossRepoAssociationInWorker).mockImplementation(async (input) => {
      attempts += 1;
      if (attempts < 3) throw new Error(`boom-${attempts}`);
      return {
        repoId: input.repoId,
        providerRoutes: 1,
        callers: 1,
        edges: 1,
        candidates: 0,
        updatedAt: '2026-12-24T00:00:00.000Z',
      };
    });

    scheduleCrossRepoAssociation({ repoId: 'dev-a', repoPath: '/repos/a' });
    await flush();
    expect(attempts).toBe(1);
    expect(getCrossRepoAssociationStatus('dev-a')).toMatchObject({
      state: 'failed',
      attempts: 1,
      lastError: 'boom-1',
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(attempts).toBe(2);
    expect(getCrossRepoAssociationStatus('dev-a').state).toBe('failed');

    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(attempts).toBe(3);
    expect(getCrossRepoAssociationStatus('dev-a').state).toBe('ready');
    expect(getCrossRepoAssociationStatus('dev-a').lastError).toBeUndefined();
  });

  it('stops retrying after three failed retries and reports failed', async () => {
    vi.mocked(runCrossRepoAssociationInWorker).mockRejectedValue(new Error('offline'));
    scheduleCrossRepoAssociation({ repoId: 'dev-a', repoPath: '/repos/a' });
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    await vi.advanceTimersByTimeAsync(4000);
    await flush();
    expect(runCrossRepoAssociationInWorker).toHaveBeenCalledTimes(4);
    expect(getCrossRepoAssociationStatus('dev-a')).toMatchObject({
      state: 'failed',
      attempts: 4,
      lastError: 'offline',
    });
    expect(getCrossRepoAssociationSummary()).toMatchObject({ state: 'failed', failed: 1 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(runCrossRepoAssociationInWorker).toHaveBeenCalledTimes(4);
  });

  it('retries runCrossRepoAssociationNow before surfacing failure', async () => {
    vi.mocked(runCrossRepoAssociation).mockRejectedValue(new Error('offline'));
    const assertion = expect(
      runCrossRepoAssociationNow({ repoId: 'dev-a', repoPath: '/repos/a' }),
    ).rejects.toThrow('offline');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(4000);
    await assertion;
    expect(runCrossRepoAssociation).toHaveBeenCalledTimes(4);
  });

  it('backfills all registered repositories without blocking', async () => {
    vi.mocked(listRegisteredRepos).mockResolvedValue([
      { name: 'dev-a', path: '/repos/a' } as any,
      { name: 'dev-b', path: '/repos/b' } as any,
    ]);
    startCrossRepoAssociationBackfill();
    startCrossRepoAssociationBackfill();
    await flush();
    expect(runCrossRepoAssociationInWorker).toHaveBeenCalledTimes(2);
    expect(listRegisteredRepos).toHaveBeenCalledTimes(1);
  });

  it('stop clears pending retry timers', async () => {
    vi.mocked(runCrossRepoAssociationInWorker).mockRejectedValue(new Error('offline'));
    scheduleCrossRepoAssociation({ repoId: 'dev-a', repoPath: '/repos/a' });
    await flush();
    expect(runCrossRepoAssociationInWorker).toHaveBeenCalledTimes(1);
    await stopCrossRepoAssociation();
    expect(stopAssociationWorker).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runCrossRepoAssociationInWorker).toHaveBeenCalledTimes(1);
  });

  it('stop aborts the active worker job instead of waiting forever', async () => {
    let rejectActive!: (error: Error) => void;
    vi.mocked(runCrossRepoAssociationInWorker).mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectActive = reject;
        }),
    );
    vi.mocked(stopAssociationWorker).mockImplementation(async () => {
      rejectActive(new Error('worker stopped'));
    });
    scheduleCrossRepoAssociation({ repoId: 'dev-a', repoPath: '/repos/a' });
    await flush();
    expect(getCrossRepoAssociationStatus('dev-a').state).toBe('updating');

    await stopCrossRepoAssociation();
    expect(stopAssociationWorker).toHaveBeenCalledTimes(1);
    expect(getCrossRepoAssociationStatus('dev-a')).toMatchObject({
      state: 'failed',
      lastError: 'worker stopped',
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runCrossRepoAssociationInWorker).toHaveBeenCalledTimes(1);
  });
});
