/**
 * The shape of a staleness answer, and the one wire payload every surface
 * emits for it (#3256). Pure: no git, no I/O.
 *
 * Kept apart from `git-staleness.ts` on purpose. Tests across the suite stub
 * that module with a fixed `vi.mock` factory so nothing shells out to git; a
 * pure helper exported from it would come back `undefined` under every such
 * stub. Here it is imported for real wherever the git probes are mocked.
 */

import type { MetadataConflict } from './staleness-descriptor.js';

/**
 * What a staleness check was able to establish.
 *
 * `isStale` / `commitsBehind` alone cannot say "could not tell": every git
 * failure collapses into `{ isStale: false, commitsBehind: 0 }`. That is
 * deliberate — pinned by the fail-open tests, because the hot read tools must
 * never fail or nag on an index they cannot measure — but it also made a
 * provably stale index indistinguishable from a fresh one. `status` is the
 * additive channel that separates them for a caller that wants to act on it:
 *
 * The successful probe is `rev-list --left-right --count lastCommit...HEAD`:
 * the left count is indexed-only commits, and the right is HEAD-only commits.
 * Both counts come from one HEAD snapshot, without a follow-up process.
 *
 * - `current`  — both counts are 0, or `rev-list` could not answer but a
 *   fallback `rev-parse HEAD` resolved to the indexed commit.
 * - `behind`   — the right count is N > 0 and the left count is 0;
 *   `commitsBehind` is N.
 * - `diverged` — the index is provably not at HEAD, reached four different ways:
 *     - The index branch and the checked-out branch are both known and differ
 *       (`branchMismatch`). Commits are counted across two branch histories.
 *     - Both counts are positive: the histories have diverged.
 *     - The left count is positive and the right is 0: HEAD is an ancestor
 *       of the indexed commit (#3127). The working tree checked out an older
 *       commit than the one indexed, or a release branch behind the indexed
 *       tip. The mismatch is established: `isStale` is `true` and
 *       `commitsBehind` stays 0 (there is no forward count to report).
 *     - `rev-list` could not answer at all, but HEAD resolved and is not the
 *       indexed commit: only the count is unknown. A branch-pinned `serve`
 *       clone reaches this once git prunes the commit a failed re-index left
 *       behind — the pinned update is a `fetch --depth 1`, which orphans it —
 *       and a rewritten history reaches it directly. This arm keeps the
 *       historical fail-open `isStale: false` (see below).
 * - `unknown`  — the probe could not establish the relationship: no readable
 *   HEAD, a timeout, no recorded commit, or malformed count output.
 *
 * `isStale` and `commitsBehind` keep their historical fail-open values
 * (`false` / `0`) whenever the check could not fully answer — every `unknown`,
 * and the `rev-list`-failure arm of `diverged` — so no existing consumer
 * changes behaviour there unless it reads `status`. The other arm of
 * `diverged` (the confirmed rollback) is a successful, computed
 * answer rather than a failure, so `isStale` reflects it (`true`) instead.
 */
export type StalenessStatus = 'current' | 'behind' | 'diverged' | 'unknown';

export interface StalenessInfo {
  isStale: boolean;
  commitsBehind: number;
  /** 索引侧独有提交数；仅 `> 0` 时设置（双侧计数与回滚两种场景）。 */
  commitsIndexedOnly?: number;
  /** 索引分支；仅在分支不一致或需要说明 diverged 原因时设置。 */
  indexBranch?: string;
  /** 当前 checkout 分支；仅在分支不一致或需要说明 diverged 原因时设置。 */
  headBranch?: string;
  /** 索引分支与 checkout 分支不一致；仅 `true` 时设置。 */
  branchMismatch?: true;
  hint?: string;
  /**
   * Always set by `checkStaleness` and `checkStalenessAsync`. Optional on the
   * type so a hand-built info (tests, legacy literals) still compiles; read it
   * through {@link stalenessStatus}, which derives it from `isStale` when absent.
   */
  status?: StalenessStatus;
}

/** `info.status`, or the answer `isStale` implies for an info built without one. */
export const stalenessStatus = (info: StalenessInfo): StalenessStatus =>
  info.status ?? (info.isStale ? 'behind' : 'current');

/**
 * The ref an index represents, as the resolved repo handle already knows it.
 * `lastCommit` and `indexedAt` are always recorded on a handle; `branch` is
 * best-effort — a plain analyze stamps the checked-out branch, but a detached
 * HEAD, a non-git folder, or a legacy index that never recorded one leaves it
 * absent (`run-analyze.ts`: `branchLabel ?? existingMeta?.branch`).
 */
export interface IndexedRef {
  branch?: string;
  lastCommit: string;
  indexedAt: string;
}

/**
 * The wire shape for staleness on every surface: MCP `list_repos`, the hot read
 * tools, and the `serve` repo routes. One builder so one fact has one shape
 * (#3232 review: "same sentinel as MCP").
 *
 * Two forms, chosen by whether the caller supplies a {@link IndexedRef}:
 *
 * - **Without a ref** — absent for `current`, as before. That is what
 *   `list_repos` and the `serve` routes emit; they already report the ref
 *   through their own top-level `branch` / `lastCommit` / `indexedAt` fields
 *   (#3226), so repeating it inside the payload would duplicate it.
 * - **With a ref** — emitted for EVERY status, naming the index it describes.
 *   The hot read tools have nowhere else to put it: `attachToolStaleness` may
 *   add exactly one key to an arbitrary tool result. Without it `current` is
 *   indistinguishable between an index of the default branch and one of some
 *   feature branch, because `current` is a statement about a *ref*, not about
 *   the repository (#3291).
 *
 * `commitsBehind` is present only when git actually counted HEAD-only commits:
 * a plain `behind`, or a `diverged` whose right count is positive. A rollback
 * (`diverged` with only indexed-side commits) carries `status` and `hint` but
 * no forward count — inventing one would be the silent wrong answer this exists
 * to remove.
 */
export interface StalenessPayload {
  status: StalenessStatus;
  /** Ref identity — present only on the ref-carrying (hot read tool) form. */
  branch?: string;
  lastCommit?: string;
  indexedAt?: string;
  /**
   * What `commitsBehind` is counted against: the checked-out HEAD of the clone
   * this index was built from, never the remote or the default branch.
   */
  measuredAgainst?: 'HEAD';
  commitsBehind?: number;
  /** 索引侧独有提交数；仅 `> 0` 时输出。 */
  commitsIndexedOnly?: number;
  /** 分支不一致时输出双方分支名。 */
  indexBranch?: string;
  headBranch?: string;
  /** 仅在索引分支与 checkout 分支不一致时输出。 */
  branchMismatch?: true;
  /** registry 与索引 meta 不一致时的 registry 侧对照。 */
  metadataConflict?: MetadataConflict;
  hint?: string;
}

/**
 * Project a check into {@link StalenessPayload}, or `undefined` when there is
 * nothing to report.
 *
 * `unknown` is emitted only when `includeUnknown` is set. A listing a monitor
 * reads wants it; the no-ref hot-tool form does not, because a `--skip-git`
 * folder has no history to measure and would otherwise repeat that on every
 * response. The ref-carrying form reports it regardless — which index answered
 * is knowable even when its freshness is not.
 */
export const stalenessPayload = (
  info: StalenessInfo | undefined,
  opts: {
    includeUnknown?: boolean;
    ref?: IndexedRef;
    metadataConflict?: MetadataConflict;
  } = {},
): StalenessPayload | undefined => {
  if (!info) return undefined;
  const status = stalenessStatus(info);
  const hint = info.hint ? { hint: info.hint } : {};
  // 新增字段只在确有内容时输出，保持无冲突/无分叉仓库的既有 payload 形状。
  const extras = {
    ...(info.commitsIndexedOnly !== undefined && info.commitsIndexedOnly > 0
      ? { commitsIndexedOnly: info.commitsIndexedOnly }
      : {}),
    ...(info.branchMismatch
      ? {
          branchMismatch: true as const,
          ...(info.indexBranch ? { indexBranch: info.indexBranch } : {}),
          ...(info.headBranch ? { headBranch: info.headBranch } : {}),
        }
      : {}),
    ...(opts.metadataConflict ? { metadataConflict: opts.metadataConflict } : {}),
  };
  const hasExtras = Object.keys(extras).length > 0;

  // No ref: pre-#3291 output is preserved unless a new fact (branch mismatch,
  // indexed-only commits, metadata conflict) has to be reported.
  if (!opts.ref) {
    if (status === 'current') return hasExtras ? { status, ...extras } : undefined;
    if (status === 'unknown') {
      return opts.includeUnknown || hasExtras ? { status, ...extras } : undefined;
    }
    if (status === 'diverged') {
      return {
        status,
        ...(info.commitsBehind > 0 ? { commitsBehind: info.commitsBehind } : {}),
        ...extras,
        ...hint,
      };
    }
    return { status, commitsBehind: info.commitsBehind, ...extras, ...hint };
  }

  const ref = {
    ...(opts.ref.branch ? { branch: opts.ref.branch } : {}),
    lastCommit: opts.ref.lastCommit,
    indexedAt: opts.ref.indexedAt,
    measuredAgainst: 'HEAD' as const,
  };
  if (status === 'current' || status === 'unknown') return { status, ...ref, ...extras };
  if (status === 'diverged') {
    return {
      status,
      ...ref,
      ...(info.commitsBehind > 0 ? { commitsBehind: info.commitsBehind } : {}),
      ...extras,
      ...hint,
    };
  }
  return { status, ...ref, commitsBehind: info.commitsBehind, ...extras, ...hint };
};
