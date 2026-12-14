/**
 * Git working tree vs index commit staleness (used by MCP resources, group status, etc.).
 * Lives in core/ so application code does not depend on the MCP package layer.
 */

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'path';
import { buildGitEnv } from './git-auth.js';
import { readRegistry, type RegistryEntry, type CwdMatch } from '../storage/repo-manager.js';
import { findGitRootByDotGit, getCurrentCommit, getRemoteUrl } from '../storage/git.js';
import { classifyStaleness, toStalenessInfo } from './staleness-descriptor.js';
import type { StalenessInfo } from './staleness-status.js';

// The status/payload types and helpers live in the pure `staleness-status.ts`
// (#3256); the types are re-exported here for existing importers.
export type { StalenessInfo, StalenessStatus } from './staleness-status.js';

const execFileAsync = promisify(execFile);

/**
 * Per-command ceiling for async `git rev-list` and both HEAD probes.
 * Generous for local Git queries, and short enough that an unresponsive working tree
 * degrades to "not stale" quickly rather than holding a request open.
 */
const STALENESS_TIMEOUT_MS = 5_000;

const behindHint = (n: number): string =>
  `⚠️ Index is ${n} commit${n > 1 ? 's' : ''} behind HEAD. Run the CLI command \`npx gitnexus analyze\` from the repository directory to update.`;

// Says only what a failed count plus a resolved HEAD establish: the index is not
// at HEAD and the gap is uncountable. Reaching here does NOT prove the indexed
// commit left history — that is the usual cause (a pruned `fetch --depth 1`),
// but any other `rev-list` failure lands here too, so the cause is hedged.
const DIVERGED_HINT =
  "⚠️ Index is not at HEAD and the commit gap could not be counted — the recorded commit may no longer be in this clone's history. Run the CLI command `npx gitnexus analyze` from the repository directory to update.";

// `rev-list --count lastCommit..HEAD` answering 0 does NOT mean "HEAD is the
// indexed commit" — it means "HEAD has no commits lastCommit lacks", which is
// also true when HEAD is an *ancestor* of lastCommit (the working tree checked
// out an older commit than the one indexed, or switched to a line of history
// behind it). That read a rollback as `current` until this hint existed.
const REGRESSED_HINT =
  '⚠️ Index is not at HEAD — the indexed commit is not reachable from the checked-out commit (the working tree may have checked out an older commit, or a different line of history). Run the CLI command `npx gitnexus analyze` from the repository directory to update.';

const branchMismatchHint = (indexBranch: string, headBranch: string): string =>
  `⚠️ Index was built from branch "${indexBranch}" but the checkout is on "${headBranch}". The commit counts compare two different branch histories. Run the CLI command \`npx gitnexus analyze\` from the indexed branch to update.`;

const divergentHistoryHint = (indexedOnly: number, headOnly: number): string =>
  `⚠️ Index and HEAD have diverged: the index has ${indexedOnly} commit${indexedOnly > 1 ? 's' : ''} not in HEAD, and HEAD has ${headOnly} commit${headOnly > 1 ? 's' : ''} not in the index. Run the CLI command \`npx gitnexus analyze\` from the repository directory to update.`;

const unknown = (): StalenessInfo => ({ isStale: false, commitsBehind: 0, status: 'unknown' });

export interface RemoteSyncInfo {
  checked: boolean;
  reset: boolean;
  localCommit?: string;
  remoteCommit?: string;
  upstreamRef?: string;
  reason?: string;
}

const gitOutput = async (
  args: string[],
  repoPath: string,
  url?: string,
): Promise<string> => {
  const { stdout } = await execFileAsync('git', args, {
    cwd: repoPath,
    encoding: 'utf-8',
    windowsHide: true,
    env: buildGitEnv(process.env, { url }),
  });
  return stdout.trim();
};

/**
 * `rev-list` could not answer. Asking for HEAD alone needs no history walk and
 * still separates all three answers: HEAD unreadable is `unknown`, HEAD past the
 * indexed commit is `diverged`, and HEAD still *at* it is `current` — the ref
 * prints the indexed SHA, so the index is at HEAD however `rev-list` failed. The
 * historical fail-open values are kept either way; only `status` differs.
 */
const fromHead = (
  head: string | null,
  lastCommit: string,
  indexBranch?: string,
  headBranch?: string,
): StalenessInfo => {
  if (!head) return unknown();
  if (indexBranch && headBranch && indexBranch !== headBranch) {
    return toStalenessInfo(
      classifyStaleness({ indexedOnly: 0, headOnly: 0, indexBranch, headBranch }),
      { hint: branchMismatchHint(indexBranch, headBranch), indexBranch, headBranch },
    );
  }
  if (head === lastCommit) return { isStale: false, commitsBehind: 0, status: 'current' };
  return { isStale: false, commitsBehind: 0, hint: DIVERGED_HINT, status: 'diverged' };
};

/**
 * `rev-list --left-right --count lastCommit...HEAD` measures both sides in
 * one process, so a later HEAD change cannot mix two snapshots. The left
 * count identifies a rollback even when the HEAD-only (right) count is 0.
 * 两侧都有提交、或索引分支与 checkout 分支不同时统一报 diverged，
 * 并保留右计数（commitsBehind）与左计数（commitsIndexedOnly）。
 */
const fromCounts = (
  output: string,
  indexBranch?: string,
  headBranch?: string,
): StalenessInfo => {
  const counts = /^(\d+)\s+(\d+)$/.exec(output.trim());
  if (!counts) return unknown();
  const indexedOnly = Number(counts[1]);
  const headOnly = Number(counts[2]);
  if (!Number.isSafeInteger(indexedOnly) || !Number.isSafeInteger(headOnly)) return unknown();
  const classification = classifyStaleness({ indexedOnly, headOnly, indexBranch, headBranch });
  const hint = classification.branchMismatch
    ? branchMismatchHint(indexBranch!, headBranch!)
    : classification.status === 'behind'
      ? behindHint(headOnly)
      : classification.status === 'diverged'
        ? headOnly > 0
          ? divergentHistoryHint(indexedOnly, headOnly)
          : REGRESSED_HINT
        : undefined;
  return toStalenessInfo(classification, {
    hint,
    indexBranch: classification.branchMismatch ? indexBranch : undefined,
    headBranch: classification.branchMismatch ? headBranch : undefined,
  });
};

const readHeadSync = (repoPath: string): string | null => {
  try {
    return (
      execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoPath,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: STALENESS_TIMEOUT_MS,
      }).trim() || null
    );
  } catch {
    return null;
  }
};

const readHeadAsync = async (repoPath: string): Promise<string | null> => {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: repoPath,
      encoding: 'utf-8',
      windowsHide: true,
      timeout: STALENESS_TIMEOUT_MS,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
};

/** detached HEAD 的 `--abbrev-ref` 输出就是 "HEAD"，不能当作分支名。 */
const parseHeadBranch = (stdout: string): string | undefined => {
  const branch = stdout.trim();
  return branch && branch !== 'HEAD' ? branch : undefined;
};

const readHeadBranchSync = (repoPath: string): string | undefined => {
  try {
    return parseHeadBranch(
      execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repoPath,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: STALENESS_TIMEOUT_MS,
      }),
    );
  } catch {
    return undefined;
  }
};

/** 有界读取 checkout 分支；detached HEAD 返回 undefined，避免伪造分支名。 */
const readHeadBranchAsync = async (repoPath: string): Promise<string | undefined> => {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoPath,
      encoding: 'utf-8',
      windowsHide: true,
      timeout: STALENESS_TIMEOUT_MS,
    });
    return parseHeadBranch(stdout);
  } catch {
    return undefined;
  }
};

/**
 * env worktree 的 HEAD 是隔离本地分支（dev-<project>），其 upstream
 * （branch.<head>.merge）才是索引内容所属分支。索引分支与 HEAD 名不同时，
 * 用 upstream 分支名判断是否实际为同一分支；读不到 upstream 时保持 HEAD 名。
 */
export const logicalHeadBranch = (
  repoPath: string,
  indexBranch: string | undefined,
  headBranch: string | undefined,
): string | undefined => {
  if (!indexBranch || !headBranch || indexBranch === headBranch) return headBranch;
  try {
    const upstreamRef = execFileSync(
      'git',
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      {
        cwd: repoPath,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: STALENESS_TIMEOUT_MS,
      },
    ).trim();
    const separator = upstreamRef.indexOf('/');
    if (separator > 0 && upstreamRef.slice(separator + 1) === indexBranch) return indexBranch;
  } catch {
    // 无 upstream（本地分支未配置远端跟踪；detached HEAD 已在 fast-path 返回 undefined）：
    // 保留 HEAD 名，由调用方按原语义判定。
  }
  return headBranch;
};

/** 异步版本，供批量巡检避免阻塞事件循环。 */
export const logicalHeadBranchAsync = async (
  repoPath: string,
  indexBranch: string | undefined,
  headBranch: string | undefined,
): Promise<string | undefined> => {
  if (!indexBranch || !headBranch || indexBranch === headBranch) return headBranch;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      {
        cwd: repoPath,
        encoding: 'utf-8',
        windowsHide: true,
        timeout: STALENESS_TIMEOUT_MS,
      },
    );
    const upstreamRef = stdout.trim();
    const separator = upstreamRef.indexOf('/');
    if (separator > 0 && upstreamRef.slice(separator + 1) === indexBranch) return indexBranch;
  } catch {
    // 同 sync 版本。
  }
  return headBranch;
};

/**
 * Check how many commits the index is behind HEAD (synchronous; uses git CLI).
 * 传入 indexBranch 时会额外读取 checkout 分支，用于识别分支不一致。
 */
export function checkStaleness(
  repoPath: string,
  lastCommit: string,
  indexBranch?: string,
): StalenessInfo {
  // No recorded commit is not "at HEAD": there is nothing to measure against.
  if (!lastCommit) return unknown();
  // 仅在调用方给出索引分支时才多读一次 HEAD 分支，未传分支的既有调用保持不变。
  const headBranch = indexBranch
    ? logicalHeadBranch(repoPath, indexBranch, readHeadBranchSync(repoPath))
    : undefined;
  try {
    const result = execFileSync(
      'git',
      ['rev-list', '--left-right', '--count', `${lastCommit}...HEAD`],
      {
        cwd: repoPath,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    return fromCounts(result, indexBranch, headBranch);
  } catch {
    return fromHead(readHeadSync(repoPath), lastCommit, indexBranch, headBranch);
  }
}

/** Async variant of {@link checkStaleness} for callers that need measured Git freshness. */
export async function checkStalenessAsync(
  repoPath: string,
  lastCommit: string,
  indexBranch?: string,
): Promise<StalenessInfo> {
  if (!lastCommit) return unknown();
  // 仅在调用方给出索引分支时才多读一次 HEAD 分支，未传分支的既有调用保持不变。
  const branchProbe = indexBranch
    ? readHeadBranchAsync(repoPath).then((headBranch) =>
        logicalHeadBranchAsync(repoPath, indexBranch, headBranch),
      )
    : Promise.resolve(undefined);
  try {
    // Note: promisified execFile captures stdout/stderr by default (no stdio option needed,
    // unlike the sync variant which requires explicit stdio: ['pipe','pipe','pipe']).
    const { stdout } = await execFileAsync(
      'git',
      ['rev-list', '--left-right', '--count', `${lastCommit}...HEAD`],
      {
        cwd: repoPath,
        encoding: 'utf-8',
        windowsHide: true,
        // The catch below fails closed on every git ERROR, but a hang is not an
        // error — it is silence, and without a bound this await never settles.
        // A working tree on a disconnected network mount or behind a stuck lock
        // does exactly that, and `/api/repos` fans this out once per registered
        // repo, so one unreachable mount could hold the whole listing open
        // (#3232 review). The timeout kills the child and rejects, and the catch
        // below reports it as `unknown` — still the fail-closed `isStale: false`.
        timeout: STALENESS_TIMEOUT_MS,
      },
    );

    return fromCounts(stdout, indexBranch, await branchProbe);
  } catch (err) {
    // A rev-list that timed out means the working tree is not answering. Asking
    // it again for HEAD would only double the bound #3232 put on a hung mount.
    if ((err as { killed?: boolean }).killed) return unknown();
    return fromHead(await readHeadAsync(repoPath), lastCommit, indexBranch, await branchProbe);
  }
}

/**
 * 检查索引项目当前分支的 upstream，并在远端有更新时强制同步工作树。
 * 不执行 git clean，因此未跟踪文件会被保留；失败时返回降级结果。
 */
export async function syncWithUpstream(repoPath: string): Promise<RemoteSyncInfo> {
  try {
    const upstreamRef = await gitOutput(
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      repoPath,
    );
    const separator = upstreamRef.indexOf('/');
    if (separator <= 0 || separator === upstreamRef.length - 1) {
      return { checked: false, reset: false, reason: 'upstream ref is unavailable' };
    }

    const remote = upstreamRef.slice(0, separator);
    const branch = upstreamRef.slice(separator + 1);
    const remoteUrl = await gitOutput(['remote', 'get-url', remote], repoPath);
    const remoteCommit = await gitOutput(
      ['ls-remote', remote, `refs/heads/${branch}`],
      repoPath,
      remoteUrl,
    );
    const remoteHash = remoteCommit.split(/\s+/)[0];
    if (!/^[0-9a-f]{40}$/i.test(remoteHash)) {
      return { checked: false, reset: false, upstreamRef, reason: 'remote branch was not found' };
    }

    const localCommit = await gitOutput(['rev-parse', 'HEAD'], repoPath);
    if (localCommit === remoteHash) {
      return { checked: true, reset: false, localCommit, remoteCommit: remoteHash, upstreamRef };
    }

    await gitOutput(['fetch', '--prune', remote], repoPath, remoteUrl);
    await gitOutput(['reset', '--hard', upstreamRef], repoPath, remoteUrl);
    const syncedCommit = await gitOutput(['rev-parse', 'HEAD'], repoPath);
    return {
      checked: true,
      reset: syncedCommit === remoteHash,
      localCommit,
      remoteCommit: remoteHash,
      upstreamRef,
    };
  } catch (error) {
    return {
      checked: false,
      reset: false,
      reason: error instanceof Error ? error.message : 'remote sync failed',
    };
  }
}

/**
 * Compare a sibling-clone HEAD against an indexed `lastCommit`. Returns
 * `undefined` when the indexed commit is not reachable from the sibling
 * (e.g. divergent branches, shallow clone, missing ref). The caller
 * should treat `undefined` as "drift unknown" rather than "no drift".
 */
function commitsAheadOfIndexed(siblingPath: string, indexedCommit: string): number | undefined {
  if (!indexedCommit) return undefined;
  try {
    const result = execFileSync('git', ['rev-list', '--count', `${indexedCommit}..HEAD`], {
      cwd: siblingPath,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
    return parseInt(result, 10) || 0;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a working directory against the global registry. Returns:
 *   - `match: 'path'`              when `cwd` is inside a registered entry's path
 *   - `match: 'sibling-by-remote'` when `cwd` lives in a different on-disk clone
 *                                   of the same repo (same `remoteUrl`)
 *   - `match: 'none'`              when neither match applies
 *
 * For sibling-by-remote matches, the caller's HEAD and the drift vs the
 * indexed `lastCommit` are also returned so the MCP layer can warn
 * before serving silently-stale answers (issue: silent graph drift
 * across sibling clones).
 *
 * `path` matches deliberately use the longest-prefix rule so a cwd
 * inside a sub-path of a registered repo still matches that repo, not
 * a coincidentally-aliased shorter entry.
 */
export async function checkCwdMatch(cwd: string): Promise<CwdMatch> {
  const entries = await readRegistry();
  if (entries.length === 0) return { match: 'none' };

  const isWin = process.platform === 'win32';
  const norm = (p: string) => (isWin ? path.resolve(p).toLowerCase() : path.resolve(p));
  const sep = path.sep;
  const cwdResolved = path.resolve(cwd);
  const cwdNorm = norm(cwdResolved);

  // 1) Path-based match (longest prefix wins, boundary-safe).
  let bestPath: RegistryEntry | undefined;
  let bestLen = -1;
  for (const e of entries) {
    const p = norm(e.path);
    if (cwdNorm === p || cwdNorm.startsWith(p.endsWith(sep) ? p : p + sep)) {
      if (p.length > bestLen) {
        bestPath = e;
        bestLen = p.length;
      }
    }
  }
  if (bestPath) return { match: 'path', entry: bestPath };

  // 2) Sibling-by-remote: locate the cwd's git root using only ancestor
  //    `.git` checks before shelling out. This keeps MCP startup from
  //    running git in an unrelated launch cwd such as $HOME (#1138).
  const cwdGitRoot = findGitRootByDotGit(cwdResolved);
  if (!cwdGitRoot) return { match: 'none' };

  const cwdRemote = getRemoteUrl(cwdGitRoot);
  if (!cwdRemote) return { match: 'none' };

  const sibling = entries.find(
    (e) => e.remoteUrl === cwdRemote && norm(e.path) !== norm(cwdGitRoot),
  );
  if (!sibling) return { match: 'none' };

  const cwdHead = getCurrentCommit(cwdGitRoot) || undefined;
  const drift = commitsAheadOfIndexed(cwdGitRoot, sibling.lastCommit);

  // Same commit on both clones → still report match=sibling-by-remote
  // (the relationship is real and useful to callers like list_repos /
  // future tooling) but leave `hint` unset: there's nothing to warn
  // about, and `maybeWarnSiblingDrift` already short-circuits this
  // case independently. Surfacing a no-op hint would force callers
  // to second-guess whether they need to display it.
  let hint: string | undefined;
  if (cwdHead && cwdHead === sibling.lastCommit) {
    hint = undefined;
  } else if (drift && drift > 0) {
    hint =
      `⚠️ Index for "${sibling.name}" was built at ${sibling.path}; ` +
      `your cwd (${cwdGitRoot}) is a sibling clone that is ${drift} commit${drift > 1 ? 's' : ''} ` +
      `ahead of the indexed commit. Results may be stale or incorrect — re-run \`gitnexus analyze\` ` +
      `to refresh the index.`;
  } else {
    hint =
      `⚠️ Index for "${sibling.name}" was built at ${sibling.path}; ` +
      `your cwd (${cwdGitRoot}) is a sibling clone whose HEAD differs from the indexed commit. ` +
      `Results may be stale or incorrect — re-run \`gitnexus analyze\` to refresh the index.`;
  }

  return {
    match: 'sibling-by-remote',
    entry: sibling,
    cwdGitRoot,
    cwdHead,
    drift,
    hint,
  };
}
