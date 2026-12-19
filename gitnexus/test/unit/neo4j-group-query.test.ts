/**
 * 工单 04：Neo4j 模式组查询切换单测。
 * 全部 Neo4j 关联读取与本地 bridge 均以 mock 隔离，不连接真实 Neo4j/lbug。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GroupService, type GroupToolPort } from '../../src/core/group/service.js';
import {
  loadGroupRegistryForRead,
  openGroupAssociation,
} from '../../src/core/group/association-source.js';
import type {
  BridgeHandle,
  BridgeMeta,
  ContractRegistry,
  CrossLink,
  StoredContract,
} from '../../src/core/group/types.js';

const mocks = vi.hoisted(() => ({
  isNeo4jBackendEnabled: vi.fn(() => true),
  groupAssociationMeta: vi.fn(),
  openGroupAssociationSnapshot: vi.fn(),
  readGroupAssociation: vi.fn(),
  queryAssociationNeighborRows: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  queryAssociationCrossingsFrom: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  ensureBridgeReady: vi.fn(),
  checkStaleness: vi.fn(),
  readContractRegistry: vi.fn(),
}));

vi.mock('../../src/core/neo4j/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/neo4j/config.js')>();
  return { ...actual, isNeo4jBackendEnabled: mocks.isNeo4jBackendEnabled };
});

vi.mock('../../src/core/neo4j/group-association-store.js', () => ({
  NO_GROUP_ASSOCIATION_ERROR: (groupName: string) =>
    `No Neo4j group association for group "${groupName}". Run group_sync first.`,
  GROUP_ASSOCIATION_CONSTRAINTS: [],
  GROUP_ASSOCIATION_INDEXES: [],
  ensureGroupAssociationSchema: vi.fn(),
  replaceGroupAssociation: vi.fn(),
  groupAssociationMeta: mocks.groupAssociationMeta,
  openGroupAssociationSnapshot: mocks.openGroupAssociationSnapshot,
  readGroupAssociation: mocks.readGroupAssociation,
  queryAssociationNeighborRows: mocks.queryAssociationNeighborRows,
  queryAssociationCrossingsFrom: mocks.queryAssociationCrossingsFrom,
}));

vi.mock('../../src/core/group/cross-impact.js', () => ({
  ensureBridgeReady: mocks.ensureBridgeReady,
}));

vi.mock('../../src/core/git-staleness.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/git-staleness.js')>();
  return { ...actual, checkStaleness: mocks.checkStaleness };
});

vi.mock('../../src/core/group/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/group/storage.js')>();
  return { ...actual, readContractRegistry: mocks.readContractRegistry };
});

vi.mock('../../src/core/lbug/pool-adapter.js', () => ({
  initLbug: vi.fn(),
  executeQuery: vi.fn(),
  executeParameterized: vi.fn(),
  ensureVectorExtension: vi.fn(),
  closeLbug: vi.fn(),
  isLbugReady: vi.fn(() => true),
  statDbIdentity: vi.fn(),
  dbIdentityChanged: vi.fn(),
  getLbugDbIdentity: vi.fn(),
  pinRepo: vi.fn(() => () => {}),
  isWriteQuery: vi.fn(() => false),
}));

const noGroupAssociationError = (groupName: string): string =>
  `No Neo4j group association for group "${groupName}". Run group_sync first.`;

const makeContract = (overrides: Partial<StoredContract> = {}): StoredContract => ({
  contractId: 'http::GET::/api/users',
  type: 'http',
  role: 'provider',
  symbolUid: 'uid-provider',
  symbolRef: { filePath: 'src/routes.ts', name: 'getUsers' },
  symbolName: 'getUsers',
  confidence: 0.9,
  meta: {},
  repo: 'app/backend',
  ...overrides,
});

const makeRegistry = (overrides: Partial<ContractRegistry> = {}): ContractRegistry => {
  const provider = makeContract();
  const consumer = makeContract({
    role: 'consumer',
    repo: 'app/frontend',
    symbolUid: 'uid-consumer',
    symbolRef: { filePath: 'src/client.ts', name: 'fetchUsers' },
    symbolName: 'fetchUsers',
  });
  const grpc = makeContract({
    contractId: 'grpc::Users/GetUser',
    type: 'grpc',
    symbolUid: 'uid-grpc',
    symbolRef: { filePath: 'src/users.proto', name: 'GetUser' },
    symbolName: 'GetUser',
  });
  const topic = makeContract({
    contractId: 'topic::user-events',
    type: 'topic',
    symbolUid: 'uid-topic',
    symbolRef: { filePath: 'src/events.ts', name: 'publishUser' },
    symbolName: 'publishUser',
  });
  const crossLinks: CrossLink[] = [
    {
      from: {
        repo: 'app/frontend',
        symbolUid: consumer.symbolUid,
        symbolRef: consumer.symbolRef,
      },
      to: {
        repo: 'app/backend',
        symbolUid: provider.symbolUid,
        symbolRef: provider.symbolRef,
      },
      type: 'http',
      contractId: provider.contractId,
      matchType: 'exact',
      confidence: 0.9,
      serviceName: 'backend',
    },
  ];
  return {
    version: 1,
    generatedAt: '2026-12-19T10:00:00.000Z',
    repoSnapshots: {
      'app/backend': { indexedAt: '2026-12-18T10:00:00.000Z', lastCommit: 'backend-sha' },
      'app/frontend': { indexedAt: '2026-12-18T11:00:00.000Z', lastCommit: 'frontend-sha' },
    },
    missingRepos: [],
    unreadableRepos: [],
    suppressedMatchStages: [],
    services: [
      {
        serviceName: 'backend',
        displayName: 'Backend Service',
        repo: 'app/backend',
        service: 'services/backend',
        source: 'spring.application.name',
      },
    ],
    contracts: [provider, consumer, grpc, topic],
    crossLinks,
    ...overrides,
  };
};

const writeGroupYaml = (
  home: string,
  name: string,
  repos: Record<string, string> = { 'app/backend': 'backend', 'app/frontend': 'frontend' },
): string => {
  const groupDir = path.join(home, 'groups', name);
  fs.mkdirSync(groupDir, { recursive: true });
  const lines = Object.entries(repos)
    .map(([repoPath, registryName]) => `  ${repoPath}: ${registryName}`)
    .join('\n');
  fs.writeFileSync(
    path.join(groupDir, 'group.yaml'),
    `version: 1\nname: ${name}\nrepos:\n${lines}\n`,
    'utf8',
  );
  return groupDir;
};

const writeMeta = (home: string, registryName: string, meta: Record<string, unknown>): void => {
  const storagePath = path.join(home, 'repos', registryName, '.gitnexus');
  fs.mkdirSync(storagePath, { recursive: true });
  fs.writeFileSync(path.join(storagePath, 'gitnexus.json'), JSON.stringify(meta), 'utf8');
};

const writeGlobalRegistry = (home: string, names: string[]): void => {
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
};

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-neo4j-group-query-'));
  vi.stubEnv('GITNEXUS_HOME', home);
  vi.clearAllMocks();
  mocks.isNeo4jBackendEnabled.mockReturnValue(true);
  mocks.groupAssociationMeta.mockReset().mockResolvedValue(null);
  mocks.openGroupAssociationSnapshot.mockReset().mockResolvedValue(null);
  mocks.readGroupAssociation.mockReset().mockResolvedValue(null);
  mocks.readContractRegistry.mockReset().mockResolvedValue(null);
  mocks.checkStaleness.mockReset().mockReturnValue({
    isStale: false,
    commitsBehind: 0,
    status: 'current',
  });
  mocks.ensureBridgeReady.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const makePort = (overrides: Partial<GroupToolPort> = {}): GroupToolPort => ({
  resolveRepo: vi.fn(async (name?: string) => ({
    id: name ?? 'repo',
    name: name ?? 'repo',
    repoPath: path.join(home, 'repos', name ?? 'repo'),
    storagePath: path.join(home, 'repos', name ?? 'repo', '.gitnexus'),
  })),
  impact: vi.fn(async () => ({ target: {}, byDepth: {} })),
  query: vi.fn(async () => ({
    processes: [{ id: 'p1', heuristicLabel: 'Proc' }],
    process_symbols: [{ id: 's1', process_id: 'p1', filePath: 'services/auth/a.ts' }],
  })),
  impactByUid: vi.fn(async () => null),
  context: vi.fn(async () => ({
    status: 'found',
    symbol: { filePath: 'services/auth/x.ts', uid: 'u1', name: 'X' },
  })),
  ...overrides,
});

const makeSnapshot = (meta: BridgeMeta, groupName = 'shop') => ({
  meta,
  queryNeighbors: (params: any) => mocks.queryAssociationNeighborRows(groupName, params),
  queryCrossings: (fromRepo: string, limit: number) =>
    mocks.queryAssociationCrossingsFrom(groupName, fromRepo, limit),
  close: vi.fn(async () => undefined),
});

describe('association-source 后端选择', () => {
  it('Neo4j 模式 openGroupAssociation 返回 neo4j 来源且不读取本地 bridge', async () => {
    const groupDir = path.join(home, 'groups', 'shop');
    fs.mkdirSync(groupDir, { recursive: true });
    // 故意放损坏的本地 meta.json，确认 Neo4j 分支不会触碰本地桥接元数据。
    fs.writeFileSync(path.join(groupDir, 'meta.json'), '{bad json', 'utf8');
    const meta: BridgeMeta = {
      version: 2,
      generatedAt: '2026-12-19T10:00:00.000Z',
      missingRepos: [],
      pairedWithDatabase: true,
      repoListsUnreadable: false,
    };
    const snapshot = makeSnapshot(meta);
    mocks.openGroupAssociationSnapshot.mockResolvedValue(snapshot);

    const source = await openGroupAssociation('shop', groupDir);

    expect(source).toEqual({ kind: 'neo4j', groupName: 'shop', meta, snapshot });
    expect(mocks.openGroupAssociationSnapshot).toHaveBeenCalledWith('shop');
    expect(mocks.ensureBridgeReady).not.toHaveBeenCalled();
  });

  it('Neo4j 模式组不存在时返回稳定未同步错误', async () => {
    mocks.openGroupAssociationSnapshot.mockResolvedValue(null);

    const source = await openGroupAssociation('shop', path.join(home, 'groups', 'shop'));

    expect(source).toEqual({ error: noGroupAssociationError('shop') });
    expect(mocks.openGroupAssociationSnapshot).toHaveBeenCalledWith('shop');
    expect(mocks.ensureBridgeReady).not.toHaveBeenCalled();
  });

  it('Neo4j 模式读取异常包装为含组名的脱敏错误', async () => {
    vi.stubEnv('GITNEXUS_NEO4J_PASSWORD', 'p@ss-secret');
    mocks.openGroupAssociationSnapshot.mockRejectedValue(
      new Error(
        'connect bolt://neo4j:topsecret@db.local:7687 failed p@ss-secret Authorization: Basic dXNlcjp0b3BzZWNyZXQ=',
      ),
    );

    const source = (await openGroupAssociation('shop', path.join(home, 'groups', 'shop'))) as {
      error: string;
    };

    expect(source.error).toContain('shop');
    expect(source.error).not.toContain('topsecret');
    expect(source.error).not.toContain('p@ss-secret');
    expect(source.error).not.toContain('dXNlcjp0b3BzZWNyZXQ');
  });

  it('本地模式 openGroupAssociation 沿用 ensureBridgeReady 语义', async () => {
    mocks.isNeo4jBackendEnabled.mockReturnValue(false);
    const handle = { groupDir: '/tmp/group' } as unknown as BridgeHandle;
    const meta: BridgeMeta = {
      version: 2,
      generatedAt: '2026-12-19T10:00:00.000Z',
      missingRepos: [],
    };
    mocks.ensureBridgeReady.mockResolvedValue({ handle, meta });

    const source = await openGroupAssociation('shop', '/tmp/group');

    expect(source).toEqual({ kind: 'local', handle, meta });
    expect(mocks.ensureBridgeReady).toHaveBeenCalledWith('/tmp/group');
    expect(mocks.openGroupAssociationSnapshot).not.toHaveBeenCalled();
  });

  it('本地模式 ensureBridgeReady 错误原样返回', async () => {
    mocks.isNeo4jBackendEnabled.mockReturnValue(false);
    mocks.ensureBridgeReady.mockResolvedValue({ error: 'No bridge.lbug in this group directory.' });

    const source = await openGroupAssociation('shop', '/tmp/group');

    expect(source).toEqual({ error: 'No bridge.lbug in this group directory.' });
  });
});

describe('loadGroupRegistryForRead', () => {
  it('Neo4j 模式返回兼容 loadContractRegistryResilient 的成功结构', async () => {
    const registry = makeRegistry();
    mocks.readGroupAssociation.mockResolvedValue(registry);

    const loaded = await loadGroupRegistryForRead('shop');

    expect(loaded).toEqual({
      ok: true,
      registry,
      skippedCorrupt: 0,
      suppressionUnreadable: false,
    });
    expect(mocks.readGroupAssociation).toHaveBeenCalledWith('shop');
  });

  it('Neo4j 模式组不存在返回未同步错误', async () => {
    mocks.readGroupAssociation.mockResolvedValue(null);

    const loaded = await loadGroupRegistryForRead('shop');

    expect(loaded).toEqual({ ok: false, error: noGroupAssociationError('shop') });
  });

  it('Neo4j 模式读取异常返回可读脱敏错误', async () => {
    mocks.readGroupAssociation.mockRejectedValue(new Error('bolt://u:secret@h Neo4j unavailable'));

    const loaded = (await loadGroupRegistryForRead('shop')) as { ok: false; error: string };

    expect(loaded.ok).toBe(false);
    expect(loaded.error).toContain('shop');
    expect(loaded.error).not.toContain('secret');
  });

  it('本地模式返回 null 且不读取 Neo4j 关联', async () => {
    mocks.isNeo4jBackendEnabled.mockReturnValue(false);

    await expect(loadGroupRegistryForRead('shop')).resolves.toBeNull();
    expect(mocks.readGroupAssociation).not.toHaveBeenCalled();
  });
});

describe('GroupService.groupContracts — Neo4j 模式', () => {
  it('读取 Neo4j 关联并保留契约、链接、完整性、服务与截断输出', async () => {
    const groupDir = writeGroupYaml(home, 'shop');
    // 本地遗留 contracts.json 必须被忽略。
    fs.writeFileSync(
      path.join(groupDir, 'contracts.json'),
      JSON.stringify({
        ...makeRegistry(),
        contracts: [makeContract({ contractId: 'local::only' })],
      }),
      'utf8',
    );
    const registry = makeRegistry();
    mocks.readGroupAssociation.mockResolvedValue(registry);

    const result = (await new GroupService(makePort()).groupContracts({ name: 'shop' })) as {
      contracts: StoredContract[];
      crossLinks: CrossLink[];
      missingRepos: string[];
      unreadableRepos?: string[];
      suppressedMatchStages?: string[];
      services?: unknown[];
      truncated: boolean;
      truncationReason?: string;
      riskEpistemic?: string;
      skippedCorrupt?: number;
      error?: string;
    };

    expect(result.error).toBeUndefined();
    expect(result.contracts).toHaveLength(4);
    expect(result.contracts.map((c) => c.contractId)).not.toContain('local::only');
    expect(result.crossLinks).toEqual(registry.crossLinks);
    expect(result.missingRepos).toEqual([]);
    expect(result.unreadableRepos).toEqual([]);
    expect(result.suppressedMatchStages).toEqual([]);
    expect(result.services).toEqual(registry.services);
    expect(result.truncated).toBe(false);
    expect(result.truncationReason).toBeUndefined();
    expect(result.riskEpistemic).toBeUndefined();
    expect(result.skippedCorrupt).toBeUndefined();
    expect(mocks.ensureBridgeReady).not.toHaveBeenCalled();
  });

  it('保留 type、repo、unmatchedOnly 过滤语义', async () => {
    writeGroupYaml(home, 'shop');
    const registry = makeRegistry();
    mocks.readGroupAssociation.mockResolvedValue(registry);
    const svc = new GroupService(makePort());

    const byType = (await svc.groupContracts({ name: 'shop', type: 'grpc' })) as {
      contracts: StoredContract[];
    };
    expect(byType.contracts.map((c) => c.contractId)).toEqual(['grpc::Users/GetUser']);

    const byRepo = (await svc.groupContracts({ name: 'shop', repo: 'app/frontend' })) as {
      contracts: StoredContract[];
    };
    expect(byRepo.contracts).toHaveLength(1);
    expect(byRepo.contracts[0].role).toBe('consumer');

    const unmatched = (await svc.groupContracts({ name: 'shop', unmatchedOnly: true })) as {
      contracts: StoredContract[];
    };
    expect(unmatched.contracts.map((c) => c.contractId).sort()).toEqual([
      'grpc::Users/GetUser',
      'topic::user-events',
    ]);
  });

  it('保留 missing/unreadable/suppressed 完整性三态与截断原因', async () => {
    writeGroupYaml(home, 'shop');
    mocks.readGroupAssociation.mockResolvedValue(
      makeRegistry({
        missingRepos: ['app/missing'],
        unreadableRepos: ['app/frontend'],
        suppressedMatchStages: ['wildcard'],
      }),
    );
    const incomplete = (await new GroupService(makePort()).groupContracts({ name: 'shop' })) as {
      missingRepos: string[];
      unreadableRepos?: string[];
      suppressedMatchStages?: string[];
      truncated: boolean;
      truncationReason?: string;
      riskEpistemic?: string;
    };
    expect(incomplete.missingRepos).toEqual(['app/missing']);
    expect(incomplete.unreadableRepos).toEqual(['app/frontend']);
    expect(incomplete.suppressedMatchStages).toEqual(['wildcard']);
    expect(incomplete.truncated).toBe(true);
    expect(incomplete.truncationReason).toBe('incomplete-sync');
    expect(incomplete.riskEpistemic).toBe('lower-bound');

    // 仅抑制阶段：原因应为 suppressed-stage。
    mocks.readGroupAssociation.mockResolvedValue(
      makeRegistry({ suppressedMatchStages: ['wildcard'] }),
    );
    const suppressed = (await new GroupService(makePort()).groupContracts({ name: 'shop' })) as {
      truncated: boolean;
      truncationReason?: string;
    };
    expect(suppressed.truncated).toBe(true);
    expect(suppressed.truncationReason).toBe('suppressed-stage');
  });

  it('未记录 unreadableRepos 时省略字段并报告下限，不伪造为空数组', async () => {
    writeGroupYaml(home, 'shop');
    const { unreadableRepos: _unused, ...rest } = makeRegistry();
    void _unused;
    mocks.readGroupAssociation.mockResolvedValue(rest as ContractRegistry);

    const result = (await new GroupService(makePort()).groupContracts({ name: 'shop' })) as {
      unreadableRepos?: string[];
      truncated: boolean;
      truncationReason?: string;
      riskEpistemic?: string;
    };

    expect(Object.keys(result)).not.toContain('unreadableRepos');
    expect(result.unreadableRepos).toBeUndefined();
    expect(result.truncated).toBe(true);
    expect(result.truncationReason).toBe('incomplete-sync');
    expect(result.riskEpistemic).toBe('lower-bound');
  });

  it('服务节点为空时省略 services 字段', async () => {
    writeGroupYaml(home, 'shop');
    mocks.readGroupAssociation.mockResolvedValue(makeRegistry({ services: undefined }));

    const result = (await new GroupService(makePort()).groupContracts({ name: 'shop' })) as {
      services?: unknown;
    };

    expect(result.services).toBeUndefined();
    expect(Object.keys(result)).not.toContain('services');
  });

  it('组未同步时返回含组名与 group_sync 提示的错误，不回退本地 contracts.json', async () => {
    const groupDir = writeGroupYaml(home, 'shop');
    fs.writeFileSync(
      path.join(groupDir, 'contracts.json'),
      JSON.stringify(makeRegistry()),
      'utf8',
    );
    mocks.readGroupAssociation.mockResolvedValue(null);

    const result = (await new GroupService(makePort()).groupContracts({ name: 'shop' })) as {
      error: string;
    };

    expect(result).toEqual({ error: noGroupAssociationError('shop') });
    expect(result.error).toContain('shop');
    expect(result.error).toContain('group_sync');
  });

  it('自动 global 组仍可从注册表解析并读取 Neo4j 关联', async () => {
    writeGlobalRegistry(home, ['repo-a', 'repo-b']);
    mocks.readGroupAssociation.mockResolvedValue(
      makeRegistry({
        contracts: [makeContract({ repo: 'repo-a' }), makeContract({ repo: 'repo-b' })],
        crossLinks: [],
      }),
    );

    const result = (await new GroupService(makePort()).groupContracts({ name: 'global' })) as {
      contracts: StoredContract[];
      error?: string;
    };

    expect(result.error).toBeUndefined();
    expect(result.contracts).toHaveLength(2);
    expect(mocks.readGroupAssociation).toHaveBeenCalledWith('global');
  });

  it('本地模式保持 contracts.json 读取行为且不访问 Neo4j 关联', async () => {
    mocks.isNeo4jBackendEnabled.mockReturnValue(false);
    const groupDir = writeGroupYaml(home, 'shop');
    fs.writeFileSync(
      path.join(groupDir, 'contracts.json'),
      JSON.stringify(makeRegistry()),
      'utf8',
    );

    const result = (await new GroupService(makePort()).groupContracts({ name: 'shop' })) as {
      contracts: StoredContract[];
      error?: string;
    };

    expect(result.error).toBeUndefined();
    expect(result.contracts).toHaveLength(4);
    expect(mocks.readGroupAssociation).not.toHaveBeenCalled();
    expect(mocks.openGroupAssociationSnapshot).not.toHaveBeenCalled();
  });
});

describe('GroupService.groupStatus — Neo4j 模式', () => {
  it('基于 Neo4j 快照与本地索引元数据计算仓库状态并保持输出字段', async () => {
    const groupDir = writeGroupYaml(home, 'shop', {
      'app/backend': 'backend',
      'app/frontend': 'frontend',
      'app/ghost': 'ghost-registry',
      'app/unknown': 'unknown-registry',
    });
    fs.writeFileSync(
      path.join(groupDir, 'contracts.json'),
      JSON.stringify({ ...makeRegistry(), generatedAt: 'local-stale-time' }),
      'utf8',
    );
    writeMeta(home, 'backend', {
      indexedAt: '2026-12-18T10:00:00.000Z',
      lastCommit: 'backend-sha',
    });
    writeMeta(home, 'frontend', {
      indexedAt: '2026-01-01T00:00:00.000Z',
      lastCommit: 'frontend-sha',
    });
    writeGlobalRegistry(home, ['backend', 'frontend', 'ghost-registry']);
    mocks.checkStaleness.mockImplementation((repoPath: string) =>
      repoPath.endsWith('backend')
        ? { isStale: true, commitsBehind: 3, status: 'behind' }
        : { isStale: false, commitsBehind: 0, status: 'current' },
    );
    mocks.readGroupAssociation.mockResolvedValue(
      makeRegistry({
        missingRepos: ['app/missing'],
        unreadableRepos: [],
        suppressedMatchStages: ['wildcard'],
      }),
    );
    const basePort = makePort();
    const port = makePort({
      resolveRepo: vi.fn(async (name?: string) => {
        if (name === 'ghost-registry' || name === 'unknown-registry') {
          throw new Error(`repo ${name} not found`);
        }
        return basePort.resolveRepo(name);
      }),
    });

    const result = (await new GroupService(port).groupStatus({ name: 'shop' })) as {
      group: string;
      lastSync: string | null;
      missingRepos: string[];
      unreadableRepos?: string[];
      suppressedMatchStages?: string[];
      repos: Record<string, Record<string, unknown>>;
    };

    expect(result.group).toBe('shop');
    expect(result.lastSync).toBe('2026-12-19T10:00:00.000Z');
    expect(result.lastSync).not.toBe('local-stale-time');
    expect(result.missingRepos).toEqual(['app/missing']);
    expect(result.unreadableRepos).toEqual([]);
    expect(result.suppressedMatchStages).toEqual(['wildcard']);
    expect(result.repos['app/backend']).toEqual({
      indexStale: true,
      contractsStale: false,
      missing: false,
      unresolvable: false,
      commitsBehind: 3,
      status: 'behind',
    });
    expect(result.repos['app/frontend']).toEqual({
      indexStale: false,
      contractsStale: true,
      missing: false,
      unresolvable: false,
      commitsBehind: 0,
      status: 'current',
    });
    expect(result.repos['app/ghost']).toMatchObject({
      missing: true,
      unresolvable: true,
      unresolvableReason: expect.stringContaining('ghost-registry'),
    });
    expect(result.repos['app/unknown']).toEqual({
      indexStale: false,
      contractsStale: false,
      missing: true,
      unresolvable: false,
    });
    expect(mocks.readContractRegistry).not.toHaveBeenCalled();
  });

  it('组未同步时返回明确错误而不是伪装全部陈旧，也不读取本地 contracts.json', async () => {
    const groupDir = writeGroupYaml(home, 'shop');
    fs.writeFileSync(
      path.join(groupDir, 'contracts.json'),
      JSON.stringify(makeRegistry()),
      'utf8',
    );
    mocks.readGroupAssociation.mockResolvedValue(null);

    const result = (await new GroupService(makePort()).groupStatus({ name: 'shop' })) as {
      error?: string;
      repos?: unknown;
      lastSync?: unknown;
    };

    expect(result).toEqual({ error: noGroupAssociationError('shop') });
    expect(result.repos).toBeUndefined();
    expect(mocks.readContractRegistry).not.toHaveBeenCalled();
  });

  it('Neo4j 读取失败时返回脱敏错误且不泄露凭据', async () => {
    writeGroupYaml(home, 'shop');
    vi.stubEnv('GITNEXUS_NEO4J_PASSWORD', 'p@ss-secret');
    mocks.readGroupAssociation.mockRejectedValue(
      new Error('bolt://neo4j:topsecret@host:7687 p@ss-secret query failed'),
    );

    const result = (await new GroupService(makePort()).groupStatus({ name: 'shop' })) as {
      error: string;
    };

    expect(result.error).toContain('shop');
    expect(result.error).not.toContain('topsecret');
    expect(result.error).not.toContain('p@ss-secret');
    expect(mocks.readContractRegistry).not.toHaveBeenCalled();
  });

  it('未记录 unreadableRepos/suppressedMatchStages 时保持缺省语义', async () => {
    writeGroupYaml(home, 'shop');
    const { unreadableRepos: _u, suppressedMatchStages: _s, ...rest } = makeRegistry();
    void _u;
    void _s;
    mocks.readGroupAssociation.mockResolvedValue(rest as ContractRegistry);

    const result = (await new GroupService(makePort()).groupStatus({ name: 'shop' })) as {
      unreadableRepos?: string[];
      suppressedMatchStages?: string[];
    };

    expect(result.unreadableRepos).toBeUndefined();
    expect(result.suppressedMatchStages).toBeUndefined();
  });

  it('本地模式保持 readContractRegistry 行为且不访问 Neo4j 关联', async () => {
    mocks.isNeo4jBackendEnabled.mockReturnValue(false);
    writeGroupYaml(home, 'shop');
    const localRegistry = makeRegistry({ generatedAt: 'local-time' });
    mocks.readContractRegistry.mockResolvedValue(localRegistry);

    const result = (await new GroupService(makePort()).groupStatus({ name: 'shop' })) as {
      lastSync: string | null;
      repos: Record<string, unknown>;
    };

    expect(result.lastSync).toBe('local-time');
    expect(Object.keys(result.repos).sort()).toEqual(['app/backend', 'app/frontend']);
    expect(mocks.readContractRegistry).toHaveBeenCalledTimes(1);
    expect(mocks.readGroupAssociation).not.toHaveBeenCalled();
  });
});

describe('GroupService.groupQuery/groupContext — Neo4j 模式', () => {
  it('groupQuery 在已同步组上保持成员扇出与结果结构', async () => {
    writeGroupYaml(home, 'shop');
    mocks.readGroupAssociation.mockResolvedValue(makeRegistry());
    const port = makePort();

    const result = (await new GroupService(port).groupQuery({
      name: 'shop',
      query: 'oauth',
      limit: 5,
    })) as {
      group: string;
      query: string;
      results: Array<Record<string, unknown>>;
      per_repo: Array<{ repo: string; count: number }>;
    };

    expect(mocks.readGroupAssociation).toHaveBeenCalledWith('shop');
    expect(result.group).toBe('shop');
    expect(result.query).toBe('oauth');
    expect(result.results).toHaveLength(2);
    expect(result.per_repo).toEqual([
      { repo: 'app/backend', count: 1 },
      { repo: 'app/frontend', count: 1 },
    ]);
    expect(port.query).toHaveBeenCalledTimes(2);
    expect(mocks.ensureBridgeReady).not.toHaveBeenCalled();
  });

  it('groupQuery 在组未同步时返回错误且不执行成员查询', async () => {
    writeGroupYaml(home, 'shop');
    mocks.readGroupAssociation.mockResolvedValue(null);
    const port = makePort();

    const result = await new GroupService(port).groupQuery({ name: 'shop', query: 'oauth' });

    expect(result).toEqual({ error: noGroupAssociationError('shop') });
    expect(port.query).not.toHaveBeenCalled();
    expect(port.resolveRepo).not.toHaveBeenCalled();
  });

  it('groupQuery 保留参数校验并先于 Neo4j 就绪检查', async () => {
    writeGroupYaml(home, 'shop');
    const port = makePort();

    await expect(
      new GroupService(port).groupQuery({ name: 'shop', query: 'oauth', limit: 0 }),
    ).resolves.toMatchObject({ error: expect.stringContaining('Invalid "limit"') });
    await expect(
      new GroupService(port).groupQuery({ name: 'shop', query: 'oauth', service: '  ' }),
    ).resolves.toEqual({ error: 'service must not be an empty string' });
    expect(mocks.readGroupAssociation).not.toHaveBeenCalled();
    expect(port.query).not.toHaveBeenCalled();
  });

  it('groupContext 在已同步组上保持成员扇出与结果结构', async () => {
    writeGroupYaml(home, 'shop');
    mocks.readGroupAssociation.mockResolvedValue(makeRegistry());
    const port = makePort();

    const result = await new GroupService(port).groupContext({
      name: 'shop',
      target: 'MySym',
      service: 'services/auth',
    });

    expect(mocks.readGroupAssociation).toHaveBeenCalledWith('shop');
    expect(result.group).toBe('shop');
    expect(result.target).toBe('MySym');
    expect(result.service).toBe('services/auth');
    expect(result.results).toHaveLength(2);
    expect(port.context).toHaveBeenCalledTimes(2);
    expect(mocks.ensureBridgeReady).not.toHaveBeenCalled();
  });

  it('groupContext 在组未同步时返回一致错误形状且不执行成员查询', async () => {
    writeGroupYaml(home, 'shop');
    mocks.readGroupAssociation.mockResolvedValue(null);
    const port = makePort();

    const result = await new GroupService(port).groupContext({
      name: 'shop',
      target: 'MySym',
    });

    expect(result).toMatchObject({
      group: 'shop',
      target: 'MySym',
      service: undefined,
      error: noGroupAssociationError('shop'),
      results: [],
    });
    expect(port.context).not.toHaveBeenCalled();
    expect(port.resolveRepo).not.toHaveBeenCalled();
  });

  it('Neo4j 读取异常按既有错误通道返回脱敏错误', async () => {
    writeGroupYaml(home, 'shop');
    mocks.readGroupAssociation.mockRejectedValue(new Error('bolt://u:secret@h unavailable'));
    const queryPort = makePort();
    const contextPort = makePort();

    const queryResult = (await new GroupService(queryPort).groupQuery({
      name: 'shop',
      query: 'oauth',
    })) as { error: string };
    const contextResult = await new GroupService(contextPort).groupContext({
      name: 'shop',
      target: 'MySym',
    });

    expect(queryResult.error).toContain('shop');
    expect(queryResult.error).not.toContain('secret');
    expect(contextResult.error).toContain('shop');
    expect(contextResult.error).not.toContain('secret');
    expect(contextResult.results).toEqual([]);
    expect(queryPort.query).not.toHaveBeenCalled();
    expect(contextPort.context).not.toHaveBeenCalled();
  });

  it('自动 global 组在查询入口仍可解析并校验 Neo4j 就绪', async () => {
    writeGlobalRegistry(home, ['repo-a', 'repo-b']);
    const port = makePort({
      resolveRepo: vi.fn(async (name?: string) => ({
        id: name ?? 'repo',
        name: name ?? 'repo',
        repoPath: path.join(home, 'repos', name ?? 'repo'),
        storagePath: path.join(home, 'repos', name ?? 'repo', '.gitnexus'),
      })),
    });
    mocks.readGroupAssociation.mockResolvedValue(makeRegistry());

    const result = (await new GroupService(port).groupQuery({
      name: 'global',
      query: 'auth',
    })) as { results?: unknown[]; error?: string };

    expect(result.error).toBeUndefined();
    expect(result.results).toHaveLength(2);
    expect(mocks.readGroupAssociation).toHaveBeenCalledWith('global');
    expect(port.query).toHaveBeenCalledTimes(2);
  });

  it('本地模式不新增就绪校验且不访问 Neo4j 关联', async () => {
    mocks.isNeo4jBackendEnabled.mockReturnValue(false);
    writeGroupYaml(home, 'shop');
    const port = makePort();

    const queryResult = (await new GroupService(port).groupQuery({
      name: 'shop',
      query: 'oauth',
    })) as { results?: unknown[]; error?: string };
    const contextResult = await new GroupService(port).groupContext({
      name: 'shop',
      target: 'MySym',
    });

    expect(queryResult.error).toBeUndefined();
    expect(queryResult.results).toHaveLength(2);
    expect(contextResult.results).toHaveLength(2);
    expect(mocks.readGroupAssociation).not.toHaveBeenCalled();
    expect(mocks.openGroupAssociationSnapshot).not.toHaveBeenCalled();
  });
});

describe('MCP resource 复用服务层切换', () => {
  it('group contracts/status resource 输出 Neo4j 结果与稳定未同步错误', async () => {
    writeGroupYaml(home, 'shop');
    const registry = makeRegistry();
    mocks.readGroupAssociation.mockResolvedValue(registry);
    const { LocalBackend } = await import('../../src/mcp/local/local-backend.js');
    const backend = new LocalBackend();

    const contractsBody = await backend.readGroupContractsResource('shop', { type: 'grpc' });
    const contractsPayload = JSON.parse(contractsBody) as {
      contracts: StoredContract[];
      error?: string;
    };
    expect(contractsPayload.error).toBeUndefined();
    expect(contractsPayload.contracts).toHaveLength(1);
    expect(contractsPayload.contracts[0].contractId).toBe('grpc::Users/GetUser');

    const statusBody = await backend.readGroupStatusResource('shop');
    const status = JSON.parse(statusBody) as { group: string; lastSync: string | null };
    expect(status.group).toBe('shop');
    expect(status.lastSync).toBe(registry.generatedAt);

    mocks.readGroupAssociation.mockResolvedValue(null);
    await expect(backend.readGroupContractsResource('shop', {})).resolves.toBe(
      `error: ${noGroupAssociationError('shop')}`,
    );
    await expect(backend.readGroupStatusResource('shop')).resolves.toBe(
      `error: ${noGroupAssociationError('shop')}`,
    );
  });
});
