import '../helpers/mock-analysis-host.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobManager, analyzeTimeoutConfig } from '../../src/server/analyze-job.js';

const runFullAnalysisMock = vi.fn();

vi.mock('../../src/core/run-analyze.js', () => ({
  runFullAnalysis: runFullAnalysisMock,
}));

vi.mock('../../src/core/lbug/lbug-adapter.js', () => ({
  closeLbug: vi.fn(async () => undefined),
  closeLbugBeforeExit: vi.fn(async () => undefined),
  isLbugReady: vi.fn(() => false),
}));

vi.mock('../../src/storage/repo-manager.js', () => ({
  loadMeta: vi.fn(async () => null),
  getStoragePaths: vi.fn(() => ({
    storagePath: '.gitnexus',
    lbugPath: '.gitnexus/lbug',
    metaPath: '.gitnexus/gitnexus.json',
  })),
  getGlobalRegistryPath: vi.fn(() => 'registry.json'),
  RegistryNameCollisionError: class RegistryNameCollisionError extends Error {},
  AnalysisNotFinalizedError: class AnalysisNotFinalizedError extends Error {},
  assertAnalysisFinalized: vi.fn(async () => undefined),
}));

vi.mock('../../src/storage/git.js', () => ({
  getGitRoot: vi.fn(() => '/repo'),
  hasGitDir: vi.fn(() => true),
}));

vi.mock('../../src/core/ingestion/utils/max-file-size.js', () => ({
  getMaxFileSizeBannerMessage: vi.fn(() => null),
}));

describe('analyzeCommand worker timeout validation', () => {
  // analyzeCommand now snapshot/restores GITNEXUS_* env vars, so the value
  // observed *after* the call is the pre-call baseline — not what the CLI
  // wrote. Tests that need to verify "the env was set for the downstream
  // call" must capture it inside the runFullAnalysisMock implementation.
  const ORIGINAL_TIMEOUT = process.env.GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS;
  const ORIGINAL_NODE_OPTIONS = process.env.NODE_OPTIONS;

  beforeEach(() => {
    vi.resetModules();
    runFullAnalysisMock.mockReset();
    process.exitCode = undefined;
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=8192`.trim();
  });

  afterEach(() => {
    if (ORIGINAL_NODE_OPTIONS === undefined) {
      delete process.env.NODE_OPTIONS;
    } else {
      process.env.NODE_OPTIONS = ORIGINAL_NODE_OPTIONS;
    }
  });

  it.each(['0', 'abc', '-5', 'Infinity'])(
    'rejects invalid --worker-timeout value %s before analysis starts',
    async (workerTimeout) => {
      // Import _captureLogger from the SAME module instance analyze.js will
      // see — vi.resetModules() in beforeEach invalidates the singleton.
      const { _captureLogger } = await import('../../src/core/logger.js');
      const cap = _captureLogger();
      const { analyzeCommand } = await import('../../src/cli/analyze.js');

      await analyzeCommand(undefined, { workerTimeout });

      expect(process.exitCode).toBe(1);
      expect(
        cap.records().some((r) => r.msg === '  --worker-timeout must be at least 1 second.\n'),
      ).toBe(true);
      expect(runFullAnalysisMock).not.toHaveBeenCalled();
      cap.restore();
    },
  );

  it.each([
    ['2', 2000],
    ['1.5', 1500],
    ['1e308', 0x7fffffff],
  ] as const)(
    'sets the worker timeout for %s seconds during analysis and restores it after',
    async (seconds, expectedMs) => {
      const { resolveWorkerPoolOptions } =
        await import('../../src/core/ingestion/workers/worker-pool.js');
      const { analyzeCommand } = await import('../../src/cli/analyze.js');
      let timeoutAtCallTime: number | undefined;
      runFullAnalysisMock.mockImplementation(async () => {
        timeoutAtCallTime = resolveWorkerPoolOptions().subBatchIdleTimeoutMs;
        return {
          repoName: 'repo',
          repoPath: '/repo',
          stats: {},
          alreadyUpToDate: true,
        };
      });

      await analyzeCommand(undefined, { workerTimeout: seconds });

      // Downstream sees the parsed milliseconds value during the call.
      expect(timeoutAtCallTime).toBe(expectedMs);
      expect(runFullAnalysisMock).toHaveBeenCalled();
      // After the call, the snapshot/restore wrapper has reset the env so a
      // subsequent analyzeCommand invocation in the same host (or test
      // process) doesn't inherit the previous call's worker timeout. This
      // is the env-leak fix from PR #1693 review (B2).
      expect(process.env.GITNEXUS_WORKER_SUB_BATCH_TIMEOUT_MS).toBe(ORIGINAL_TIMEOUT);
    },
  );
});

describe('analyze job timeout diagnostics (T14)', () => {
  const ORIGINAL_ANALYZE_TIMEOUT = process.env.GITNEXUS_ANALYZE_TIMEOUT_MS;

  const restoreTimeoutEnv = (): void => {
    if (ORIGINAL_ANALYZE_TIMEOUT === undefined) delete process.env.GITNEXUS_ANALYZE_TIMEOUT_MS;
    else process.env.GITNEXUS_ANALYZE_TIMEOUT_MS = ORIGINAL_ANALYZE_TIMEOUT;
  };

  afterEach(() => {
    restoreTimeoutEnv();
    vi.useRealTimers();
  });

  it.each([
    ['unset', undefined, 1_800_000, 'default'],
    ['empty', '', 1_800_000, 'default'],
    ['invalid', 'abc', 1_800_000, 'invalid-env-fallback'],
    ['negative', '-1', 1_800_000, 'invalid-env-fallback'],
    ['disabled', '0', 0, 'env'],
    ['explicit', '7200000', 7_200_000, 'env'],
  ])('resolves %s to %d ms from %s', (_label, raw, ms, source) => {
    if (raw === undefined) delete process.env.GITNEXUS_ANALYZE_TIMEOUT_MS;
    else process.env.GITNEXUS_ANALYZE_TIMEOUT_MS = raw;

    expect(analyzeTimeoutConfig()).toEqual({ ms, source });
  });

  it('keeps a job alive past 30 minutes when the limit is disabled', () => {
    vi.useFakeTimers();
    process.env.GITNEXUS_ANALYZE_TIMEOUT_MS = '0';
    const manager = new JobManager();
    try {
      const job = manager.createJob({ repoPath: '/tmp/repo' });
      vi.advanceTimersByTime(24 * 60 * 60_000);
      expect(manager.getJob(job.id)?.status).toBe('queued');
      expect(manager.hasPendingCancel(job.id)).toBe(false);
    } finally {
      manager.dispose();
    }
  });

  it('names the env var, the active source, and the disable switch in the failure', () => {
    vi.useFakeTimers();
    process.env.GITNEXUS_ANALYZE_TIMEOUT_MS = '60000';
    const manager = new JobManager();
    try {
      const job = manager.createJob({ repoPath: '/tmp/repo' });
      vi.advanceTimersByTime(60_001);
      const error = manager.getJob(job.id)?.error ?? '';
      expect(error).toContain('GITNEXUS_ANALYZE_TIMEOUT_MS');
      expect(error).toContain('set via GITNEXUS_ANALYZE_TIMEOUT_MS');
      expect(error).toContain('0 to disable the limit');
    } finally {
      manager.dispose();
    }
  });

  it('labels an invalid value as falling back to the default', () => {
    vi.useFakeTimers();
    process.env.GITNEXUS_ANALYZE_TIMEOUT_MS = 'abc';
    const manager = new JobManager();
    try {
      const job = manager.createJob({ repoPath: '/tmp/repo' });
      vi.advanceTimersByTime(30 * 60_000 + 1);
      expect(manager.getJob(job.id)?.error).toContain('is invalid, using the default');
    } finally {
      manager.dispose();
    }
  });
});
