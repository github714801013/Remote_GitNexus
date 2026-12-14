import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// 测试夹具使用本地 file:// 仓库；URL 校验与分支切换行为无关，仅放行该夹具。
vi.mock('../../src/core/net/url-guard.js', () => ({
  validateGitUrl: () => {},
}));

import { cloneOrResetToBranch } from '../../src/server/git-clone.js';
import { ensureLocalWorktree, prepareWebhookWorktree } from '../../src/server/webhook-worktree.js';
import { createWebhookBeforeAnalyze } from '../../src/server/webhook-repo-reconciler.js';
import { isKnownBranchMismatch } from '../../src/server/stale-analyze-scheduler.js';
import { getCurrentBranchAsync } from '../../src/storage/git.js';
import {
  checkStaleness,
  checkStalenessAsync,
  logicalHeadBranch,
  logicalHeadBranchAsync,
} from '../../src/core/git-staleness.js';

describe('env webhook preparation vs main repo index branch', () => {
  let root: string;
  let origin: string;
  let mainRepo: string;
  let worktreePath: string;
  let devCommit: string;

  const git = (args: string[], cwd: string) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  const commit = (cwd: string, message: string) => {
    git(
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@test',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '--allow-empty',
        '-m',
        message,
      ],
      cwd,
    );
    return git(['rev-parse', 'HEAD'], cwd);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-branch-mismatch-'));
    origin = path.join(root, 'origin.git');
    mainRepo = path.join(root, 'main');
    worktreePath = path.join(root, 'dev-project');
    const seed = path.join(root, 'seed');

    git(['init', '--bare', '--initial-branch=release_9ji', origin], root);
    fs.mkdirSync(seed);
    git(['init', '--initial-branch=release_9ji', seed], root);
    commit(seed, 'release baseline');
    const originUrl = pathToFileURL(origin).href;
    git(['remote', 'add', 'origin', originUrl], seed);
    git(['push', 'origin', 'release_9ji'], seed);
    git(['checkout', '-b', 'dev'], seed);
    devCommit = commit(seed, 'dev change');
    git(['push', 'origin', 'dev'], seed);

    git(['clone', originUrl, mainRepo], root);
    expect(git(['branch', '--show-current'], mainRepo)).toBe('release_9ji');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps the previous branch ref when resetting the clone to another branch', async () => {
    const releaseTip = git(['rev-parse', 'release_9ji'], mainRepo);

    await cloneOrResetToBranch(pathToFileURL(origin).href, mainRepo, 'dev');

    expect(git(['branch', '--show-current'], mainRepo)).toBe('dev');
    expect(git(['rev-parse', 'HEAD'], mainRepo)).toBe(devCommit);
    // 缺陷回归：checkout 之前的 reset 不得把原分支（release_9ji）移到目标分支的 tip。
    expect(git(['rev-parse', 'release_9ji'], mainRepo)).toBe(releaseTip);
  });

  it('keeps the main clone on its index branch when the env route prepares a worktree', async () => {
    const worktree = await prepareWebhookWorktree(
      {
        cloneUrl: pathToFileURL(origin).href,
        mainRepoPath: mainRepo,
        worktreePath,
        sourceBranch: 'dev',
        registryName: 'dev-project',
      },
      {
        cloneOrReset: cloneOrResetToBranch,
        ensureWorktree: ensureLocalWorktree,
        pathExists: async () => true,
      },
    );

    expect(worktree.branch).toBe('dev-project');
    expect(worktree.commit).toBe(devCommit);

    const currentBranch = await getCurrentBranchAsync(mainRepo);
    expect(currentBranch).toBe('release_9ji');
    expect(isKnownBranchMismatch(currentBranch, 'release_9ji')).toBe(false);
  });

  it('leaves the main clone on its index branch after preparing an env worktree', async () => {
    const beforeAnalyze = createWebhookBeforeAnalyze(
      {
        fullName: 'acme/project',
        repoPath: worktreePath,
        mainRepoPath: mainRepo,
        cloneUrl: pathToFileURL(origin).href,
        branch: 'dev',
        repoName: 'project',
        registryName: 'dev-project',
        env: 'dev',
      },
      {
        cloneOrReset: cloneOrResetToBranch,
        ensureWorktree: ensureLocalWorktree,
        pathExists: async () => true,
      },
    );

    await beforeAnalyze();

    // env worktree 必须仍正常创建在 dev 提交上。
    expect(git(['branch', '--show-current'], worktreePath)).toBe('dev-project');
    expect(git(['rev-parse', 'HEAD'], worktreePath)).toBe(devCommit);

    // 主仓索引分支是 release_9ji；env 预处理不得把主仓留在 dev 上。
    const currentBranch = await getCurrentBranchAsync(mainRepo);
    expect(currentBranch).toBe('release_9ji');
    expect(isKnownBranchMismatch(currentBranch, 'release_9ji')).toBe(false);
  });

  it('normalizes the isolation branch to the indexed source branch for staleness', async () => {
    await prepareWebhookWorktree(
      {
        cloneUrl: pathToFileURL(origin).href,
        mainRepoPath: mainRepo,
        worktreePath,
        sourceBranch: 'dev',
        registryName: 'dev-project',
      },
      {
        cloneOrReset: cloneOrResetToBranch,
        ensureWorktree: ensureLocalWorktree,
        pathExists: async () => true,
      },
    );

    // 修复后的 meta/registry 记录源分支 dev，checkout 仍是隔离分支 dev-project。
    const checkoutBranch = await getCurrentBranchAsync(worktreePath);
    expect(checkoutBranch).toBe('dev-project');
    // ensureLocalWorktree 显式写入 upstream，不依赖 branch.autoSetupMerge 配置。
    expect(git(['config', 'branch.dev-project.merge'], worktreePath)).toBe('refs/heads/dev');
    // run-analyze 用的是同步版归一化，这里同时覆盖 sync/async 两条路径。
    expect(logicalHeadBranch(worktreePath, 'dev', checkoutBranch ?? undefined)).toBe('dev');
    expect(await logicalHeadBranchAsync(worktreePath, 'dev', checkoutBranch ?? undefined)).toBe(
      'dev',
    );

    const staleness = checkStaleness(worktreePath, devCommit, 'dev');
    expect(staleness.status).toBe('current');
    expect(staleness.branchMismatch).not.toBe(true);

    const stalenessAsync = await checkStalenessAsync(worktreePath, devCommit, 'dev');
    expect(stalenessAsync.status).toBe('current');
    expect(stalenessAsync.branchMismatch).not.toBe(true);
  });

  it('ignores a registryBranch that is not the checkout upstream', async () => {
    await prepareWebhookWorktree(
      {
        cloneUrl: pathToFileURL(origin).href,
        mainRepoPath: mainRepo,
        worktreePath,
        sourceBranch: 'dev',
        registryName: 'dev-project',
      },
      {
        cloneOrReset: cloneOrResetToBranch,
        ensureWorktree: ensureLocalWorktree,
        pathExists: async () => true,
      },
    );

    // run-analyze 守卫：调用方传入与工作区无关的分支名时必须回退到真实 checkout。
    const checkoutBranch = await getCurrentBranchAsync(worktreePath);
    expect(logicalHeadBranch(worktreePath, 'release_9ji', checkoutBranch ?? undefined)).toBe(
      'dev-project',
    );
  });
});
