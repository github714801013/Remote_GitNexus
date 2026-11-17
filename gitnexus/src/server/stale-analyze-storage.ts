/**
 * 巡检触发的 stale analyze 在入队前后的存储归属分类。
 *
 * 抽成依赖注入模块，使 foreign 拦截与 unowned 绑定后单次重试的行为可以脱离
 * `createApiServer` 闭包直接断言；api.ts 只负责把真实的 inspect/bind/enqueue
 * 接进来。
 */

import type { RegistryEntry } from '../storage/repo-manager.js';
import type { StorageInspection } from '../storage/storage-resolver.js';

/** 只用到四档日志，避免模块依赖 pino 的具体类型。 */
export interface StaleAnalyzeLog {
  debug: (fields: object, message: string) => void;
  info: (fields: object, message: string) => void;
  warn: (fields: object, message: string) => void;
  error: (fields: object, message: string) => void;
}

export interface StaleAnalyzeInspectionDeps {
  inspectStorage: (storagePath: string, repoPath: string) => Promise<StorageInspection>;
  bindLegacyStorage: (inspection: StorageInspection) => Promise<boolean>;
  /** 本轮不再参与巡检（进程内集合，下一轮巡检会清空）。 */
  markFailed: (repoPath: string) => void;
  log: StaleAnalyzeLog;
}

export type StaleAnalyzeStorageGate = 'ready' | 'blocked';
export type StaleAnalyzeFailureOutcome = 'retried' | 'blocked' | 'other';

interface Retryable {
  done: Promise<void>;
}

const blockForeignStorage = (
  entry: RegistryEntry,
  deps: Pick<StaleAnalyzeInspectionDeps, 'log'>,
): 'blocked' => {
  deps.log.warn(
    {
      repo: entry.name,
      path: entry.path,
      state: 'blocked',
      reason: 'storage metadata identifies another repository',
    },
    'stale index analyze blocked: foreign storage',
  );
  return 'blocked';
};

/**
 * 巡检候选入队前分类：inspect 失败按可继续处理；foreign 直接 blocked 并计入
 * 本轮失败集合；unowned 先尝试安全绑定，失败或证据不足仍放行（交给 analyze
 * 自身的存储预检给出最终答案）。
 */
export const prepareStaleAnalyzeStorage = async (
  entry: RegistryEntry,
  deps: StaleAnalyzeInspectionDeps,
): Promise<StaleAnalyzeStorageGate> => {
  const inspection = await deps.inspectStorage(entry.storagePath, entry.path).catch(() => null);
  if (!inspection) return 'ready';
  if (inspection.state === 'foreign') {
    deps.markFailed(entry.path);
    return blockForeignStorage(entry, deps);
  }
  if (inspection.state === 'unowned') {
    try {
      const bound = await deps.bindLegacyStorage(inspection);
      deps.log.info(
        { repo: entry.name, path: entry.path, state: 'unowned', bound },
        bound
          ? 'legacy external storage bound before stale index analyze'
          : 'legacy external storage binding conditions not met',
      );
    } catch (err) {
      deps.log.warn(
        { err, repo: entry.name, path: entry.path, state: 'unowned' },
        'legacy external storage binding failed before stale index analyze',
      );
    }
  }
  return 'ready';
};

export interface StaleAnalyzeFailureDeps<TParams> extends StaleAnalyzeInspectionDeps {
  enqueueRetry: (repoPath: string, params: TParams) => Retryable;
  isAlreadyInProgress: (error: unknown) => boolean;
}

/**
 * 分析失败后按 unowned/foreign/其他分类；unowned 绑定成功后只重试一次，
 * 重试失败（或已在分析中）不再无限重排队。
 */
export const handleStaleAnalyzeFailure = async <TParams>(
  entry: RegistryEntry,
  params: TParams,
  deps: StaleAnalyzeFailureDeps<TParams>,
): Promise<StaleAnalyzeFailureOutcome> => {
  const inspection = await deps.inspectStorage(entry.storagePath, entry.path).catch(() => null);
  if (!inspection) return 'other';
  if (inspection.state === 'foreign') return blockForeignStorage(entry, deps);
  if (inspection.state !== 'unowned') return 'other';
  let bound = false;
  try {
    bound = await deps.bindLegacyStorage(inspection);
  } catch (err) {
    deps.log.warn(
      { err, repo: entry.name, path: entry.path, state: 'unowned' },
      'legacy external storage binding failed',
    );
  }
  if (!bound) {
    deps.log.warn(
      { repo: entry.name, path: entry.path, state: 'unowned', reason: inspection.reason },
      'stale index analyze not retried: legacy storage binding conditions not met',
    );
    return 'other';
  }
  deps.log.info(
    { repo: entry.name, path: entry.path, state: 'unowned' },
    'stale index analyze retrying once after legacy storage binding',
  );
  const retry = deps.enqueueRetry(entry.path, params);
  retry.done.catch((err) => {
    if (deps.isAlreadyInProgress(err)) {
      deps.log.debug({ repo: entry.name }, 'stale index retry skipped: analysis already in progress');
      return;
    }
    deps.markFailed(entry.path);
    deps.log.error({ err, repo: entry.name, state: 'unowned' }, 'stale index refresh retry failed');
  });
  return 'retried';
};
