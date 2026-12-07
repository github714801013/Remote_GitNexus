/**
 * 巡检的入队前分类与失败后重试（T11/T12）。
 *
 * 行为直接对着 `stale-analyze-storage` 的导出断言：inspect/bind/enqueue 全部
 * 注入，因此这里验证的是外部可观察行为，而不是 api.ts 的源码形状。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  handleStaleAnalyzeFailure,
  prepareStaleAnalyzeStorage,
  type StaleAnalyzeLog,
} from '../../src/server/stale-analyze-storage.js';
import type { RegistryEntry } from '../../src/storage/repo-manager.js';
import type { StorageInspection } from '../../src/storage/storage-resolver.js';

const ENTRY = {
  name: 'fixture-repo',
  path: '/tmp/fixture-repo',
  storagePath: '/tmp/fixture-storage',
  indexedAt: '2026-01-01T00:00:00.000Z',
  lastCommit: 'a'.repeat(40),
} satisfies RegistryEntry;

const inspection = (state: StorageInspection['state'], reason?: string): StorageInspection => ({
  repoPath: ENTRY.path,
  storagePath: ENTRY.storagePath,
  state,
  hasCodeIndexDB: state === 'owned' || state === 'unowned' || state === 'foreign',
  ...(reason ? { reason } : {}),
});

const silentLog = (): StaleAnalyzeLog => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

const depsFor = (inspectionResult: StorageInspection | Error, bound = true) => {
  const log = silentLog();
  return {
    log,
    deps: {
      inspectStorage: vi.fn(async () => {
        if (inspectionResult instanceof Error) throw inspectionResult;
        return inspectionResult;
      }),
      bindLegacyStorage: vi.fn(async () => bound),
      markFailed: vi.fn(),
      log,
    },
  };
};

const PARAMS = { repoName: ENTRY.name, force: false };

describe('prepareStaleAnalyzeStorage (T11/T12)', () => {
  it('blocks foreign storage, records it for this round and never binds', async () => {
    const { deps, log } = depsFor(inspection('foreign'));

    await expect(prepareStaleAnalyzeStorage(ENTRY, deps)).resolves.toBe('blocked');

    expect(deps.markFailed).toHaveBeenCalledWith(ENTRY.path);
    expect(deps.bindLegacyStorage).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'blocked' }),
      expect.stringContaining('foreign'),
    );
  });

  it('binds unowned external storage once and stays ready for enqueueing', async () => {
    const unowned = inspection('unowned');
    const { deps, log } = depsFor(unowned);

    await expect(prepareStaleAnalyzeStorage(ENTRY, deps)).resolves.toBe('ready');

    expect(deps.bindLegacyStorage).toHaveBeenCalledTimes(1);
    expect(deps.bindLegacyStorage).toHaveBeenCalledWith(unowned);
    expect(deps.markFailed).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ bound: true }),
      expect.stringContaining('bound'),
    );
  });

  it('stays ready when unowned binding conditions are not met', async () => {
    const { deps, log } = depsFor(inspection('unowned'), false);

    await expect(prepareStaleAnalyzeStorage(ENTRY, deps)).resolves.toBe('ready');

    expect(deps.markFailed).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ bound: false }),
      expect.stringContaining('conditions not met'),
    );
  });

  it('stays ready when the inspection throws', async () => {
    const { deps } = depsFor(new Error('EACCES'));

    await expect(prepareStaleAnalyzeStorage(ENTRY, deps)).resolves.toBe('ready');

    expect(deps.bindLegacyStorage).not.toHaveBeenCalled();
  });

  it('stays ready when binding throws', async () => {
    const { deps, log } = depsFor(inspection('unowned'));
    deps.bindLegacyStorage.mockRejectedValueOnce(new Error('disk full'));

    await expect(prepareStaleAnalyzeStorage(ENTRY, deps)).resolves.toBe('ready');

    expect(deps.markFailed).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'unowned' }),
      'legacy external storage binding failed before stale index analyze',
    );
  });
});

describe('handleStaleAnalyzeFailure (T11/T12)', () => {
  const failureDeps = (
    inspectionResult: StorageInspection | Error,
    bound = true,
    retry: { done: Promise<void> } = { done: Promise.resolve() },
  ) => {
    const { deps, log } = depsFor(inspectionResult, bound);
    return {
      log,
      deps: {
        ...deps,
        enqueueRetry: vi.fn(() => retry),
        isAlreadyInProgress: vi.fn(() => false),
      },
    };
  };

  it('does not retry foreign storage failures', async () => {
    const { deps } = failureDeps(inspection('foreign'));

    await expect(handleStaleAnalyzeFailure(ENTRY, PARAMS, deps)).resolves.toBe('blocked');

    expect(deps.enqueueRetry).not.toHaveBeenCalled();
    expect(deps.markFailed).not.toHaveBeenCalled();
  });

  it('leaves owned storage failures to the normal failure path', async () => {
    const { deps } = failureDeps(inspection('owned'));

    await expect(handleStaleAnalyzeFailure(ENTRY, PARAMS, deps)).resolves.toBe('other');

    expect(deps.bindLegacyStorage).not.toHaveBeenCalled();
    expect(deps.enqueueRetry).not.toHaveBeenCalled();
  });

  it('does not retry when unowned binding is unsuccessful', async () => {
    const { deps, log } = failureDeps(inspection('unowned', 'unbound metadata'), false);

    await expect(handleStaleAnalyzeFailure(ENTRY, PARAMS, deps)).resolves.toBe('other');

    expect(deps.enqueueRetry).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'unbound metadata' }),
      'stale index analyze not retried: legacy storage binding conditions not met',
    );
  });

  it('retries exactly once after binding unowned storage', async () => {
    const { deps } = failureDeps(inspection('unowned'));

    await expect(handleStaleAnalyzeFailure(ENTRY, PARAMS, deps)).resolves.toBe('retried');

    expect(deps.enqueueRetry).toHaveBeenCalledTimes(1);
    expect(deps.enqueueRetry).toHaveBeenCalledWith(ENTRY.path, PARAMS);
  });

  it('records a failed retry for this round', async () => {
    const failedRetry = { done: Promise.reject(new Error('retry exploded')) };
    const { deps, log } = failureDeps(inspection('unowned'), true, failedRetry);

    await expect(handleStaleAnalyzeFailure(ENTRY, PARAMS, deps)).resolves.toBe('retried');
    await vi.waitFor(() => expect(deps.markFailed).toHaveBeenCalledWith(ENTRY.path));

    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'unowned' }),
      'stale index refresh retry failed',
    );
  });

  it('does not record a retry skipped because analysis is already in progress', async () => {
    const skipped = { done: Promise.reject(new Error('Analysis already in progress')) };
    const { deps, log } = failureDeps(inspection('unowned'), true, skipped);
    deps.isAlreadyInProgress.mockReturnValue(true);

    await expect(handleStaleAnalyzeFailure(ENTRY, PARAMS, deps)).resolves.toBe('retried');
    await vi.waitFor(() => expect(log.debug).toHaveBeenCalled());

    expect(deps.markFailed).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });
});
