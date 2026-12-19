import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GroupService } from '../../../src/core/group/service.js';
import { runGroupImpact } from '../../../src/core/group/cross-impact.js';
import { runGroupTrace } from '../../../src/core/group/cross-trace.js';
import { resolveAtGroupMemberRepoPath } from '../../../src/core/group/resolve-at-member.js';
import { listGroups } from '../../../src/core/group/storage.js';
import { makeGroupToolPort } from './fixtures.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-auto-group-svc-'));
  vi.stubEnv('GITNEXUS_HOME', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function writeRegistry(names: string[]): void {
  fs.writeFileSync(
    path.join(home, 'registry.json'),
    JSON.stringify(
      names.map((name) => ({
        name,
        path: path.join(home, 'repos', name),
        storagePath: path.join(home, 'repos', name, '.gitnexus'),
        indexedAt: '2026-01-01T00:00:00.000Z',
        lastCommit: 'abc123',
      })),
    ),
    'utf8',
  );
}

function writeExplicitGroup(name: string, yaml: string): string {
  const groupDir = path.join(home, 'groups', name);
  fs.mkdirSync(groupDir, { recursive: true });
  fs.writeFileSync(path.join(groupDir, 'group.yaml'), yaml, 'utf8');
  return groupDir;
}

describe('GroupService — 自动 global 组', () => {
  it('group_list 无显式配置时列出 global 并 additive 标记自动组', async () => {
    writeRegistry(['repo-a', 'repo-b']);
    const service = new GroupService(makeGroupToolPort(home));

    const list = (await service.groupList({})) as { groups: string[]; autoGroups?: string[] };
    expect(list.groups).toEqual(['global']);
    expect(list.autoGroups).toEqual(['global']);

    const detail = (await service.groupList({ name: 'global' })) as {
      name: string;
      repos: Record<string, string>;
      links: unknown[];
      auto?: boolean;
    };
    expect(detail.name).toBe('global');
    expect(detail.repos).toEqual({ 'repo-a': 'repo-a', 'repo-b': 'repo-b' });
    expect(detail.links).toEqual([]);
    expect(detail.auto).toBe(true);
    expect(fs.existsSync(path.join(home, 'groups', 'global'))).toBe(false);
  });

  it('group_list 保留显式组顺序并把自动 global 追加在末尾', async () => {
    writeRegistry(['repo-a']);
    writeExplicitGroup('zeta', 'version: 1\nname: zeta\nrepos:\n  app/z: repo-a\n');
    writeExplicitGroup('alpha', 'version: 1\nname: alpha\nrepos:\n  app/a: repo-a\n');
    const explicit = await listGroups();

    const service = new GroupService(makeGroupToolPort(home));
    const list = (await service.groupList({})) as { groups: string[]; autoGroups?: string[] };

    expect(list.groups).toEqual([...explicit, 'global']);
    expect(list.autoGroups).toEqual(['global']);
  });

  it('显式 global/group.yaml 存在时按显式组展示且不标记 auto', async () => {
    writeRegistry(['repo-a', 'repo-b']);
    const yaml = `version: 1
name: global
description: "自定义"
repos:
  app/a: repo-a
links: []
`;
    writeExplicitGroup('global', yaml);
    const service = new GroupService(makeGroupToolPort(home));

    const list = (await service.groupList({})) as { groups: string[]; autoGroups?: string[] };
    expect(list.groups).toContain('global');
    expect(list.autoGroups).toBeUndefined();

    const detail = (await service.groupList({ name: 'global' })) as {
      name: string;
      description: string;
      repos: Record<string, string>;
      auto?: boolean;
    };
    expect(detail).toEqual({
      name: 'global',
      description: '自定义',
      repos: { 'app/a': 'repo-a' },
      links: [],
    });
    expect(detail.auto).toBeUndefined();
  });

  it('只读查询读取自动 global 组不创建目录、不写盘、不触发同步', async () => {
    writeRegistry(['repo-a', 'repo-b']);
    const query = vi.fn(async () => ({ processes: [{ id: 'p1', name: '流程' }] }));
    const context = vi.fn(async () => ({
      status: 'found' as const,
      symbol: { filePath: 'src/a.ts', uid: 'uid-1', name: 'X' },
    }));
    const port = makeGroupToolPort(home, { query, context });
    const service = new GroupService(port);

    const contracts = (await service.groupContracts({ name: 'global' })) as { error: string };
    expect(contracts.error).toContain('No contracts.json for group "global"');

    const status = (await service.groupStatus({ name: 'global' })) as {
      group: string;
      repos: Record<string, unknown>;
    };
    expect(status.group).toBe('global');
    expect(Object.keys(status.repos).sort()).toEqual(['repo-a', 'repo-b']);

    const queryResult = (await service.groupQuery({ name: 'global', query: 'auth' })) as {
      per_repo: Array<{ repo: string; count: number }>;
    };
    expect(queryResult.per_repo).toEqual([
      { repo: 'repo-a', count: 1 },
      { repo: 'repo-b', count: 1 },
    ]);
    expect(query).toHaveBeenCalledTimes(2);

    const contextResult = (await service.groupContext({ name: 'global', target: 'X' })) as {
      results: Array<{ repoPath: string; registryName: string }>;
    };
    expect(contextResult.results.map((r) => r.repoPath).sort()).toEqual(['repo-a', 'repo-b']);
    expect(context).toHaveBeenCalledTimes(2);

    expect(fs.existsSync(path.join(home, 'groups', 'global'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'groups', 'global', 'contracts.json'))).toBe(false);
  });

  it('显式 global/group.yaml 的成员范围优先于自动组（仅查询显式成员）', async () => {
    writeRegistry(['repo-a', 'repo-b']);
    writeExplicitGroup(
      'global',
      'version: 1\nname: global\nrepos:\n  app/a: repo-a\n',
    );
    const query = vi.fn(async () => ({ processes: [{ id: 'p1', name: '流程' }] }));
    const port = makeGroupToolPort(home, { query });
    const service = new GroupService(port);

    const result = (await service.groupQuery({ name: 'global', query: 'auth' })) as {
      per_repo: Array<{ repo: string; count: number }>;
    };

    expect(result.per_repo).toEqual([{ repo: 'app/a', count: 1 }]);
    expect(port.resolveRepo).toHaveBeenCalledTimes(1);
    expect(port.resolveRepo).toHaveBeenCalledWith('repo-a');
  });

  it('@global 成员路由统一解析自动组且不写盘', async () => {
    writeRegistry(['repo-b', 'repo-a']);

    await expect(resolveAtGroupMemberRepoPath('global', undefined)).resolves.toEqual({
      ok: true,
      repoPath: 'repo-a',
    });
    await expect(resolveAtGroupMemberRepoPath('global', 'repo-b')).resolves.toEqual({
      ok: true,
      repoPath: 'repo-b',
    });
    expect(fs.existsSync(path.join(home, 'groups', 'global'))).toBe(false);
  });

  it('其他组缺省仍返回 not found', async () => {
    writeRegistry(['repo-a']);
    const service = new GroupService(makeGroupToolPort(home));

    await expect(service.groupList({ name: 'missing' })).resolves.toEqual({
      error: 'Group "missing" not found. Run group_list to see configured groups.',
    });
    await expect(service.groupContracts({ name: 'missing' })).resolves.toEqual({
      error: 'Group "missing" not found. Run group_list to see configured groups.',
    });
    await expect(service.groupStatus({ name: 'missing' })).resolves.toEqual({
      error: 'Group "missing" not found. Run group_list to see configured groups.',
    });
    await expect(service.groupQuery({ name: 'missing', query: 'auth' })).resolves.toEqual({
      error: 'Group "missing" not found. Run group_list to see configured groups.',
    });
    expect(fs.existsSync(path.join(home, 'groups', 'missing'))).toBe(false);
  });
});

describe('跨仓 trace/impact — 自动 global 组只读解析', () => {
  it('无显式配置时解析自动组成员且不创建目录或触发同步', async () => {
    writeRegistry(['repo-a']);
    const resolveSymbol = vi.fn(async () => ({ kind: 'not_found' as const }));
    const trace = vi.fn(async () => ({ status: 'no_path' as const }));
    const port = makeGroupToolPort(home, { resolveSymbol, trace });

    const traceResult = await runGroupTrace(
      { port, gitnexusDir: home },
      { name: 'global', from: 'start', to: 'end' },
    );
    expect(traceResult.status).toBe('not_found');
    expect(resolveSymbol).toHaveBeenCalled();
    expect(port.resolveRepo).toHaveBeenCalledWith('repo-a');

    const impactResult = await runGroupImpact(
      { port, gitnexusDir: home },
      { name: 'global', repo: 'repo-a', target: 'foo', direction: 'upstream' },
    );
    expect(impactResult).not.toEqual(
      expect.objectContaining({ error: expect.stringContaining('not found') }),
    );
    expect(port.impact).toHaveBeenCalled();

    expect(fs.existsSync(path.join(home, 'groups', 'global'))).toBe(false);
  });
});
