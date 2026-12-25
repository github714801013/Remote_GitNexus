import { logger } from '../logger.js';
import { listRegisteredRepos } from '../../storage/repo-manager.js';
import { isNeo4jBackendEnabled } from './config.js';
import { applyNeo4jSchema } from './graph-loader.js';
import {
  runCrossRepoAssociation,
  type CrossRepoAssociationInput,
  type CrossRepoAssociationSummary,
} from './cross-repo-association.js';
import {
  runCrossRepoAssociationInWorker,
  stopAssociationWorker,
} from './association-worker-client.js';

export type CrossRepoAssociationState = 'idle' | 'queued' | 'updating' | 'ready' | 'failed';

export interface CrossRepoRepoStatus {
  repoId: string;
  state: CrossRepoAssociationState;
  attempts: number;
  lastError?: string;
  lastUpdatedAt?: string;
  enqueuedAt: string;
}

export interface CrossRepoAssociationSummaryStatus {
  state: 'idle' | 'updating' | 'ready' | 'failed';
  queued: number;
  updating: number;
  ready: number;
  failed: number;
}

interface RepoRecord {
  repoId: string;
  repoPath: string;
  state: CrossRepoAssociationState;
  attempts: number;
  lastError?: string;
  lastUpdatedAt?: string;
  enqueuedAt: string;
}

interface QueueItem {
  repoId: string;
  repoPath: string;
  retries: number;
}

const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 1000;

const records = new Map<string, RepoRecord>();
const queue: QueueItem[] = [];
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
let processing = false;
let activeDrain: Promise<void> | null = null;
let stopped = false;
let backfillStarted = false;
let schemaReady: Promise<void> | null = null;

function ensureSchemaReady(): Promise<void> {
  if (!schemaReady) {
    schemaReady = applyNeo4jSchema().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

function scheduleRetry(item: QueueItem): void {
  if (stopped || retryTimers.has(item.repoId)) return;
  const delay = RETRY_BASE_DELAY_MS * 2 ** item.retries;
  item.retries += 1;
  const timer = setTimeout(() => {
    retryTimers.delete(item.repoId);
    if (stopped) return;
    queue.push(item);
    void drain();
  }, delay);
  timer.unref?.();
  retryTimers.set(item.repoId, timer);
}

async function processItem(item: QueueItem): Promise<void> {
  const record = records.get(item.repoId);
  if (!record) return;
  record.state = 'updating';
  record.attempts += 1;
  try {
    await ensureSchemaReady();
    const summary = await runCrossRepoAssociationInWorker({
      repoId: item.repoId,
      repoPath: item.repoPath,
    });
    record.state = 'ready';
    record.lastUpdatedAt = summary.updatedAt;
    record.lastError = undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    record.state = 'failed';
    record.lastError = message;
    if (item.retries < MAX_RETRIES) {
      scheduleRetry(item);
    }
    logger.warn(
      { err, repoId: item.repoId, attempt: record.attempts },
      '跨项目关联同步失败，保留旧关联并按退避重试',
    );
  }
}

async function drain(): Promise<void> {
  if (processing || stopped) return;
  processing = true;
  activeDrain = (async () => {
    try {
      while (!stopped && queue.length > 0) {
        const item = queue.shift()!;
        await processItem(item);
      }
    } finally {
      processing = false;
      activeDrain = null;
      if (!stopped && queue.length > 0) void drain();
    }
  })();
  await activeDrain;
}

function normalizedInput(input: CrossRepoAssociationInput): CrossRepoAssociationInput {
  const repoId = String(input.repoId ?? '').trim();
  const repoPath = String(input.repoPath ?? '').trim();
  if (!repoId) throw new Error('跨项目关联队列需要非空的 repoId');
  if (!repoPath) throw new Error('跨项目关联队列需要仓库路径');
  return { repoId, repoPath };
}

export function scheduleCrossRepoAssociation(input: CrossRepoAssociationInput): boolean {
  if (!isNeo4jBackendEnabled() || stopped) return false;
  const normalized = normalizedInput(input);
  const existing = records.get(normalized.repoId);
  if (
    existing &&
    (existing.state === 'queued' ||
      existing.state === 'updating' ||
      retryTimers.has(normalized.repoId))
  ) {
    return false;
  }
  records.set(normalized.repoId, {
    repoId: normalized.repoId,
    repoPath: normalized.repoPath,
    state: 'queued',
    attempts: 0,
    enqueuedAt: new Date().toISOString(),
  });
  queue.push({ repoId: normalized.repoId, repoPath: normalized.repoPath, retries: 0 });
  void drain();
  return true;
}

export async function runCrossRepoAssociationNow(
  input: CrossRepoAssociationInput,
): Promise<CrossRepoAssociationSummary | null> {
  if (!isNeo4jBackendEnabled()) return null;
  const normalized = normalizedInput(input);
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      await ensureSchemaReady();
      return await runCrossRepoAssociation(normalized);
    } catch (err) {
      lastError = err;
      if (attempt < MAX_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_DELAY_MS * 2 ** attempt));
      }
    }
  }
  throw lastError;
}

export function startCrossRepoAssociationBackfill(): void {
  if (!isNeo4jBackendEnabled() || stopped || backfillStarted) return;
  backfillStarted = true;
  void (async () => {
    try {
      const entries = await listRegisteredRepos();
      for (const entry of entries) {
        scheduleCrossRepoAssociation({ repoId: entry.name, repoPath: entry.path });
      }
    } catch (err) {
      backfillStarted = false;
      logger.warn({ err }, '启动跨项目关联存量补齐失败');
    }
  })();
}

export async function stopCrossRepoAssociation(): Promise<void> {
  stopped = true;
  queue.length = 0;
  for (const timer of retryTimers.values()) clearTimeout(timer);
  retryTimers.clear();
  await stopAssociationWorker();
  const pending = activeDrain;
  if (pending) {
    try {
      await pending;
    } catch {
      // 关闭时后台任务失败由任务自身记录。
    }
  }
}

export function getCrossRepoAssociationStatus(repoId: string): CrossRepoRepoStatus {
  const record = records.get(repoId);
  if (!record) {
    return { repoId, state: 'idle', attempts: 0, enqueuedAt: '' };
  }
  return {
    repoId: record.repoId,
    state: record.state,
    attempts: record.attempts,
    ...(record.lastError ? { lastError: record.lastError } : {}),
    ...(record.lastUpdatedAt ? { lastUpdatedAt: record.lastUpdatedAt } : {}),
    enqueuedAt: record.enqueuedAt,
  };
}

export function getCrossRepoAssociationSummary(): CrossRepoAssociationSummaryStatus {
  let queued = 0;
  let updating = 0;
  let ready = 0;
  let failed = 0;
  let retryPending = 0;
  for (const record of records.values()) {
    if (record.state === 'queued') queued += 1;
    else if (record.state === 'updating') updating += 1;
    else if (record.state === 'ready') ready += 1;
    else if (record.state === 'failed') {
      failed += 1;
      if (retryTimers.has(record.repoId)) retryPending += 1;
    }
  }
  let state: CrossRepoAssociationSummaryStatus['state'] = 'idle';
  if (queued > 0 || updating > 0 || retryPending > 0) state = 'updating';
  else if (failed > 0) state = 'failed';
  else if (ready > 0) state = 'ready';
  return { state, queued, updating, ready, failed };
}

export function resetCrossRepoAssociationForTests(): void {
  for (const timer of retryTimers.values()) clearTimeout(timer);
  retryTimers.clear();
  records.clear();
  queue.length = 0;
  processing = false;
  activeDrain = null;
  stopped = false;
  backfillStarted = false;
  schemaReady = null;
}
