import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectFileCommitTimes } from '../../src/core/ingestion/git-file-time.js';
import { structurePhase } from '../../src/core/ingestion/pipeline-phases/structure.js';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const git = (cwd: string, args: string[], env: Record<string, string> = {}): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, ...env },
  });

const initGitRepo = (dir: string): void => {
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'recency-test@example.com']);
  git(dir, ['config', 'user.name', 'Recency Test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
};

const commitAllAt = (dir: string, isoDate: string, message: string): void => {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message], {
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
  });
};

const writeFile = (dir: string, relPath: string, content: string): string => {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
  return full;
};

const setMtime = (filePath: string, isoDate: string): number => {
  const date = new Date(isoDate);
  fs.utimesSync(filePath, date, date);
  return fs.statSync(filePath).mtimeMs;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe('collectFileCommitTimes 文件最后提交时间采集', () => {
  it('已提交文件返回最后一次提交时间（epoch 毫秒，从新到旧首次出现）', async () => {
    const repo = makeTempDir('gwd-recency-repo-');
    initGitRepo(repo);
    writeFile(repo, 'src/a.ts', 'export const a = 1;\n');
    writeFile(repo, 'src/b.ts', 'export const b = 1;\n');
    commitAllAt(repo, '2026-01-10T12:00:00Z', 'first');

    writeFile(repo, 'src/a.ts', 'export const a = 2;\n');
    writeFile(repo, 'src/c.ts', 'export const c = 1;\n');
    commitAllAt(repo, '2026-02-20T08:30:00Z', 'second');

    const times = await collectFileCommitTimes(repo, ['src/a.ts', 'src/b.ts', 'src/c.ts']);

    expect(times.get('src/a.ts')).toBe(Date.parse('2026-02-20T08:30:00Z'));
    expect(times.get('src/b.ts')).toBe(Date.parse('2026-01-10T12:00:00Z'));
    expect(times.get('src/c.ts')).toBe(Date.parse('2026-02-20T08:30:00Z'));
    for (const value of times.values()) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
    }
  });

  it('未跟踪/已修改/已暂存文件回退 mtime，未改动文件仍使用提交时间', async () => {
    const repo = makeTempDir('gwd-recency-dirty-');
    initGitRepo(repo);
    writeFile(repo, 'src/tracked.ts', 'export const tracked = 1;\n');
    writeFile(repo, 'src/modified.ts', 'export const modified = 1;\n');
    commitAllAt(repo, '2025-01-01T00:00:00Z', 'base');

    const modifiedPath = writeFile(repo, 'src/modified.ts', 'export const modified = 2;\n');
    const untrackedPath = writeFile(repo, 'src/untracked.ts', 'export const untracked = 1;\n');
    const stagedPath = writeFile(repo, 'src/staged.ts', 'export const staged = 1;\n');
    setMtime(modifiedPath, '2001-03-04T00:00:00Z');
    setMtime(untrackedPath, '2002-04-05T00:00:00Z');
    setMtime(stagedPath, '2003-05-06T00:00:00Z');
    git(repo, ['add', 'src/staged.ts']);

    const times = await collectFileCommitTimes(repo, [
      'src/tracked.ts',
      'src/modified.ts',
      'src/untracked.ts',
      'src/staged.ts',
    ]);

    expect(times.get('src/tracked.ts')).toBe(Date.parse('2025-01-01T00:00:00Z'));
    expect(times.get('src/modified.ts')).toBe(fs.statSync(modifiedPath).mtimeMs);
    expect(times.get('src/untracked.ts')).toBe(fs.statSync(untrackedPath).mtimeMs);
    expect(times.get('src/staged.ts')).toBe(fs.statSync(stagedPath).mtimeMs);
  });

  it('未出现在 git 历史中的文件回退 mtime', async () => {
    const repo = makeTempDir('gwd-recency-ignored-');
    initGitRepo(repo);
    writeFile(repo, '.gitignore', '*.log\n');
    writeFile(repo, 'src/tracked.ts', 'export const tracked = 1;\n');
    commitAllAt(repo, '2025-01-01T00:00:00Z', 'base');
    const ignoredPath = writeFile(repo, 'debug.log', 'ignored\n');
    setMtime(ignoredPath, '2004-06-07T00:00:00Z');

    const times = await collectFileCommitTimes(repo, ['src/tracked.ts', 'debug.log']);

    expect(times.get('src/tracked.ts')).toBe(Date.parse('2025-01-01T00:00:00Z'));
    expect(times.get('debug.log')).toBe(fs.statSync(ignoredPath).mtimeMs);
  });

  it('路径统一归一为仓库相对 / 分隔', async () => {
    const repo = makeTempDir('gwd-recency-paths-');
    initGitRepo(repo);
    writeFile(repo, 'sub/dir/file.ts', 'export const file = 1;\n');
    commitAllAt(repo, '2026-03-01T00:00:00Z', 'base');

    const times = await collectFileCommitTimes(repo, [
      'sub\\dir\\file.ts',
      './sub/dir/file.ts',
      'sub/dir/../dir/file.ts',
    ]);

    const expected = Date.parse('2026-03-01T00:00:00Z');
    expect(times.get('sub/dir/file.ts')).toBe(expected);
    expect([...times.keys()].every((key) => !key.includes('\\'))).toBe(true);
  });

  it('忽略越界、盘符与空路径，并去重等价仓库相对路径', async () => {
    const repo = makeTempDir('gwd-recency-invalid-paths-');
    initGitRepo(repo);
    writeFile(repo, 'src/a.ts', 'export const a = 1;\n');
    commitAllAt(repo, '2026-05-01T00:00:00Z', 'base');

    const times = await collectFileCommitTimes(repo, [
      'src/a.ts',
      './src/a.ts',
      '../outside.ts',
      'C:/abs.ts',
      '',
    ]);

    expect([...times.keys()]).toEqual(['src/a.ts']);
    expect(times.get('src/a.ts')).toBe(Date.parse('2026-05-01T00:00:00Z'));
  });

  it('无 .git 目录时整体回退 mtime 且不抛错，单文件 stat 失败跳过', async () => {
    const dir = makeTempDir('gwd-recency-nogit-');
    const filePath = writeFile(dir, 'src/a.ts', 'export const a = 1;\n');
    setMtime(filePath, '2005-07-08T00:00:00Z');

    const times = await collectFileCommitTimes(dir, ['src/a.ts', 'src/missing.ts']);

    expect(times.get('src/a.ts')).toBe(fs.statSync(filePath).mtimeMs);
    expect(times.has('src/missing.ts')).toBe(false);
  });

  it('git 仓库尚无提交历史时回退 mtime 且不抛错', async () => {
    const repo = makeTempDir('gwd-recency-emptygit-');
    initGitRepo(repo);
    writeFile(repo, '.gitignore', '*.log\n');
    const ignoredPath = writeFile(repo, 'debug.log', 'ignored\n');
    setMtime(ignoredPath, '2006-08-09T00:00:00Z');

    const times = await collectFileCommitTimes(repo, ['debug.log']);

    expect(times.get('debug.log')).toBe(fs.statSync(ignoredPath).mtimeMs);
  });

  it('空路径列表与不存在的仓库路径返回空 Map', async () => {
    const repo = makeTempDir('gwd-recency-empty-');
    initGitRepo(repo);
    await expect(collectFileCommitTimes(repo, [])).resolves.toEqual(new Map());
    await expect(
      collectFileCommitTimes(path.join(repo, 'missing-repo'), ['a.ts']),
    ).resolves.toEqual(new Map());
  });
});

describe('structurePhase 写入 lastCommitAt', () => {
  const scanDeps = (allPaths: string[]) =>
    new Map([
      [
        'scan',
        {
          phaseName: 'scan',
          durationMs: 0,
          output: {
            scannedFiles: allPaths.map((filePath) => ({ path: filePath, size: 1 })),
            allPaths,
            totalFiles: allPaths.length,
            resolutionConfigs: undefined,
          },
        },
      ],
    ]) as any;

  it('结构阶段采集文件时间并写入 File 节点，Folder 不写', async () => {
    const repo = makeTempDir('gwd-recency-phase-');
    initGitRepo(repo);
    writeFile(repo, 'src/a.ts', 'export const a = 1;\n');
    commitAllAt(repo, '2026-04-05T06:07:08Z', 'base');

    const graph = createKnowledgeGraph();
    const progress: Array<{ phase: string }> = [];
    await structurePhase.execute(
      {
        repoPath: repo,
        graph,
        onProgress: (item) => progress.push(item),
        pipelineStart: 0,
      } as any,
      scanDeps(['src/a.ts']),
    );

    const fileNode = graph.getNode('File:src/a.ts')!;
    const folderNode = graph.getNode('Folder:src')!;
    expect(fileNode.properties.lastCommitAt).toBe(Date.parse('2026-04-05T06:07:08Z'));
    expect(folderNode.properties).not.toHaveProperty('lastCommitAt');
    expect(fileNode.properties).toMatchObject({ name: 'a.ts', filePath: 'src/a.ts' });
    expect(progress.map((item) => item.phase)).toContain('structure');
  });
});
