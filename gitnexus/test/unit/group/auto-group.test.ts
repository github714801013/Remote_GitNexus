import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUTO_GLOBAL_GROUP_NAME,
  isAutoGlobalGroup,
  resolveGroupConfig,
} from '../../../src/core/group/auto-group.js';
import { GroupNotFoundError, parseGroupConfig } from '../../../src/core/group/config-parser.js';
import { AUTO_GROUP_MATCHING_DEFAULTS } from '../../../src/core/group/matching.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-auto-group-'));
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

describe('resolveGroupConfig — 自动全局组', () => {
  it('无显式配置时从 registry 生成 global 自动组并启用默认噪声过滤', async () => {
    writeRegistry(['repo-b', 'repo-a', 'repo-c']);
    // 未注册目录即使存在也不得纳入自动组成员。
    fs.mkdirSync(path.join(home, 'repos', 'unregistered'), { recursive: true });

    const config = await resolveGroupConfig(AUTO_GLOBAL_GROUP_NAME, home);

    expect(AUTO_GLOBAL_GROUP_NAME).toBe('global');
    expect(config.name).toBe('global');
    expect(config.version).toBe(1);
    expect(config.repos).toEqual({
      'repo-b': 'repo-b',
      'repo-a': 'repo-a',
      'repo-c': 'repo-c',
    });
    expect(config.links).toEqual([]);
    expect(config.packages).toEqual({});
    expect(config.detect).toEqual({
      http: true,
      graphql: false,
      grpc: true,
      thrift: true,
      topics: true,
      includes: false,
      workspace_deps: false,
    });
    expect(config.matching).toMatchObject({
      exclude_links_paths: [...AUTO_GROUP_MATCHING_DEFAULTS.exclude_links_paths!],
      exclude_links_param_only_paths: true,
      min_confidence: 0,
      exclude_services: [],
      exclude_repos: [],
    });
    expect(isAutoGlobalGroup('global', home)).toBe(true);
    // 只读解析不创建组目录。
    expect(fs.existsSync(path.join(home, 'groups', 'global'))).toBe(false);
  });

  it('显式 groups/global/group.yaml 完全优先，成员、过滤与 links 以用户配置为准', async () => {
    writeRegistry(['repo-a', 'repo-b', 'repo-c']);
    const yaml = `version: 1
name: global
description: "显式覆盖"
repos:
  app/a: repo-a
  app/b: repo-b
links:
  - from: app/a
    to: app/b
    type: http
    contract: /api/custom
    role: consumer
detect:
  http: false
matching:
  exclude_links_paths: []
  exclude_links_param_only_paths: false
`;
    const groupDir = writeExplicitGroup('global', yaml);

    const config = await resolveGroupConfig('global', home);

    expect(config).toEqual(parseGroupConfig(yaml));
    expect(Object.keys(config.repos)).toEqual(['app/a', 'app/b']);
    expect(config.repos['repo-c']).toBeUndefined();
    expect(config.links).toHaveLength(1);
    expect(config.detect.http).toBe(false);
    expect(config.detect.grpc).toBe(true);
    expect(config.matching.exclude_links_paths).toEqual([]);
    expect(config.matching.exclude_links_param_only_paths).toBe(false);
    expect(isAutoGlobalGroup('global', home)).toBe(false);
    expect(fs.readFileSync(path.join(groupDir, 'group.yaml'), 'utf8')).toBe(yaml);
  });

  it('其他组缺省仍抛 GroupNotFoundError 且不创建目录', async () => {
    writeRegistry(['repo-a']);

    await expect(resolveGroupConfig('team', home)).rejects.toBeInstanceOf(GroupNotFoundError);
    expect(fs.existsSync(path.join(home, 'groups', 'team'))).toBe(false);
    expect(isAutoGlobalGroup('team', home)).toBe(false);
  });

  it('显式其他组按既有 group.yaml 加载', async () => {
    writeRegistry(['repo-a']);
    const yaml = `version: 1
name: team
repos:
  app/a: repo-a
`;
    writeExplicitGroup('team', yaml);

    const config = await resolveGroupConfig('team', home);

    expect(config).toEqual(parseGroupConfig(yaml));
    expect(isAutoGlobalGroup('team', home)).toBe(false);
  });

  it('registry 缺失时生成空成员自动组且不写盘', async () => {
    const config = await resolveGroupConfig('global', home);

    expect(config.repos).toEqual({});
    expect(config.links).toEqual([]);
    expect(fs.existsSync(path.join(home, 'groups', 'global'))).toBe(false);
  });

  it('registry 损坏时报错而不是当作空注册表', async () => {
    fs.writeFileSync(path.join(home, 'registry.json'), '{not json', 'utf8');

    await expect(resolveGroupConfig('global', home)).rejects.toThrow(/registry is corrupt/i);
    expect(fs.existsSync(path.join(home, 'groups', 'global'))).toBe(false);
  });
});
