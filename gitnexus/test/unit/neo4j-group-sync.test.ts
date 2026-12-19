import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CypherExecutor } from '../../src/core/group/contract-extractor.js';
import type { GroupConfig, ContractRegistry } from '../../src/core/group/types.js';
import type { GroupToolPort } from '../../src/core/group/service.js';
import type { RegistryEntry } from '../../src/storage/repo-manager.js';
import { INDEX_METADATA_FILE } from '../../src/storage/repo-meta.js';
import {
  CONTAINING_FILES_QUERY,
  HANDLES_ROUTE_QUERY,
  HttpRouteExtractor,
} from '../../src/core/group/extractors/http-route-extractor.js';

const mocks = vi.hoisted(() => {
  const state = { neo4jEnabled: false };
  return {
    state,
    isNeo4jBackendEnabled: vi.fn(() => state.neo4jEnabled),
    initLbug: vi.fn(async (..._args: unknown[]) => undefined),
    executeParameterized: vi.fn(
      async (..._args: unknown[]): Promise<Record<string, unknown>[]> => [],
    ),
    pinRepo: vi.fn((_poolId: string) => () => {}),
    getMaxResidentRepos: vi.fn(() => 5),
    requireRegisteredStoragePath: vi.fn(async (entry: { storagePath: string }) => entry.storagePath),
    resolveGraphPath: vi.fn((storagePath: string) => `${storagePath}/lbug`),
    readRegistry: vi.fn(async (): Promise<RegistryEntry[]> => []),
    readRegistryStrict: vi.fn(async (): Promise<RegistryEntry[]> => []),
    withGroupSyncLock: vi.fn(
      async (_groupDir: string, operation: () => Promise<unknown>) => operation(),
    ),
    writeBridgeUnlocked: vi.fn(async (..._args: unknown[]) => undefined),
    markBridgeProvenanceUnknown: vi.fn(async (..._args: unknown[]) => false),
    refreshPreservedBridgeMeta: vi.fn(async (..._args: unknown[]) => undefined),
    createNeo4jGroupExecutor: vi.fn(),
    ensureGroupAssociationSchema: vi.fn(async () => undefined),
    replaceGroupAssociation: vi.fn(async (..._args: unknown[]) => undefined),
    groupAssociationMeta: vi.fn(async (..._args: unknown[]) => null),
    readGroupAssociation: vi.fn(async (..._args: unknown[]) => null),
  };
});

vi.mock('../../src/core/neo4j/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/neo4j/config.js')>();
  return { ...actual, isNeo4jBackendEnabled: mocks.isNeo4jBackendEnabled };
});

vi.mock('../../src/core/lbug/pool-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/lbug/pool-adapter.js')>();
  return {
    ...actual,
    initLbug: mocks.initLbug,
    executeParameterized: mocks.executeParameterized,
    pinRepo: mocks.pinRepo,
    getMaxResidentRepos: mocks.getMaxResidentRepos,
  };
});

vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/repo-manager.js')>();
  return {
    ...actual,
    readRegistry: mocks.readRegistry,
    readRegistryStrict: mocks.readRegistryStrict,
  };
});

vi.mock('../../src/storage/storage-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/storage-resolver.js')>();
  return {
    ...actual,
    requireRegisteredStoragePath: mocks.requireRegisteredStoragePath,
  };
});

vi.mock('../../src/storage/shared-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/shared-store.js')>();
  return { ...actual, resolveGraphPath: mocks.resolveGraphPath };
});

vi.mock('../../src/core/group/bridge-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/group/bridge-db.js')>();
  return {
    ...actual,
    writeBridgeUnlocked: mocks.writeBridgeUnlocked,
    markBridgeProvenanceUnknown: mocks.markBridgeProvenanceUnknown,
    refreshPreservedBridgeMeta: mocks.refreshPreservedBridgeMeta,
  };
});

vi.mock('../../src/core/group/group-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/group/group-lock.js')>();
  return { ...actual, withGroupSyncLock: mocks.withGroupSyncLock };
});

vi.mock('../../src/core/group/neo4j-graph-executor.js', () => ({
  createNeo4jGroupExecutor: mocks.createNeo4jGroupExecutor,
}));

vi.mock('../../src/core/neo4j/group-association-store.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/core/neo4j/group-association-store.js')>();
  return {
    ...actual,
    ensureGroupAssociationSchema: mocks.ensureGroupAssociationSchema,
    replaceGroupAssociation: mocks.replaceGroupAssociation,
    groupAssociationMeta: mocks.groupAssociationMeta,
    readGroupAssociation: mocks.readGroupAssociation,
  };
});

const { syncGroup } = await import('../../src/core/group/sync.js');
const { GroupService } = await import('../../src/core/group/service.js');
const cliGroup = (await import('../../src/cli/group.js')) as Record<string, unknown>;

type ExecutorCall = { query: string; params?: Record<string, unknown> };
type ExecutorRecorder = { repoId: string; executor: CypherExecutor; calls: ExecutorCall[] };

let tmpRoot = '';
let executorRecorders: ExecutorRecorder[] = [];

const installNeo4jExecutors = (
  respond?: (
    repoId: string,
    query: string,
    params?: Record<string, unknown>,
  ) => Record<string, unknown>[] | undefined,
): ExecutorRecorder[] => {
  executorRecorders = [];
  mocks.createNeo4jGroupExecutor.mockImplementation((repoId: string) => {
    const calls: ExecutorCall[] = [];
    const executor: CypherExecutor = async (query, params) => {
      calls.push({ query, params });
      return respond?.(repoId, query, params) ?? [];
    };
    const recorder: ExecutorRecorder = { repoId, executor, calls };
    executorRecorders.push(recorder);
    return executor;
  });
  return executorRecorders;
};

const makeConfig = (
  repos: Record<string, string>,
  overrides: Partial<GroupConfig> = {},
): GroupConfig => ({
  version: 1,
  name: 'demo',
  description: '',
  repos,
  links: [],
  packages: {},
  detect: {
    http: false,
    graphql: false,
    grpc: false,
    thrift: false,
    topics: false,
    includes: false,
    workspace_deps: false,
  },
  matching: {},
  ...overrides,
});

interface RepoFixture {
  name: string;
  groupPath: string;
  repoPath: string;
  storagePath: string;
  entry: RegistryEntry;
}

const createRepoFixture = (
  name: string,
  groupPath: string,
  options: {
    meta?: { indexedAt: string; lastCommit: string } | null;
    sourceFiles?: Record<string, string>;
    skipDir?: boolean;
  } = {},
): RepoFixture => {
  const dirName = groupPath.replace(/[\\/]/g, '-');
  const repoPath = path.join(tmpRoot, 'repos', dirName);
  const storagePath = path.join(repoPath, '.gitnexus');
  if (!options.skipDir) {
    fs.mkdirSync(storagePath, { recursive: true });
    if (options.meta) {
      fs.writeFileSync(
        path.join(storagePath, INDEX_METADATA_FILE),
        JSON.stringify(options.meta),
        'utf8',
      );
    }
    for (const [rel, content] of Object.entries(options.sourceFiles ?? {})) {
      const abs = path.join(repoPath, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    }
  }
  const entry: RegistryEntry = {
    name,
    path: repoPath,
    storagePath,
    indexedAt: options.meta?.indexedAt ?? '2026-01-01T00:00:00.000Z',
    lastCommit: options.meta?.lastCommit ?? 'registry-commit',
  };
  return { name, groupPath, repoPath, storagePath, entry };
};

const registerRepos = (...fixtures: RepoFixture[]): RegistryEntry[] => {
  const entries = fixtures.map((fixture) => fixture.entry);
  mocks.readRegistryStrict.mockResolvedValue(entries);
  mocks.readRegistry.mockResolvedValue(entries);
  return entries;
};

const EXPRESS_ROUTES = `import { Router } from 'express';
const router = Router();
export function listUsers(req, res) { res.json([]); }
router.get('/api/users', listUsers);
export default router;
`;

beforeEach(() => {
  vi.clearAllMocks();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-neo4j-group-sync-'));
  executorRecorders = [];
  mocks.state.neo4jEnabled = false;
  mocks.readRegistry.mockResolvedValue([]);
  mocks.readRegistryStrict.mockResolvedValue([]);
  mocks.initLbug.mockResolvedValue(undefined);
  mocks.executeParameterized.mockResolvedValue([]);
  mocks.pinRepo.mockImplementation((_poolId: string) => () => {});
  mocks.requireRegisteredStoragePath.mockImplementation(
    async (entry: { storagePath: string }) => entry.storagePath,
  );
  mocks.resolveGraphPath.mockImplementation((storagePath: string) => `${storagePath}/lbug`);
  mocks.withGroupSyncLock.mockImplementation(
    async (_groupDir: string, operation: () => Promise<unknown>) => operation(),
  );
  mocks.writeBridgeUnlocked.mockResolvedValue(undefined);
  mocks.markBridgeProvenanceUnknown.mockResolvedValue(false);
  mocks.refreshPreservedBridgeMeta.mockResolvedValue(undefined);
  mocks.ensureGroupAssociationSchema.mockResolvedValue(undefined);
  mocks.replaceGroupAssociation.mockResolvedValue(undefined);
  mocks.groupAssociationMeta.mockResolvedValue(null);
  mocks.readGroupAssociation.mockResolvedValue(null);
  installNeo4jExecutors();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (tmpRoot) await cleanupTempDir(tmpRoot);
});

const cleanupTempDir = async (dir: string): Promise<void> => {
  const { cleanupTempDir: cleanup } = await import('../helpers/test-db.js');
  await cleanup(dir);
};

describe('Neo4j 模式组同步', () => {
  beforeEach(() => {
    mocks.state.neo4jEnabled = true;
  });

  it('不初始化本地图、不写本地组目录/文件，按注册表名创建 Neo4j 执行器并写入组关联', async () => {
    const backend = createRepoFixture('Backend-Repo', 'app/backend', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'backend-sha' },
    });
    const web = createRepoFixture('Web-Repo', 'app/web', {
      meta: { indexedAt: '2026-02-02T00:00:00.000Z', lastCommit: 'web-sha' },
    });
    registerRepos(backend, web);
    const groupDir = path.join(tmpRoot, 'groups', 'demo');

    const result = await syncGroup(
      makeConfig({ 'app/backend': 'Backend-Repo', 'app/web': 'Web-Repo' }),
      { groupDir },
    );

    expect(result.storageBackend).toBe('neo4j');
    expect(result.registryOutcome).toBe('written');
    expect(result.repoSnapshots).toEqual({
      'app/backend': { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'backend-sha' },
      'app/web': { indexedAt: '2026-02-02T00:00:00.000Z', lastCommit: 'web-sha' },
    });

    expect(mocks.initLbug).not.toHaveBeenCalled();
    expect(mocks.pinRepo).not.toHaveBeenCalled();
    expect(mocks.executeParameterized).not.toHaveBeenCalled();
    expect(mocks.resolveGraphPath).not.toHaveBeenCalled();
    expect(mocks.requireRegisteredStoragePath).not.toHaveBeenCalled();
    expect(mocks.withGroupSyncLock).not.toHaveBeenCalled();
    expect(mocks.writeBridgeUnlocked).not.toHaveBeenCalled();
    expect(mocks.markBridgeProvenanceUnknown).not.toHaveBeenCalled();
    expect(mocks.refreshPreservedBridgeMeta).not.toHaveBeenCalled();

    expect(fs.existsSync(groupDir)).toBe(false);
    expect(fs.existsSync(path.join(groupDir, 'contracts.json'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, 'bridge.lbug'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, 'meta.json'))).toBe(false);

    expect(mocks.createNeo4jGroupExecutor.mock.calls.map((call) => call[0])).toEqual([
      'Backend-Repo',
      'Web-Repo',
    ]);
    expect(mocks.ensureGroupAssociationSchema).toHaveBeenCalledTimes(1);
    expect(mocks.replaceGroupAssociation).toHaveBeenCalledTimes(1);
    const [groupName, registry] = mocks.replaceGroupAssociation.mock.calls[0] as unknown as [
      string,
      ContractRegistry,
    ];
    expect(groupName).toBe('demo');
    expect(registry.repoSnapshots).toEqual(result.repoSnapshots);
    expect(registry.missingRepos).toEqual([]);
    expect(registry.unreadableRepos).toEqual([]);
    expect(registry.contracts).toEqual([]);
  });

  it('Neo4j 执行器没有图结果时仍保留源码扫描提取契约', async () => {
    const backend = createRepoFixture('Backend-Repo', 'app/backend', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'backend-sha' },
      sourceFiles: { 'src/routes.ts': EXPRESS_ROUTES },
    });
    registerRepos(backend);

    const result = await syncGroup(
      makeConfig(
        { 'app/backend': 'Backend-Repo' },
        {
          detect: {
            http: true,
            graphql: false,
            grpc: false,
            thrift: false,
            topics: false,
            includes: false,
            workspace_deps: false,
          },
        },
      ),
      { skipWrite: true },
    );

    expect(result.storageBackend).toBe('neo4j');
    expect(
      result.contracts.some(
        (c) => c.role === 'provider' && c.contractId === 'http::GET::/api/users',
      ),
    ).toBe(true);
    expect(mocks.createNeo4jGroupExecutor).toHaveBeenCalledWith('Backend-Repo');
    const calls = executorRecorders[0].calls;
    expect(calls).toHaveLength(3);
    expect(calls[0].query).toBe(HANDLES_ROUTE_QUERY);
    expect(calls[1].query).toBe(CONTAINING_FILES_QUERY);
    expect(calls[1].params).toEqual({ filePaths: ['src/routes.ts'] });
    expect(calls[2].query).toContain("CodeRelation {type: 'FETCHES'}");
    expect(calls[2].query).toContain('RETURN callerFile.id AS fileId');
    expect(calls[2].params).toBeUndefined();
  });

  it('manifest 窗口解析为窗口内仓库创建 Neo4j 执行器且不调用本地初始化/固定', async () => {
    const backend = createRepoFixture('Backend-Repo', 'app/backend', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'backend-sha' },
    });
    const web = createRepoFixture('Web-Repo', 'app/web', {
      meta: { indexedAt: '2026-02-02T00:00:00.000Z', lastCommit: 'web-sha' },
    });
    registerRepos(backend, web);
    installNeo4jExecutors((repoId, query) => {
      if (query.includes('HANDLES_ROUTE') && query.includes('$normalized')) {
        return [{ uid: `neo-uid-${repoId}`, name: 'handler', filePath: 'src/handler.ts' }];
      }
      return [];
    });

    const result = await syncGroup(
      makeConfig(
        { 'app/web': 'Web-Repo', 'app/backend': 'Backend-Repo' },
        {
          links: [
            {
              from: 'app/web',
              to: 'app/backend',
              type: 'http',
              contract: 'GET::/api/orders',
              role: 'consumer',
            },
          ],
        },
      ),
      { skipWrite: true },
    );

    expect(result.storageBackend).toBe('neo4j');
    const manifest = result.crossLinks.find((link) => link.matchType === 'manifest');
    expect(manifest).toBeDefined();
    expect(manifest?.from.symbolUid).toBe('neo-uid-Web-Repo');
    expect(manifest?.to.symbolUid).toBe('neo-uid-Backend-Repo');

    expect(mocks.initLbug).not.toHaveBeenCalled();
    expect(mocks.pinRepo).not.toHaveBeenCalled();
    expect(mocks.executeParameterized).not.toHaveBeenCalled();

    const manifestRecorders = executorRecorders.filter((recorder) =>
      recorder.calls.some(
        (call) => call.query.includes('HANDLES_ROUTE') && call.query.includes('$normalized'),
      ),
    );
    expect(manifestRecorders.map((recorder) => recorder.repoId).sort()).toEqual([
      'Backend-Repo',
      'Web-Repo',
    ]);
    expect(
      manifestRecorders.every((recorder) =>
        recorder.calls.some((call) => call.params?.normalized === '/api/orders'),
      ),
    ).toBe(true);
  });

  it('部分仓库缺失或源码不可读时仍写入可用结果与异常清单', async () => {
    const good = createRepoFixture('Good-Repo', 'app/good', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'good-sha' },
      sourceFiles: { 'src/routes.ts': EXPRESS_ROUTES },
    });
    const bad = createRepoFixture('Bad-Repo', 'app/bad', { skipDir: true });
    registerRepos(good, bad);
    const groupDir = path.join(tmpRoot, 'groups', 'demo');

    const result = await syncGroup(
      makeConfig(
        { 'app/good': 'Good-Repo', 'app/bad': 'Bad-Repo', 'app/ghost': 'Ghost-Repo' },
        {
          detect: {
            http: true,
            graphql: false,
            grpc: false,
            thrift: false,
            topics: false,
            includes: false,
            workspace_deps: false,
          },
        },
      ),
      { groupDir },
    );

    expect(result.storageBackend).toBe('neo4j');
    expect(result.missingRepos).toEqual(['app/ghost']);
    expect(result.unreadableRepos).toEqual(['app/bad']);
    expect(result.failedRepos).toHaveLength(1);
    expect(result.failedRepos[0].repo).toBe('app/bad');
    expect(result.failedRepos[0].reason).toMatch(/ENOENT|no such file/i);
    expect(result.registryOutcome).toBe('written');
    expect(fs.existsSync(groupDir)).toBe(false);

    expect(mocks.replaceGroupAssociation).toHaveBeenCalledTimes(1);
    const [groupName, registry] = mocks.replaceGroupAssociation.mock.calls[0] as unknown as [
      string,
      ContractRegistry,
    ];
    expect(groupName).toBe('demo');
    expect(registry.missingRepos).toEqual(['app/ghost']);
    expect(registry.unreadableRepos).toEqual(['app/bad']);
    expect(Object.keys(registry.repoSnapshots)).toEqual(['app/good']);
    expect(
      registry.contracts.some(
        (c) => c.repo === 'app/good' && c.contractId === 'http::GET::/api/users',
      ),
    ).toBe(true);
    expect(registry.contracts.some((c) => c.repo === 'app/bad')).toBe(false);
  });

  it('提取器抛错时记入不可读与失败清单并继续同步其他仓库', async () => {
    const good = createRepoFixture('Good-Repo', 'app/good', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'good-sha' },
    });
    const bad = createRepoFixture('Bad-Repo', 'app/bad', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'bad-sha' },
    });
    registerRepos(good, bad);
    const spy = vi
      .spyOn(HttpRouteExtractor.prototype, 'extract')
      .mockImplementation(async (_executor, repoPath) => {
        if (repoPath === bad.repoPath) throw new Error('extract boom');
        return [];
      });
    try {
      const result = await syncGroup(
        makeConfig(
          { 'app/good': 'Good-Repo', 'app/bad': 'Bad-Repo' },
          {
            detect: {
              http: true,
              graphql: false,
              grpc: false,
              thrift: false,
              topics: false,
              includes: false,
              workspace_deps: false,
            },
          },
        ),
        { skipWrite: true },
      );

      expect(result.unreadableRepos).toEqual(['app/bad']);
      expect(result.failedRepos).toEqual([{ repo: 'app/bad', reason: 'extract boom' }]);
      expect(result.missingRepos).toEqual([]);
      expect(result.storageBackend).toBe('neo4j');
    } finally {
      spy.mockRestore();
    }
  });

  it('全部仓库不可读且已有旧组关联时保留旧关联并返回告警且不写入', async () => {
    const bad = createRepoFixture('Bad-Repo', 'app/backend', { skipDir: true });
    registerRepos(bad);
    mocks.groupAssociationMeta.mockResolvedValue({
      version: 2,
      generatedAt: '2026-02-01T00:00:00.000Z',
      missingRepos: [],
      pairedWithDatabase: true,
      repoListsUnreadable: false,
    });
    const groupDir = path.join(tmpRoot, 'groups', 'demo');

    const result = await syncGroup(makeConfig({ 'app/backend': 'Bad-Repo' }), { groupDir });

    expect(result.storageBackend).toBe('neo4j');
    expect(result.registryOutcome).toBe('preserved');
    expect(result.unreadableRepos).toEqual(['app/backend']);
    expect(result.failedRepos).toHaveLength(1);
    expect(result.warnings).toEqual([expect.stringContaining('previous Neo4j group association')]);
    expect(mocks.groupAssociationMeta).toHaveBeenCalledWith('demo');
    expect(mocks.ensureGroupAssociationSchema).not.toHaveBeenCalled();
    expect(mocks.replaceGroupAssociation).not.toHaveBeenCalled();
    expect(fs.existsSync(groupDir)).toBe(false);
  });

  it('首次全部仓库不可读且无旧组关联时不写入并返回告警', async () => {
    const bad = createRepoFixture('Bad-Repo', 'app/bad', { skipDir: true });
    registerRepos(bad);
    mocks.groupAssociationMeta.mockResolvedValue(null);
    const groupDir = path.join(tmpRoot, 'groups', 'demo');

    const result = await syncGroup(
      makeConfig({ 'app/bad': 'Bad-Repo', 'app/ghost': 'Ghost-Repo' }),
      { groupDir },
    );

    expect(result.missingRepos).toEqual(['app/ghost']);
    expect(result.unreadableRepos).toEqual(['app/bad']);
    expect(result.registryOutcome).toBe('no-prior-registry');
    expect(result.warnings).toEqual([expect.stringContaining('nothing was written to Neo4j')]);
    expect(mocks.groupAssociationMeta).toHaveBeenCalledWith('demo');
    expect(mocks.ensureGroupAssociationSchema).not.toHaveBeenCalled();
    expect(mocks.replaceGroupAssociation).not.toHaveBeenCalled();
    expect(fs.existsSync(groupDir)).toBe(false);
  });

  it('Neo4j 写入失败时向上抛出明确错误且不写本地产物', async () => {
    const good = createRepoFixture('Good-Repo', 'app/backend', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'good-sha' },
    });
    registerRepos(good);
    mocks.replaceGroupAssociation.mockRejectedValue(
      new Error('Failed to write Neo4j group association for group "demo": simulated failure'),
    );
    const groupDir = path.join(tmpRoot, 'groups', 'demo');

    await expect(
      syncGroup(makeConfig({ 'app/backend': 'Good-Repo' }), { groupDir }),
    ).rejects.toThrow(
      'Failed to write Neo4j group association for group "demo": simulated failure',
    );

    expect(mocks.ensureGroupAssociationSchema).toHaveBeenCalledTimes(1);
    expect(mocks.replaceGroupAssociation).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(groupDir)).toBe(false);
    expect(mocks.writeBridgeUnlocked).not.toHaveBeenCalled();
  });

  it('skipWrite 或缺少 groupDir 时报告 not-attempted 且不写 Neo4j', async () => {
    const good = createRepoFixture('Good-Repo', 'app/backend', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'good-sha' },
    });
    registerRepos(good);
    const groupDir = path.join(tmpRoot, 'groups', 'demo');

    const skipped = await syncGroup(makeConfig({ 'app/backend': 'Good-Repo' }), {
      groupDir,
      skipWrite: true,
    });
    expect(skipped.storageBackend).toBe('neo4j');
    expect(skipped.registryOutcome).toBe('not-attempted');
    expect(skipped.warnings).toEqual([]);
    expect(mocks.ensureGroupAssociationSchema).not.toHaveBeenCalled();
    expect(mocks.replaceGroupAssociation).not.toHaveBeenCalled();
    expect(mocks.groupAssociationMeta).not.toHaveBeenCalled();
    expect(fs.existsSync(groupDir)).toBe(false);

    const noGroupDir = await syncGroup(makeConfig({ 'app/backend': 'Good-Repo' }));
    expect(noGroupDir.storageBackend).toBe('neo4j');
    expect(noGroupDir.registryOutcome).toBe('not-attempted');
    expect(mocks.ensureGroupAssociationSchema).not.toHaveBeenCalled();
    expect(mocks.replaceGroupAssociation).not.toHaveBeenCalled();
    expect(mocks.groupAssociationMeta).not.toHaveBeenCalled();
  });

  it('本地 meta 缺失时仓库快照回退到注册表元数据', async () => {
    const noMeta = createRepoFixture('Backend-Repo', 'app/backend', { meta: null });
    const withMeta = createRepoFixture('Web-Repo', 'app/web', {
      meta: { indexedAt: 'meta-time', lastCommit: 'meta-sha' },
    });
    registerRepos(noMeta, withMeta);

    const result = await syncGroup(
      makeConfig({ 'app/backend': 'Backend-Repo', 'app/web': 'Web-Repo' }),
      { skipWrite: true },
    );

    expect(result.repoSnapshots).toEqual({
      'app/backend': {
        indexedAt: noMeta.entry.indexedAt,
        lastCommit: noMeta.entry.lastCommit,
      },
      'app/web': { indexedAt: 'meta-time', lastCommit: 'meta-sha' },
    });
  });
});

describe('本地模式回归（未启用 Neo4j）', () => {
  it('本地模式 skipWrite 保持本地图初始化与 storageBackend=local', async () => {
    const backend = createRepoFixture('Backend-Repo', 'app/backend', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'backend-sha' },
    });
    registerRepos(backend);

    const result = await syncGroup(makeConfig({ 'app/backend': 'Backend-Repo' }), {
      skipWrite: true,
    });

    expect(result.storageBackend).toBe('local');
    expect(result.registryOutcome).toBe('not-attempted');
    expect(mocks.requireRegisteredStoragePath).toHaveBeenCalledTimes(1);
    expect(mocks.resolveGraphPath).toHaveBeenCalledWith(backend.storagePath);
    expect(mocks.initLbug).toHaveBeenCalledWith('backend-repo', `${backend.storagePath}/lbug`);
    expect(mocks.pinRepo).toHaveBeenCalledWith('backend-repo');
    expect(mocks.createNeo4jGroupExecutor).not.toHaveBeenCalled();
    expect(mocks.ensureGroupAssociationSchema).not.toHaveBeenCalled();
    expect(mocks.replaceGroupAssociation).not.toHaveBeenCalled();
    expect(mocks.groupAssociationMeta).not.toHaveBeenCalled();
  });

  it('本地模式 groupDir 持久化仍写 contracts.json 并返回 local', async () => {
    const backend = createRepoFixture('Backend-Repo', 'app/backend', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'backend-sha' },
    });
    registerRepos(backend);
    const groupDir = path.join(tmpRoot, 'groups', 'demo');

    const result = await syncGroup(makeConfig({ 'app/backend': 'Backend-Repo' }), { groupDir });

    expect(result.storageBackend).toBe('local');
    expect(result.registryOutcome).toBe('written');
    expect(mocks.withGroupSyncLock).toHaveBeenCalledTimes(1);
    expect(mocks.initLbug).toHaveBeenCalledTimes(1);
    expect(mocks.writeBridgeUnlocked).toHaveBeenCalledTimes(1);
    expect(mocks.createNeo4jGroupExecutor).not.toHaveBeenCalled();
    expect(mocks.replaceGroupAssociation).not.toHaveBeenCalled();

    const contractsPath = path.join(groupDir, 'contracts.json');
    expect(fs.existsSync(contractsPath)).toBe(true);
    const onDisk = JSON.parse(fs.readFileSync(contractsPath, 'utf8')) as Record<string, unknown>;
    expect(onDisk.version).toBe(1);
    expect(onDisk.contracts).toEqual([]);
  });
});

describe('GroupService/MCP 透传与 CLI 文案', () => {
  beforeEach(() => {
    mocks.state.neo4jEnabled = true;
  });

  const writeGroupYaml = (home: string, name: string, repos: Record<string, string>): string => {
    const groupDir = path.join(home, 'groups', name);
    fs.mkdirSync(groupDir, { recursive: true });
    const repoLines = Object.entries(repos)
      .map(([groupPath, registryName]) => `  ${groupPath}: ${registryName}`)
      .join('\n');
    fs.writeFileSync(
      path.join(groupDir, 'group.yaml'),
      `version: 1
name: ${name}
description: ""
repos:
${repoLines}
links: []
packages: {}
detect:
  http: false
  grpc: false
  thrift: false
  topics: false
  includes: false
  workspace_deps: false
matching: {}
`,
      'utf8',
    );
    return groupDir;
  };

  it('GroupService.groupSync 返回 storageBackend=neo4j 且不在组目录写本地产物', async () => {
    const backend = createRepoFixture('Backend-Repo', 'app/backend', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'backend-sha' },
    });
    registerRepos(backend);
    const home = path.join(tmpRoot, 'home');
    const groupDir = writeGroupYaml(home, 'demo', { 'app/backend': 'Backend-Repo' });
    vi.stubEnv('GITNEXUS_HOME', home);

    const payload = (await new GroupService({} as GroupToolPort).groupSync({
      name: 'demo',
    })) as Record<string, unknown>;

    expect(payload.storageBackend).toBe('neo4j');
    expect(payload.registryOutcome).toBe('written');
    expect(payload.contracts).toBe(0);
    expect(payload.crossLinks).toBe(0);
    expect(mocks.replaceGroupAssociation).toHaveBeenCalledWith(
      'demo',
      expect.objectContaining({ missingRepos: [], unreadableRepos: [] }),
    );
    expect(fs.readdirSync(groupDir).sort()).toEqual(['group.yaml']);
  });

  it('自动 global 组在 Neo4j 模式下也可同步且不创建本地组目录', async () => {
    const backend = createRepoFixture('Backend-Repo', 'app/backend', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'backend-sha' },
    });
    registerRepos(backend);
    const home = path.join(tmpRoot, 'home');
    vi.stubEnv('GITNEXUS_HOME', home);

    const payload = (await new GroupService({} as GroupToolPort).groupSync({
      name: 'global',
    })) as Record<string, unknown>;

    expect(payload.storageBackend).toBe('neo4j');
    expect(payload.registryOutcome).toBe('written');
    expect(mocks.replaceGroupAssociation).toHaveBeenCalledWith(
      'global',
      expect.objectContaining({}),
    );
    expect(fs.existsSync(path.join(home, 'groups', 'global'))).toBe(false);
  });

  it('MCP LocalBackend 的 group_sync 透传 storageBackend 且不写本地文件', async () => {
    const backend = createRepoFixture('Backend-Repo', 'app/backend', {
      meta: { indexedAt: '2026-02-01T00:00:00.000Z', lastCommit: 'backend-sha' },
    });
    registerRepos(backend);
    const home = path.join(tmpRoot, 'home');
    const groupDir = writeGroupYaml(home, 'demo', { 'app/backend': 'Backend-Repo' });
    vi.stubEnv('GITNEXUS_HOME', home);
    const { LocalBackend } = await import('../../src/mcp/local/local-backend.js');

    const payload = (await new LocalBackend().callTool('group_sync', {
      name: 'demo',
    })) as Record<string, unknown>;

    expect(payload.storageBackend).toBe('neo4j');
    expect(payload.registryOutcome).toBe('written');
    expect(payload.contracts).toBe(0);
    expect(mocks.replaceGroupAssociation).toHaveBeenCalledWith(
      'demo',
      expect.objectContaining({}),
    );
    expect(fs.readdirSync(groupDir).sort()).toEqual(['group.yaml']);
  });

  it('CLI 人类文案在本地模式保持等价', () => {
    const formatter = cliGroup.formatGroupSyncOutcomeLine as
      | ((
          outcome: 'written' | 'preserved' | 'superseded' | 'no-prior-registry' | 'not-attempted',
          backend: 'local' | 'neo4j',
          counts: { contracts: number; crossLinks: number },
        ) => string | null)
      | undefined;
    expect(typeof formatter).toBe('function');
    const format = formatter!;
    const counts = { contracts: 2, crossLinks: 1 };

    expect(format('written', 'local', counts)).toBe(
      '\nWrote contracts.json (2 contracts, 1 cross-links)',
    );
    expect(format('preserved', 'local', counts)).toContain('Kept the previous contracts.json');
    expect(format('superseded', 'local', counts)).toContain('Did NOT touch contracts.json');
    expect(format('no-prior-registry', 'local', counts)).toContain(
      'Did NOT write contracts.json',
    );
    expect(format('not-attempted', 'local', counts)).toBeNull();
  });

  it('CLI 人类文案在 Neo4j 模式描述 Neo4j 产物且不声称写入本地文件', () => {
    const formatter = cliGroup.formatGroupSyncOutcomeLine as
      | ((
          outcome: 'written' | 'preserved' | 'superseded' | 'no-prior-registry' | 'not-attempted',
          backend: 'local' | 'neo4j',
          counts: { contracts: number; crossLinks: number },
        ) => string | null)
      | undefined;
    expect(typeof formatter).toBe('function');
    const format = formatter!;
    const counts = { contracts: 2, crossLinks: 1 };

    expect(format('written', 'neo4j', counts)).toContain(
      'Wrote Neo4j group association (2 contracts, 1 cross-links)',
    );
    for (const outcome of ['written', 'preserved', 'no-prior-registry'] as const) {
      const line = format(outcome, 'neo4j', counts);
      expect(typeof line).toBe('string');
      expect(line).toContain('Neo4j');
      expect(line).not.toContain('contracts.json');
      expect(line).not.toContain('bridge.lbug');
    }
    expect(format('not-attempted', 'neo4j', counts)).toBeNull();
  });
});
