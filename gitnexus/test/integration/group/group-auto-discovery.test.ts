/**
 * 自动全局组发现、同步产物与显式配置覆盖集成测试（ticket 05）。
 * 依赖真实 bridge.lbug 写入（@ladybugdb/core），需加入 vitest.config.ts 的 LBUG_DB_TESTS 串行列表。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_SPAWN_PREFIX } from '../../helpers/cli-entry.js';
import { resolveGroupConfig } from '../../../src/core/group/auto-group.js';
import { GroupService } from '../../../src/core/group/service.js';
import { getGroupDir } from '../../../src/core/group/storage.js';
import { syncGroup } from '../../../src/core/group/sync.js';
import type { StoredContract } from '../../../src/core/group/types.js';
import { makeGroupToolPort } from '../../unit/group/fixtures.js';

let home: string;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function runCli(cliHome: string, args: string[]) {
  return spawnSync(process.execPath, [...CLI_SPAWN_PREFIX, 'group', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 20000,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GITNEXUS_HOME: cliHome },
  });
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-auto-group-int-'));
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

let uidSeq = 0;

function httpContract(
  role: 'provider' | 'consumer',
  route: string,
  repo: string,
  serviceName?: string,
): StoredContract {
  const uid = `uid-${++uidSeq}`;
  return {
    contractId: `http::GET::${route}`,
    type: 'http',
    role,
    symbolUid: uid,
    symbolRef: { filePath: `${repo}/src/index.ts`, name: `fn_${uid}` },
    symbolName: `fn_${uid}`,
    confidence: 0.9,
    meta: {
      method: 'GET',
      path: route,
      ...(serviceName ? { serviceName } : {}),
    },
    repo,
  };
}

function pair(route: string, providerRepo: string, consumerRepo: string, serviceName?: string) {
  return [
    httpContract('provider', route, providerRepo, serviceName),
    httpContract('consumer', route, consumerRepo, serviceName),
  ];
}

describe('自动 global 组同步与显式覆盖', () => {
  it('无显式配置时首次同步创建 groups/global 与产物，自动组成员覆盖全部 registry 仓库且默认噪声过滤生效', async () => {
    writeRegistry(['repo-a', 'repo-b', 'repo-c']);
    const config = await resolveGroupConfig('global', home);
    expect(Object.keys(config.repos).sort()).toEqual(['repo-a', 'repo-b', 'repo-c']);

    const noisyRoutes = [
      '/health',
      '/healthz',
      '/ping',
      '/ready',
      '/readiness',
      '/liveness',
      '/actuator/health',
      '/{param}',
      '/{param}/{param}',
    ];
    const contracts: StoredContract[] = [
      ...pair('/api/orders', 'repo-b', 'repo-a', 'order_service'),
      ...pair('/orders/{param}', 'repo-b', 'repo-a'),
      ...noisyRoutes.flatMap((route) => pair(route, 'repo-b', 'repo-a')),
    ];

    const groupDir = getGroupDir(home, 'global');
    expect(fs.existsSync(groupDir)).toBe(false);

    const result = await syncGroup(config, {
      extractorOverride: async () => contracts,
      groupDir,
    });

    expect(result.registryOutcome).toBe('written');
    expect(fs.existsSync(groupDir)).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'contracts.json'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'bridge.lbug'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'meta.json'))).toBe(true);
    // 自动组同步不写显式 group.yaml。
    expect(fs.existsSync(path.join(groupDir, 'group.yaml'))).toBe(false);

    const linkedIds = result.crossLinks.map((l) => l.contractId).sort();
    expect(linkedIds).toEqual(['http::GET::/api/orders', 'http::GET::/orders/{param}']);
    const orderLink = result.crossLinks.find((l) => l.contractId === 'http::GET::/api/orders');
    expect(orderLink).toMatchObject({
      serviceName: 'ORDER-SERVICE',
      from: { repo: 'repo-a' },
      to: { repo: 'repo-b' },
    });
    // 噪声契约仍被提取，只是不参与建链。
    const extractedIds = result.contracts.map((c) => c.contractId);
    expect(extractedIds).toContain('http::GET::/health');
    expect(extractedIds).toContain('http::GET::/{param}');

    const service = new GroupService(makeGroupToolPort(home));
    const listed = (await service.groupContracts({ name: 'global' })) as {
      contracts: StoredContract[];
      crossLinks: Array<{ contractId: string }>;
    };
    expect(listed.crossLinks.map((l) => l.contractId).sort()).toEqual(linkedIds);
    expect(listed.contracts.some((c) => c.contractId === 'http::GET::/health')).toBe(true);
  });

  it('显式 groups/global/group.yaml 完全覆盖自动组：成员、过滤与 manifest links 均以用户配置为准', async () => {
    writeRegistry(['repo-a', 'repo-b', 'repo-c']);
    const autoBefore = await resolveGroupConfig('global', home);
    expect(Object.keys(autoBefore.repos).sort()).toEqual(['repo-a', 'repo-b', 'repo-c']);

    const explicitYaml = `version: 1
name: global
description: "自定义全局组"
repos:
  app/a: repo-a
  app/b: repo-b
links:
  - from: app/a
    to: app/b
    type: custom
    contract: rotateSigningKey
    role: consumer
detect:
  http: false
  grpc: false
  thrift: false
  topics: false
  includes: false
  workspace_deps: false
matching:
  exclude_links_paths: []
  exclude_links_param_only_paths: false
`;
    const groupDir = getGroupDir(home, 'global');
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(path.join(groupDir, 'group.yaml'), explicitYaml, 'utf8');

    const config = await resolveGroupConfig('global', home);
    expect(Object.keys(config.repos)).toEqual(['app/a', 'app/b']);
    expect(config.repos['repo-c']).toBeUndefined();
    expect(config.links).toHaveLength(1);
    expect(config.matching.exclude_links_paths).toEqual([]);
    expect(config.matching.exclude_links_param_only_paths).toBe(false);

    const contracts: StoredContract[] = [
      ...pair('/health', 'app/b', 'app/a'),
      ...pair('/{param}', 'app/b', 'app/a'),
    ];
    const result = await syncGroup(config, {
      extractorOverride: async () => contracts,
      groupDir,
    });

    expect(result.registryOutcome).toBe('written');
    expect(result.crossLinks.map((l) => l.contractId).sort()).toEqual([
      'custom::rotateSigningKey',
      'http::GET::/health',
      'http::GET::/{param}',
    ]);
    expect(result.crossLinks.find((l) => l.contractId === 'custom::rotateSigningKey')).toMatchObject(
      {
        matchType: 'manifest',
        from: { repo: 'app/a' },
        to: { repo: 'app/b' },
      },
    );
    // 显式 group.yaml 不被同步改写。
    expect(fs.readFileSync(path.join(groupDir, 'group.yaml'), 'utf8')).toBe(explicitYaml);
  });
});

describe('GroupService.groupSync — global 首次同步', () => {
  it('空 registry 下首次 group_sync 自动创建 groups/global 并写出空产物', async () => {
    fs.writeFileSync(path.join(home, 'registry.json'), '[]', 'utf8');
    const groupDir = getGroupDir(home, 'global');
    expect(fs.existsSync(groupDir)).toBe(false);

    const service = new GroupService(makeGroupToolPort(home));
    const result = await service.groupSync({ name: 'global' });

    expect(result).toMatchObject({
      contracts: 0,
      crossLinks: 0,
      unmatched: 0,
      missingRepos: [],
      unreadableRepos: [],
      suppressedMatchStages: [],
      registryOutcome: 'written',
    });
    expect(fs.existsSync(groupDir)).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'contracts.json'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'bridge.lbug'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'meta.json'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'group.yaml'))).toBe(false);

    const registry = JSON.parse(
      fs.readFileSync(path.join(groupDir, 'contracts.json'), 'utf8'),
    ) as { contracts: unknown[]; crossLinks: unknown[] };
    expect(registry.contracts).toEqual([]);
    expect(registry.crossLinks).toEqual([]);

    const contracts = await service.groupContracts({ name: 'global' });
    expect(contracts).toMatchObject({ contracts: [], crossLinks: [] });
  });
});

describe('CLI group — 自动 global 组', () => {
  it('list 展示自动组，sync global 首次创建目录与产物', () => {
    const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-auto-group-cli-'));
    try {
      fs.writeFileSync(path.join(cliHome, 'registry.json'), '[]', 'utf8');

      const list = runCli(cliHome, ['list']);
      expect(list.status).toBe(0);
      expect(list.stdout).toContain('global (auto)');

      const detail = runCli(cliHome, ['list', 'global']);
      expect(detail.status).toBe(0);
      expect(detail.stdout).toContain('Group: global (auto)');
      expect(fs.existsSync(path.join(cliHome, 'groups', 'global'))).toBe(false);

      const sync = runCli(cliHome, ['sync', 'global', '--json']);
      expect(sync.status).toBe(0);
      const payload = JSON.parse(sync.stdout.slice(sync.stdout.indexOf('{'))) as {
        registryOutcome: string;
        contracts: unknown[];
      };
      expect(payload.registryOutcome).toBe('written');
      expect(payload.contracts).toEqual([]);

      const groupDir = path.join(cliHome, 'groups', 'global');
      expect(fs.existsSync(path.join(groupDir, 'contracts.json'))).toBe(true);
      expect(fs.existsSync(path.join(groupDir, 'bridge.lbug'))).toBe(true);
      expect(fs.existsSync(path.join(groupDir, 'meta.json'))).toBe(true);
      expect(fs.existsSync(path.join(groupDir, 'group.yaml'))).toBe(false);
    } finally {
      fs.rmSync(cliHome, { recursive: true, force: true });
    }
  }, 60000);
});
