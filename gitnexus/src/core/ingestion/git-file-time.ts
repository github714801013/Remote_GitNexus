import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildGitEnv } from '../git-auth.js';
import { logger } from '../logger.js';

const execFileAsync = promisify(execFile);

const GIT_FILE_TIME_TIMEOUT_MS = 15_000;
const GIT_STATUS_MAX_BUFFER = 16 * 1024 * 1024;
const COMMIT_PREFIX = '\x1f';

const normalizeRepoRelativePath = (filePath: string): string => {
  const normalized = path.posix.normalize(
    String(filePath).replace(/\\/g, '/').replace(/^\/+/, ''),
  );
  return normalized === '.' ? '' : normalized;
};

const isUsableRepoRelativePath = (normalized: string): boolean =>
  normalized.length > 0 &&
  normalized !== '..' &&
  !normalized.startsWith('../') &&
  !/^[A-Za-z]:\//.test(normalized);

const parseDirtyPaths = (porcelain: string): Set<string> => {
  const dirty = new Set<string>();
  for (const record of porcelain.split('\0')) {
    if (record.length < 4) continue;
    const normalized = normalizeRepoRelativePath(record.slice(3));
    if (isUsableRepoRelativePath(normalized)) dirty.add(normalized);
  }
  return dirty;
};

// 未跟踪、已修改或已暂存文件的工作区时间可能晚于最后一次提交，必须回退 mtime。
const collectDirtyPaths = async (repoPath: string): Promise<Set<string>> => {
  const { stdout } = await execFileAsync(
    'git',
    [
      'status',
      '--porcelain=v1',
      '--no-renames',
      '-z',
      '--untracked-files=all',
    ],
    {
      cwd: repoPath,
      encoding: 'utf-8',
      timeout: GIT_FILE_TIME_TIMEOUT_MS,
      maxBuffer: GIT_STATUS_MAX_BUFFER,
      windowsHide: true,
      env: buildGitEnv(process.env),
    },
  );
  return parseDirtyPaths(String(stdout));
};

/**
 * 流式读取单进程 git log（从新到旧），首次命中即该文件最后提交时间；
 * 全部待解析文件命中后提前结束子进程。失败或超时返回 null 以整体回退 mtime。
 */
const collectGitCommitTimes = (
  repoPath: string,
  neededPaths: ReadonlySet<string>,
): Promise<Map<string, number> | null> => {
  if (neededPaths.size === 0) return Promise.resolve(new Map());

  return new Promise((resolve) => {
    const found = new Map<string, number>();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = '';
    let currentCommitMs: number | undefined;
    let earlyResult: Map<string, number> | null = null;
    let child: ReturnType<typeof spawn> | undefined;

    const finish = (result: Map<string, number> | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    const stopChild = () => {
      try {
        child?.kill();
      } catch {
        // 子进程可能已退出
      }
    };

    let spawned: ReturnType<typeof spawn>;
    try {
      spawned = spawn(
        'git',
        ['log', '--format=%x1f%ct', '--name-only', '-z', '--no-renames'],
        {
          cwd: repoPath,
          env: buildGitEnv(process.env),
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        },
      );
      child = spawned;
    } catch {
      resolve(null);
      return;
    }

    timer = setTimeout(() => {
      stopChild();
      finish(earlyResult ?? null);
    }, GIT_FILE_TIME_TIMEOUT_MS);

    const handleToken = (token: string) => {
      if (settled || earlyResult) return;
      if (token.startsWith(COMMIT_PREFIX)) {
        const seconds = Number(token.slice(COMMIT_PREFIX.length));
        currentCommitMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
        return;
      }
      const cleaned = token.startsWith('\n') ? token.slice(1) : token;
      if (!cleaned || currentCommitMs === undefined) return;
      const normalized = normalizeRepoRelativePath(cleaned);
      if (!neededPaths.has(normalized) || found.has(normalized)) return;
      found.set(normalized, currentCommitMs);
      if (found.size === neededPaths.size) {
        earlyResult = found;
        stopChild();
      }
    };

    spawned.stdout?.setEncoding('utf8');
    spawned.stdout?.on('data', (chunk: string) => {
      if (settled || earlyResult) return;
      pending += chunk;
      let index = pending.indexOf('\0');
      while (index !== -1) {
        const token = pending.slice(0, index);
        pending = pending.slice(index + 1);
        handleToken(token);
        if (settled || earlyResult) return;
        index = pending.indexOf('\0');
      }
    });
    spawned.on('error', () => finish(earlyResult ?? null));
    spawned.on('close', (code) => {
      if (settled) return;
      if (earlyResult) {
        finish(earlyResult);
      } else if (code === 0) {
        finish(found);
      } else {
        finish(null);
      }
    });
  });
};

const readMtimeMs = async (repoPath: string, relativePath: string): Promise<number | undefined> => {
  try {
    const stats = await fs.stat(path.join(repoPath, relativePath));
    return stats.mtimeMs;
  } catch {
    return undefined;
  }
};

/**
 * 采集仓库文件最后提交时间（epoch 毫秒），键统一为仓库相对 `/` 路径。
 * 未跟踪/已修改/已暂存及无历史文件回退 mtime；git 不可用/失败/超时整体回退 mtime。
 */
export const collectFileCommitTimes = async (
  repoPath: string,
  filePaths: readonly string[],
): Promise<Map<string, number>> => {
  const result = new Map<string, number>();
  if (!repoPath || !filePaths || filePaths.length === 0) return result;

  const normalizedPaths = Array.from(
    new Set(
      filePaths
        .map((filePath) => normalizeRepoRelativePath(filePath))
        .filter(isUsableRepoRelativePath),
    ),
  );
  if (normalizedPaths.length === 0) return result;

  let dirtyPaths = new Set<string>();
  let gitTimes: Map<string, number> | null = null;
  try {
    dirtyPaths = await collectDirtyPaths(repoPath);
    const cleanPaths = new Set(normalizedPaths.filter((filePath) => !dirtyPaths.has(filePath)));
    gitTimes = await collectGitCommitTimes(repoPath, cleanPaths);
  } catch (err) {
    logger.debug(
      { err: err instanceof Error ? err.message : String(err), repoPath },
      'GitNexus: git file time collection degraded, falling back to file mtime',
    );
    gitTimes = null;
    dirtyPaths = new Set();
  }

  await Promise.all(
    normalizedPaths.map(async (filePath) => {
      const gitTime =
        gitTimes && !dirtyPaths.has(filePath) ? gitTimes.get(filePath) : undefined;
      const timestamp = gitTime ?? (await readMtimeMs(repoPath, filePath));
      if (typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0) {
        result.set(filePath, timestamp);
      }
    }),
  );

  return result;
};
