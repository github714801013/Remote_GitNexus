/**
 * 跨项目关联同步 worker 的父进程客户端。
 * 首次调度时 fork 独立子进程，后续任务复用同一 worker 串行执行；
 * 空闲时 unref，不额外阻止父进程退出。
 */
import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  CrossRepoAssociationInput,
  CrossRepoAssociationSummary,
} from './cross-repo-association.js';
import type {
  AssociationWorkerRequest,
  AssociationWorkerResponse,
} from './association-worker-protocol.js';

const _require = createRequire(import.meta.url);

// 单仓库关联同步的安全上界：超时后回收 worker，由 coordinator 按原重试策略处理。
const ASSOCIATION_JOB_TIMEOUT_MS = 15 * 60_000;

type WorkerChannel = {
  ref?: () => void;
  unref?: () => void;
};

interface PendingJob {
  id: number;
  resolve: (summary: CrossRepoAssociationSummary) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface AssociationWorkerClient {
  run(input: CrossRepoAssociationInput): Promise<CrossRepoAssociationSummary>;
  stop(): Promise<void>;
}

export interface AssociationWorkerClientDeps {
  forkWorker: (workerPath: string, execArgv: string[]) => ChildProcess;
  jobTimeoutMs: number;
}

function resolveWorkerLaunch(): { workerPath: string; execArgv: string[] } {
  const callerPath = fileURLToPath(import.meta.url);
  const isDev = callerPath.endsWith('.ts');
  const workerPath = path.join(
    path.dirname(callerPath),
    isDev ? 'association-worker.ts' : 'association-worker.js',
  );
  if (!existsSync(workerPath)) {
    throw new Error(`跨项目关联同步 worker 不存在: ${workerPath}`);
  }
  const execArgv = isDev
    ? ['--import', pathToFileURL(_require.resolve('tsx/esm')).href]
    : [];
  return { workerPath, execArgv };
}

function setWorkerRef(child: ChildProcess, ref: boolean): void {
  const channel = (child as ChildProcess & { channel?: WorkerChannel | null }).channel;
  if (ref) {
    child.ref?.();
    channel?.ref?.();
  } else {
    child.unref?.();
    channel?.unref?.();
  }
}

function killWorker(child: ChildProcess): void {
  setWorkerRef(child, false);
  try {
    child.kill();
  } catch {
    // 子进程已退出时忽略清理错误。
  }
}

function errorFrom(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function createAssociationWorkerClient(
  overrides: Partial<AssociationWorkerClientDeps> = {},
): AssociationWorkerClient {
  const forkWorker =
    overrides.forkWorker ??
    ((workerPath: string, execArgv: string[]) =>
      fork(workerPath, [], {
        execArgv,
        // MCP stdio 服务的 stdout 是 JSON-RPC 通道，worker 不能继承 fd 1；日志统一走 stderr。
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      }));
  const jobTimeoutMs = overrides.jobTimeoutMs ?? ASSOCIATION_JOB_TIMEOUT_MS;

  let worker: ChildProcess | null = null;
  let detachExitHook: (() => void) | null = null;
  let pending: PendingJob | null = null;
  let nextId = 1;

  const clearExitHook = (): void => {
    detachExitHook?.();
    detachExitHook = null;
  };

  const detachWorker = (): void => {
    worker = null;
    clearExitHook();
  };

  const finishPending = (error?: Error, summary?: CrossRepoAssociationSummary): void => {
    const job = pending;
    if (!job) return;
    pending = null;
    if (job.timer) clearTimeout(job.timer);
    if (worker) setWorkerRef(worker, false);
    if (error) job.reject(error);
    else job.resolve(summary!);
  };

  const handleWorkerGone = (child: ChildProcess, error: Error): void => {
    if (worker !== child) return;
    detachWorker();
    if (pending) finishPending(error);
  };

  const spawnWorker = (): ChildProcess => {
    const { workerPath, execArgv } = resolveWorkerLaunch();
    const child = forkWorker(workerPath, execArgv);
    worker = child;
    const killOnParentExit = () => killWorker(child);
    process.once('exit', killOnParentExit);
    detachExitHook = () => process.off('exit', killOnParentExit);
    child.on('message', (message: AssociationWorkerResponse) => {
      if (worker !== child || !pending || !message || message.id !== pending.id) return;
      if (message.type === 'result') {
        finishPending(undefined, message.summary);
      } else if (message.type === 'error') {
        finishPending(new Error(message.message || '跨项目关联同步 worker 执行失败'));
      }
    });
    child.on('error', (error) => {
      handleWorkerGone(child, errorFrom(error));
    });
    child.on('exit', (code, signal) => {
      handleWorkerGone(
        child,
        new Error(
          `跨项目关联同步 worker 已退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`,
        ),
      );
    });
    return child;
  };

  const run = (input: CrossRepoAssociationInput): Promise<CrossRepoAssociationSummary> => {
    if (pending) {
      return Promise.reject(new Error('跨项目关联同步 worker 正忙'));
    }
    let child: ChildProcess;
    try {
      child = worker ?? spawnWorker();
    } catch (error) {
      return Promise.reject(errorFrom(error));
    }
    const id = nextId;
    nextId += 1;
    return new Promise<CrossRepoAssociationSummary>((resolve, reject) => {
      const job: PendingJob = { id, resolve, reject };
      pending = job;
      job.timer = setTimeout(() => {
        if (worker !== child || pending !== job) return;
        detachWorker();
        finishPending(new Error(`跨项目关联同步 worker 超过 ${jobTimeoutMs}ms 未返回，已终止`));
        killWorker(child);
      }, jobTimeoutMs);
      job.timer.unref?.();
      setWorkerRef(child, true);
      const request: AssociationWorkerRequest = {
        type: 'associate',
        id,
        repoId: input.repoId,
        repoPath: input.repoPath,
      };
      try {
        child.send(request);
      } catch (error) {
        detachWorker();
        finishPending(errorFrom(error));
        killWorker(child);
      }
    });
  };

  const stop = async (): Promise<void> => {
    const child = worker;
    detachWorker();
    finishPending(new Error('跨项目关联同步 worker 已停止'));
    if (child) killWorker(child);
  };

  return { run, stop };
}

const defaultClient = createAssociationWorkerClient();

export function runCrossRepoAssociationInWorker(
  input: CrossRepoAssociationInput,
): Promise<CrossRepoAssociationSummary> {
  return defaultClient.run(input);
}

export function stopAssociationWorker(): Promise<void> {
  return defaultClient.stop();
}
