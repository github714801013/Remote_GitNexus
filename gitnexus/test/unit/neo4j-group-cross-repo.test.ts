/**
 * 工单 05：Neo4j 模式跨仓 trace/impact 单测。
 * 全部 Neo4j 关联读取与本地 bridge 均以 mock 隔离，不连接真实 Neo4j/不打开 lbug。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BridgeHandle, BridgeMeta } from '../../src/core/group/types.js';
import type { GroupSymbolResolution, GroupToolPort } from '../../src/core/group/service.js';
import { BRIDGE_SCHEMA_VERSION } from '../../src/core/group/bridge-schema.js';
import { makeGroupToolPort } from './group/fixtures.js';

const bridgeHandle = {
  _db: {},
  _conn: {},
  groupDir: '',
  _readOnly: true,
} as BridgeHandle;

const mocks = vi.hoisted(() => ({
  isNeo4jBackendEnabled: vi.fn(() => true),
  openGroupAssociationSnapshot: vi.fn(),
  closeSnapshot: vi.fn(),
  queryAssociationNeighborRows: vi.fn(),
  queryAssociationCrossingsFrom: vi.fn(),
  readBridgeMeta: vi.fn(),
  bridgeMetaMatchesFile: vi.fn(),
  getCachedBridgeReadOnly: vi.fn(),
  queryBridge: vi.fn(),
  closeBridgeDb: vi.fn(),
}));

vi.mock('../../src/core/neo4j/config.js', () => ({
  isNeo4jBackendEnabled: mocks.isNeo4jBackendEnabled,
}));

vi.mock('../../src/core/neo4j/group-association-store.js', () => ({
  NO_GROUP_ASSOCIATION_ERROR: (groupName: string) =>
    `No Neo4j group association for group "${groupName}". Run group_sync first.`,
  openGroupAssociationSnapshot: mocks.openGroupAssociationSnapshot,
  queryAssociationNeighborRows: mocks.queryAssociationNeighborRows,
  queryAssociationCrossingsFrom: mocks.queryAssociationCrossingsFrom,
}));

vi.mock('../../src/core/group/bridge-db.js', () => ({
  readBridgeMeta: mocks.readBridgeMeta,
  bridgeMetaMatchesFile: mocks.bridgeMetaMatchesFile,
  getCachedBridgeReadOnly: mocks.getCachedBridgeReadOnly,
  queryBridge: mocks.queryBridge,
  closeBridgeDb: mocks.closeBridgeDb,
}));

const { runGroupImpact, MAX_NEIGHBOR_FANOUT } = await import(
  '../../src/core/group/cross-impact.js'
);
const { runGroupTrace } = await import('../../src/core/group/cross-trace.js');

const GROUP = 'shop';
const FROM_REPO = 'app/frontend';
const TO_REPO = 'app/backend';
const FROM_UID = 'fe::callUsers';
const TO_UID = 'be::getUsers';

const DEFAULT_REPOS: Record<string, string> = {
  'app/backend': 'backend-registry',
  'app/frontend': 'frontend-registry',
  'svc/orders': 'orders-registry',
  'svc/billing': 'billing-registry',
  'svc/unreadable': 'unreadable-registry',
  'svc/missing': 'missing-registry',
};

const writeGroupYaml = (groupDir: string, repos: Record<string, string>): void => {
  fs.mkdirSync(groupDir, { recursive: true });
  const lines = Object.entries(repos)
    .map(([repoPath, registryName]) => `  ${repoPath}: ${registryName}`)
    .join('\n');
  fs.writeFileSync(
    path.join(groupDir, 'group.yaml'),
    `version: 1\nname: ${GROUP}\nrepos:\n${lines}\n`,
    'utf8',
  );
};

const makeMeta = (overrides: Partial<BridgeMeta> = {}): BridgeMeta => ({
  version: BRIDGE_SCHEMA_VERSION,
  generatedAt: '2026-12-19T10:00:00.000Z',
  missingRepos: [],
  pairedWithDatabase: true,
  repoListsUnreadable: false,
  ...overrides,
});

const noGroupAssociationError = (groupName: string): string =>
  `No Neo4j group association for group "${groupName}". Run group_sync first.`;

const makeSnapshot = (meta: BridgeMeta, groupName: string) => ({
  meta,
  queryNeighbors: (params: unknown) =>
    mocks.queryAssociationNeighborRows(groupName, params),
  queryCrossings: (fromRepo: string, limit: number) =>
    mocks.queryAssociationCrossingsFrom(groupName, fromRepo, limit),
  close: mocks.closeSnapshot,
});

const mockAssociationSnapshot = (meta: BridgeMeta | null): void => {
  if (meta === null) {
    mocks.openGroupAssociationSnapshot.mockResolvedValue(null);
    return;
  }
  mocks.openGroupAssociationSnapshot.mockImplementation(async (groupName: string) =>
    makeSnapshot(meta, groupName),
  );
};

const poisonLocalArtifacts = (groupDir: string): void => {
  fs.writeFileSync(path.join(groupDir, 'bridge.lbug'), 'not-a-real-bridge', 'utf8');
  fs.writeFileSync(path.join(groupDir, 'meta.json'), '{broken meta', 'utf8');
  fs.writeFileSync(path.join(groupDir, 'contracts.json'), '{broken contracts', 'utf8');
};

let home: string;
let groupDir: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-neo4j-cross-repo-'));
  groupDir = path.join(home, 'groups', GROUP);
  writeGroupYaml(groupDir, DEFAULT_REPOS);
  poisonLocalArtifacts(groupDir);

  mocks.isNeo4jBackendEnabled.mockReset().mockReturnValue(true);
  mocks.openGroupAssociationSnapshot.mockReset();
  mocks.closeSnapshot.mockReset().mockResolvedValue(undefined);
  mockAssociationSnapshot(makeMeta());
  mocks.queryAssociationNeighborRows.mockReset().mockResolvedValue([]);
  mocks.queryAssociationCrossingsFrom.mockReset().mockResolvedValue([]);
  mocks.readBridgeMeta.mockReset().mockResolvedValue(makeMeta());
  mocks.bridgeMetaMatchesFile.mockReset().mockResolvedValue(true);
  mocks.getCachedBridgeReadOnly.mockReset().mockResolvedValue(bridgeHandle);
  mocks.queryBridge.mockReset().mockResolvedValue([]);
  mocks.closeBridgeDb.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const makePort = (overrides: Partial<GroupToolPort> = {}): GroupToolPort =>
  makeGroupToolPort(home, overrides);

const runImpact = (port: GroupToolPort, extraParams: Record<string, unknown> = {}) =>
  runGroupImpact(
    { port, gitnexusDir: home },
    {
      name: GROUP,
      repo: 'app/backend',
      target: 'publish',
      direction: 'upstream',
      ...extraParams,
    },
  );

const okSym = (id: string, name: string, filePath: string): GroupSymbolResolution => ({
  kind: 'ok',
  symbol: { id, name, type: 'Function', filePath, startLine: 10, endLine: 14 },
});

const okTrace = (name: string, filePath: string): unknown => ({
  status: 'ok',
  from: { name, filePath, startLine: 10 },
  to: { name, filePath, startLine: 10 },
  hopCount: 1,
  hops: [{ name, filePath, startLine: 10 }],
  edges: [{ relType: 'CALLS', confidence: 1 }],
});

const makeTracePort = (
  traceImpl: GroupToolPort['trace'],
  symbolTable: Record<string, GroupSymbolResolution> = {
    [`frontend-registry:callUsers`]: okSym(FROM_UID, 'callUsers', 'src/api.ts'),
    [`backend-registry:getUsers`]: okSym(TO_UID, 'getUsers', 'src/routes.ts'),
  },
): GroupToolPort =>
  makePort({
    resolveSymbol: vi.fn(
      async (repo, q) =>
        symbolTable[`${repo.name}:${q.name ?? q.uid ?? ''}`] ?? { kind: 'not_found' },
    ) as GroupToolPort['resolveSymbol'],
    trace: traceImpl,
  });

const crossingRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  consumerUid: 'consumer-uid',
  providerUid: 'provider-uid',
  consumerFile: 'src/api.ts',
  providerFile: 'src/routes.ts',
  providerRepo: TO_REPO,
  providerName: 'getUsers',
  matchType: 'exact',
  confidence: 0.9,
  contractId: 'http::GET::/api/users',
  contractType: 'http',
  ...overrides,
});

describe('Neo4j 模式跨仓 impact', () => {
  it('按方向查询邻居行并规范化跨仓结果（含服务名与排序）', async () => {
    const rows = [
      {
        neighborRepo: 'app/frontend',
        neighborUid: 'fn:frontend:call',
        neighborFilePath: 'src/api.ts',
        matchType: 'exact',
        confidence: 0.9,
        contractId: 'http::GET::/api/users',
        contractType: 'http',
        serviceName: 'users-api',
      },
      {
        neighborRepo: 'svc/orders',
        neighborUid: 'fn:orders:call',
        neighborFilePath: 'services/orders/caller.ts',
        matchType: 'manifest',
        confidence: 0.7,
        contractId: 'custom::c2',
        contractType: 'custom',
      },
    ];
    mocks.queryAssociationNeighborRows.mockResolvedValue(rows);

    const result = await runImpact(makePort());

    expect(mocks.queryAssociationNeighborRows).toHaveBeenCalledWith(GROUP, {
      localRepo: 'app/backend',
      uids: ['Function:src/api.ts:publish'],
      direction: 'upstream',
    });
    const cross = (result as unknown as { cross: Array<Record<string, unknown>> }).cross;
    expect(cross).toHaveLength(2);
    expect(cross[0]).toMatchObject({
      repo: 'frontend-registry',
      repo_path: 'app/frontend',
      contract: {
        id: 'http::GET::/api/users',
        type: 'http',
        match_type: 'exact',
        confidence: 0.9,
        serviceName: 'users-api',
      },
      boundaryDepth: 1,
    });
    expect(cross[1]).toMatchObject({
      repo: 'orders-registry',
      repo_path: 'svc/orders',
      contract: {
        id: 'custom::c2',
        type: 'custom',
        match_type: 'manifest',
        confidence: 0.7,
      },
      boundaryDepth: 1,
    });
    expect(cross[1]!.contract).not.toHaveProperty('serviceName');
    expect(result).toMatchObject({
      summary: { cross_repo_hits: 2 },
      risk: 'HIGH',
    });

    mocks.queryAssociationNeighborRows.mockClear();
    await runImpact(makePort(), { direction: 'downstream' });

    expect(mocks.queryAssociationNeighborRows).toHaveBeenCalledWith(GROUP, {
      localRepo: 'app/backend',
      uids: ['Function:src/api.ts:publish'],
      direction: 'downstream',
    });
  });

  it('邻居文件路径参与 service 前缀过滤', async () => {
    mocks.queryAssociationNeighborRows.mockResolvedValue([
      {
        neighborRepo: 'svc/orders',
        neighborUid: 'fn:orders:call',
        neighborFilePath: 'services/orders/caller.ts',
        matchType: 'exact',
        confidence: 0.9,
        contractId: 'custom::match',
        contractType: 'custom',
      },
      {
        neighborRepo: 'app/frontend',
        neighborUid: 'fn:frontend:call',
        neighborFilePath: 'src/other.ts',
        matchType: 'exact',
        confidence: 0.9,
        contractId: 'custom::skip',
        contractType: 'custom',
      },
    ]);
    const port = makePort({
      impact: vi.fn(async () => ({
        target: { id: 'Function:services/orders/api.ts:publish', filePath: 'services/orders/api.ts' },
        byDepth: {},
        summary: { direct: 1, processes_affected: 0, modules_affected: 0 },
        risk: 'LOW',
      })) as GroupToolPort['impact'],
    });

    const result = (await runImpact(port, { service: 'services/orders' })) as {
      cross: Array<{ contract: { id: string } }>;
    };

    expect(result.cross.map((entry) => entry.contract.id)).toEqual(['custom::match']);
    expect(vi.mocked(port.impactByUid)).toHaveBeenCalledTimes(1);
  });

  it('扇出上限与本地基线一致，只遍历前 MAX_NEIGHBOR_FANOUT 条并标记截断', async () => {
    const repoKey = (i: number) => `svc${String(i).padStart(3, '0')}`;
    const repoCount = MAX_NEIGHBOR_FANOUT + 2;
    writeGroupYaml(groupDir, {
      'app/backend': 'backend-registry',
      ...Object.fromEntries(Array.from({ length: repoCount }, (_, i) => [repoKey(i), `${repoKey(i)}-registry`])),
    });
    mocks.queryAssociationNeighborRows.mockResolvedValue(
      Array.from({ length: repoCount }, (_, i) => ({
        neighborRepo: repoKey(i),
        neighborUid: `Function:src/handler.ts:handle${String(i).padStart(3, '0')}`,
        neighborFilePath: 'src/handler.ts',
        matchType: 'exact',
        confidence: 1,
        contractId: `custom::c${String(i).padStart(3, '0')}`,
        contractType: 'custom',
      })),
    );
    const port = makePort();

    const result = (await runImpact(port)) as {
      truncated: boolean;
      truncationReason?: string;
      riskEpistemic?: string;
      truncatedRepos: string[];
      summary: Record<string, number>;
      risk: string;
    };

    expect(vi.mocked(port.impactByUid).mock.calls).toHaveLength(MAX_NEIGHBOR_FANOUT);
    expect(result).toMatchObject({
      truncated: true,
      truncationReason: 'partial',
      riskEpistemic: 'lower-bound',
      truncatedRepos: [repoKey(MAX_NEIGHBOR_FANOUT), repoKey(MAX_NEIGHBOR_FANOUT + 1)],
      summary: { cross_repo_hits: MAX_NEIGHBOR_FANOUT },
      risk: 'CRITICAL',
    });
  });

  it('多跳分层并按完整链路身份对邻居去重，环路终止', async () => {
    const publishUid = 'Function:src/api.ts:publish';
    const ordersRow = {
      neighborRepo: 'svc/orders',
      neighborUid: 'orders-fn',
      neighborFilePath: 'src/orders.ts',
      matchType: 'exact',
      confidence: 0.7,
      contractId: 'custom::c1',
      contractType: 'custom',
    };
    const loopRow = {
      neighborRepo: 'app/backend',
      neighborUid: 'Function:src/backend.ts:handle',
      neighborFilePath: 'src/backend.ts',
      matchType: 'exact',
      confidence: 0.6,
      contractId: 'custom::loop',
      contractType: 'custom',
    };
    mocks.queryAssociationNeighborRows.mockImplementation(async (_group: string, params: {
      localRepo: string;
      uids: string[];
    }) => {
      if (params.localRepo === 'app/backend' && params.uids.includes(publishUid)) {
        return [ordersRow, ordersRow];
      }
      if (params.localRepo === 'svc/orders') return [loopRow];
      if (params.localRepo === 'app/backend' && params.uids.includes('backend-next')) {
        return [ordersRow];
      }
      return [];
    });
    const port = makePort({
      impactByUid: vi.fn(async (_repoId: string, uid: string) => {
        if (uid === 'orders-fn') {
          return { byDepth: { 1: [{ id: 'orders-next', filePath: 'src/orders.ts' }] } };
        }
        if (uid === 'Function:src/backend.ts:handle') {
          return { byDepth: { 1: [{ id: 'backend-next', filePath: 'src/api.ts' }] } };
        }
        return { byDepth: {} };
      }) as GroupToolPort['impactByUid'],
    });

    const result = (await runImpact(port, { crossDepth: 3 })) as {
      cross: Array<{ repo_path: string; contract: { id: string }; boundaryDepth?: number }>;
      truncated: boolean;
    };

    expect(vi.mocked(port.impactByUid).mock.calls.map((call) => call[1])).toEqual([
      'orders-fn',
      'Function:src/backend.ts:handle',
    ]);
    expect(mocks.queryAssociationNeighborRows.mock.calls.map((call) => call[1])).toEqual([
      { localRepo: 'app/backend', uids: [publishUid], direction: 'upstream' },
      { localRepo: 'svc/orders', uids: ['orders-next'], direction: 'upstream' },
      { localRepo: 'app/backend', uids: ['backend-next'], direction: 'upstream' },
    ]);
    expect(result.cross.map((entry) => ({
      repo_path: entry.repo_path,
      contractId: entry.contract.id,
      boundaryDepth: entry.boundaryDepth,
    }))).toEqual([
      { repo_path: 'svc/orders', contractId: 'custom::c1', boundaryDepth: 1 },
      { repo_path: 'app/backend', contractId: 'custom::loop', boundaryDepth: 2 },
    ]);
    expect(result.truncated).toBe(false);
  });

  it('完整性元数据按三态折叠为截断原因', async () => {
    mockAssociationSnapshot(
      makeMeta({
        missingRepos: ['svc/missing'],
        unreadableRepos: ['svc/unreadable'],
        suppressedMatchStages: ['wildcard'],
      }),
    );
    const structural = (await runImpact(makePort())) as {
      truncated: boolean;
      truncationReason?: string;
      truncatedRepos: string[];
    };
    expect(structural).toMatchObject({
      truncated: true,
      truncationReason: 'incomplete-sync',
      riskEpistemic: 'lower-bound',
    });
    expect([...structural.truncatedRepos].sort()).toEqual(['svc/missing', 'svc/unreadable']);

    mockAssociationSnapshot(
      makeMeta({ suppressedMatchStages: ['wildcard'] }),
    );
    const suppressed = (await runImpact(makePort())) as {
      truncated: boolean;
      truncationReason?: string;
      truncatedRepos: string[];
    };
    expect(suppressed).toMatchObject({
      truncated: true,
      truncationReason: 'suppressed-stage',
      riskEpistemic: 'lower-bound',
      truncatedRepos: [],
    });

    mockAssociationSnapshot(makeMeta());
    const clean = (await runImpact(makePort())) as Record<string, unknown>;
    expect(clean).toMatchObject({ truncated: false, truncatedRepos: [] });
    expect(clean).not.toHaveProperty('truncationReason');
    expect(clean).not.toHaveProperty('riskEpistemic');
  });

  it('未同步返回稳定错误且不读取本地桥接或查询邻居', async () => {
    mockAssociationSnapshot(null);

    const result = (await runImpact(makePort())) as { error?: string; cross?: unknown };

    expect(result).toEqual({ error: noGroupAssociationError(GROUP) });
    expect(result.cross).toBeUndefined();
    expect(mocks.queryAssociationNeighborRows).not.toHaveBeenCalled();
    expect(mocks.readBridgeMeta).not.toHaveBeenCalled();
    expect(mocks.getCachedBridgeReadOnly).not.toHaveBeenCalled();
    expect(mocks.queryBridge).not.toHaveBeenCalled();
    expect(mocks.closeBridgeDb).not.toHaveBeenCalled();
  });

  it('Neo4j 元数据异常包装为含组名的脱敏错误', async () => {
    vi.stubEnv('GITNEXUS_NEO4J_PASSWORD', 'p@ss-secret');
    mocks.openGroupAssociationSnapshot.mockRejectedValue(
      new Error(
        'connect bolt://neo4j:uri-cred-9f2c@db.local:7687 failed p@ss-secret Authorization: Basic auth-header-9c2d',
      ),
    );

    const result = (await runImpact(makePort())) as { error: string };

    expect(result.error).toContain(GROUP);
    expect(result.error).toContain('Failed to read Neo4j group association');
    expect(result.error).not.toContain('uri-cred-9f2c');
    expect(result.error).not.toContain('p@ss-secret');
    expect(result.error).not.toContain('auth-header-9c2d');
    expect(mocks.readBridgeMeta).not.toHaveBeenCalled();
    expect(mocks.queryBridge).not.toHaveBeenCalled();
  });

  it('Neo4j 邻居查询异常返回脱敏错误而不是空成功', async () => {
    vi.stubEnv('GITNEXUS_NEO4J_PASSWORD', 'p@ss-secret');
    mocks.queryAssociationNeighborRows.mockRejectedValue(
      new Error('query failed bolt://neo4j:uri-cred-9f2c@db:7687 token=abc-secret p@ss-secret'),
    );

    const result = (await runImpact(makePort())) as {
      error?: string;
      cross?: unknown;
      summary?: unknown;
    };

    expect(result.error).toContain(GROUP);
    expect(result.error).toContain('Failed to query Neo4j group association');
    expect(result.error).not.toContain('uri-cred-9f2c');
    expect(result.error).not.toContain('p@ss-secret');
    expect(result.error).not.toContain('abc-secret');
    expect(result.cross).toBeUndefined();
    expect(result.summary).toBeUndefined();
    expect(mocks.closeBridgeDb).not.toHaveBeenCalled();
    expect(mocks.closeSnapshot).toHaveBeenCalledTimes(1);
  });

  it('Neo4j 模式不打开本地 bridge/meta/contracts 产物', async () => {
    mocks.queryAssociationNeighborRows.mockResolvedValue([
      {
        neighborRepo: 'app/frontend',
        neighborUid: 'fn:frontend:call',
        neighborFilePath: 'src/api.ts',
        matchType: 'exact',
        confidence: 0.9,
        contractId: 'http::GET::/api/users',
        contractType: 'http',
      },
    ]);

    const result = (await runImpact(makePort())) as { error?: string; cross?: unknown[] };

    expect(result.error).toBeUndefined();
    expect(result.cross).toHaveLength(1);
    expect(mocks.readBridgeMeta).not.toHaveBeenCalled();
    expect(mocks.bridgeMetaMatchesFile).not.toHaveBeenCalled();
    expect(mocks.getCachedBridgeReadOnly).not.toHaveBeenCalled();
    expect(mocks.queryBridge).not.toHaveBeenCalled();
    expect(mocks.closeBridgeDb).not.toHaveBeenCalled();
    expect(mocks.openGroupAssociationSnapshot).toHaveBeenCalledWith(GROUP);
    expect(mocks.closeSnapshot).toHaveBeenCalledTimes(1);
    // 本地损坏文件未被读取，否则会按本地 schema 错误提前失败。
    expect(fs.readFileSync(path.join(groupDir, 'meta.json'), 'utf8')).toBe('{broken meta');
  });
});

describe('Neo4j 模式跨仓 trace', () => {
  it('起点跨仓链接调用 Neo4j 查询、多取一条并截断到 50 条', async () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({
      consumerUid: `consumer-${String(i).padStart(2, '0')}`,
      providerUid: `provider-${String(i).padStart(2, '0')}`,
      consumerFile: 'src/api.ts',
      providerFile: 'src/routes.ts',
      providerRepo: 'ghost/repo',
      providerName: 'ghost',
      matchType: 'exact',
      confidence: i === 0 ? 0.1 : 0.5 + i / 100,
      contractId: `http::GET::/api/${i}`,
      contractType: 'http',
      serviceName: 'api',
    }));
    mocks.queryAssociationCrossingsFrom.mockResolvedValue(rows);
    const port = makeTracePort(
      vi.fn(async () => okTrace('callUsers', 'src/api.ts')) as GroupToolPort['trace'],
    );

    const result = (await runGroupTrace(
      { port, gitnexusDir: home },
      { name: GROUP, from: 'callUsers', to: 'getUsers' },
    )) as {
      status: string;
      truncated: boolean;
      truncationReason?: string;
      riskEpistemic?: string;
      notes: string[];
      suggestion?: string;
    };

    expect(mocks.queryAssociationCrossingsFrom).toHaveBeenCalledWith(GROUP, FROM_REPO, 51);
    const attempted = vi
      .mocked(port.trace!)
      .mock.calls.map((call) => call[1].to_uid)
      .filter((uid): uid is string => Boolean(uid && uid.startsWith('consumer-')));
    expect(attempted).toHaveLength(50);
    expect(attempted[0]).toBe('consumer-50');
    expect(attempted[49]).toBe('consumer-01');
    expect(attempted).not.toContain('consumer-00');
    expect(result).toMatchObject({
      status: 'not_found',
      truncated: true,
      truncationReason: 'partial',
      riskEpistemic: 'lower-bound',
    });
    expect(result.notes.some((note) => note.includes('More than 50 ContractLinks'))).toBe(true);
    expect(result.suggestion).toContain('50 highest-confidence');
    expect(mocks.readBridgeMeta).not.toHaveBeenCalled();
    expect(mocks.getCachedBridgeReadOnly).not.toHaveBeenCalled();
    expect(mocks.queryBridge).not.toHaveBeenCalled();
    expect(mocks.closeBridgeDb).not.toHaveBeenCalled();
    expect(mocks.closeSnapshot).toHaveBeenCalledTimes(1);
  });

  it('不超过 50 条时不标记截断', async () => {
    mocks.queryAssociationCrossingsFrom.mockResolvedValue([
      crossingRow({ providerRepo: 'ghost/repo', consumerUid: 'consumer-1' }),
    ]);
    const port = makeTracePort(
      vi.fn(async () => okTrace('callUsers', 'src/api.ts')) as GroupToolPort['trace'],
    );

    const result = (await runGroupTrace(
      { port, gitnexusDir: home },
      { name: GROUP, from: 'callUsers', to: 'getUsers' },
    )) as { status: string; truncated?: boolean; notes: string[] };

    expect(result.status).toBe('not_found');
    expect(result.truncated).toBeUndefined();
    expect(result.notes.some((note) => note.includes('More than 50 ContractLinks'))).toBe(false);
  });

  it('按置信度、契约 ID、消费方/提供方 UID 排序跨仓起点行', async () => {
    mocks.queryAssociationCrossingsFrom.mockResolvedValue([
      crossingRow({
        consumerUid: 'consumer-b',
        providerUid: 'p-b',
        providerRepo: 'ghost/repo',
        contractId: 'http::b',
        confidence: 0.9,
      }),
      crossingRow({
        consumerUid: 'consumer-a',
        providerUid: 'p-a',
        providerRepo: 'ghost/repo',
        contractId: 'http::a',
        confidence: 0.9,
      }),
      crossingRow({
        consumerUid: 'consumer-c',
        providerUid: 'p-c',
        providerRepo: 'ghost/repo',
        contractId: 'http::a',
        confidence: 0.9,
      }),
    ]);
    const port = makeTracePort(
      vi.fn(async () => okTrace('callUsers', 'src/api.ts')) as GroupToolPort['trace'],
    );

    await runGroupTrace(
      { port, gitnexusDir: home },
      { name: GROUP, from: 'callUsers', to: 'getUsers' },
    );

    expect(vi.mocked(port.trace!).mock.calls.map((call) => call[1].to_uid)).toEqual([
      'consumer-a',
      'consumer-c',
      'consumer-b',
    ]);

    // 相同契约与消费方时，提供方 UID 决定进入目标仓的尝试顺序。
    const backendRows = [
      crossingRow({
        consumerUid: 'consumer-same',
        providerUid: 'provider-b',
        providerRepo: TO_REPO,
        contractId: 'http::same',
        confidence: 0.9,
      }),
      crossingRow({
        consumerUid: 'consumer-same',
        providerUid: 'provider-a',
        providerRepo: TO_REPO,
        contractId: 'http::same',
        confidence: 0.9,
      }),
    ];
    mocks.queryAssociationCrossingsFrom.mockImplementation(
      async (_group: string, fromRepo: string) =>
        fromRepo === FROM_REPO ? backendRows : [],
    );
    const traces: Array<{ repo: string; from: string; to: string }> = [];
    const port2 = makeTracePort(
      vi.fn(async (repo, params) => {
        traces.push({
          repo: repo.name,
          from: String(params.from_uid),
          to: String(params.to_uid),
        });
        if (repo.name === 'frontend-registry' && params.from_uid === FROM_UID) {
          return okTrace('callUsers', 'src/api.ts');
        }
        return { status: 'no_path' };
      }) as GroupToolPort['trace'],
    );

    await runGroupTrace(
      { port: port2, gitnexusDir: home },
      { name: GROUP, from: 'callUsers', to: 'getUsers' },
    );

    expect(
      traces
        .filter((call) => call.repo === 'backend-registry')
        .map((call) => call.from),
    ).toEqual(['provider-a', 'provider-b']);
  });

  it('完整性元数据折叠到 trace not_found 结果', async () => {
    mockAssociationSnapshot(
      makeMeta({
        missingRepos: ['svc/missing'],
        unreadableRepos: [TO_REPO],
      }),
    );
    const port = makeTracePort(vi.fn(async () => ({ status: 'no_path' })) as GroupToolPort['trace']);

    const result = (await runGroupTrace(
      { port, gitnexusDir: home },
      { name: GROUP, from: 'callUsers', to: 'getUsers' },
    )) as {
      status: string;
      truncated?: boolean;
      truncationReason?: string;
      riskEpistemic?: string;
      truncatedRepos?: string[];
    };

    expect(result).toMatchObject({
      status: 'not_found',
      truncated: true,
      truncationReason: 'incomplete-sync',
      riskEpistemic: 'lower-bound',
    });
    expect([...(result.truncatedRepos ?? [])].sort()).toEqual(['app/backend', 'svc/missing']);
  });

  it('未同步时符号追踪与目标追踪都返回 status error 且不读取本地桥', async () => {
    mockAssociationSnapshot(null);
    const port = makeTracePort(vi.fn(async () => ({ status: 'no_path' })) as GroupToolPort['trace']);

    const symbolResult = (await runGroupTrace(
      { port, gitnexusDir: home },
      { name: GROUP, from: 'callUsers', to: 'getUsers' },
    )) as { status: string; group: string; error?: string; notes: string[] };
    expect(symbolResult).toMatchObject({
      status: 'error',
      group: GROUP,
      error: noGroupAssociationError(GROUP),
    });

    const destinationResult = (await runGroupTrace(
      { port, gitnexusDir: home },
      { name: GROUP, from: 'callUsers' },
    )) as { status: string; group: string; error?: string; notes: string[] };
    expect(destinationResult).toMatchObject({
      status: 'error',
      group: GROUP,
      error: noGroupAssociationError(GROUP),
    });

    expect(mocks.queryAssociationCrossingsFrom).not.toHaveBeenCalled();
    expect(mocks.readBridgeMeta).not.toHaveBeenCalled();
    expect(mocks.getCachedBridgeReadOnly).not.toHaveBeenCalled();
    expect(mocks.queryBridge).not.toHaveBeenCalled();
    expect(mocks.closeBridgeDb).not.toHaveBeenCalled();
  });

  it('Neo4j 起点跨仓查询异常返回脱敏错误而不是空成功', async () => {
    vi.stubEnv('GITNEXUS_NEO4J_PASSWORD', 'p@ss-secret');
    mocks.queryAssociationCrossingsFrom.mockRejectedValue(
      new Error(
        'Failed to query Neo4j group association for group "shop": bolt://neo4j:uri-cred-9f2c@db:7687 p@ss-secret Authorization: Bearer auth-header-9c2d',
      ),
    );
    const port = makeTracePort(vi.fn(async () => okTrace('callUsers', 'src/api.ts')) as GroupToolPort['trace']);

    const result = (await runGroupTrace(
      { port, gitnexusDir: home },
      { name: GROUP, from: 'callUsers', to: 'getUsers' },
    )) as { status: string; error?: string; notes: string[] };

    expect(result.status).toBe('error');
    expect(result.error).toContain(GROUP);
    expect(result.error).toContain('Failed to query Neo4j group association');
    expect(result.error).not.toContain('uri-cred-9f2c');
    expect(result.error).not.toContain('p@ss-secret');
    expect(result.error).not.toContain('auth-header-9c2d');
    expect(result.error).not.toContain('Failed to query Neo4j group association for group "shop": Failed to query');
    expect(mocks.readBridgeMeta).not.toHaveBeenCalled();
    expect(mocks.queryBridge).not.toHaveBeenCalled();
    expect(mocks.closeBridgeDb).not.toHaveBeenCalled();
    expect(mocks.closeSnapshot).toHaveBeenCalledTimes(1);
  });
});

describe('后端切换与本地行为保持', () => {
  it('本地模式仍经 ensureBridgeReady/queryBridge，切换 Neo4j 后输出一致且不触碰本地桥', async () => {
    const rows = [
      {
        neighborRepo: 'app/frontend',
        neighborUid: 'fn:frontend:call',
        neighborFilePath: 'src/api.ts',
        matchType: 'exact',
        confidence: 0.9,
        contractId: 'http::GET::/api/users',
        contractType: 'http',
        serviceName: 'users-api',
      },
    ];
    mocks.isNeo4jBackendEnabled.mockReturnValue(false);
    mocks.readBridgeMeta.mockImplementation(async () => makeMeta());
    mocks.queryBridge.mockResolvedValue(rows);

    const localResult = await runImpact(makePort());

    expect(mocks.openGroupAssociationSnapshot).not.toHaveBeenCalled();
    expect(mocks.queryAssociationNeighborRows).not.toHaveBeenCalled();
    expect(mocks.readBridgeMeta).toHaveBeenCalledWith(groupDir);
    expect(mocks.queryBridge).toHaveBeenCalledTimes(1);
    const [, cypher, params] = mocks.queryBridge.mock.calls[0]!;
    expect(String(cypher)).toContain('MATCH (consumer:Contract)-[l:ContractLink]->(provider:Contract)');
    expect(params).toMatchObject({
      localRepo: 'app/backend',
      uids: ['Function:src/api.ts:publish'],
    });
    expect(mocks.closeBridgeDb).toHaveBeenCalledWith(bridgeHandle);

    mocks.readBridgeMeta.mockClear();
    mocks.queryBridge.mockClear();
    mocks.closeBridgeDb.mockClear();
    mocks.isNeo4jBackendEnabled.mockReturnValue(true);
    mockAssociationSnapshot(makeMeta());
    mocks.queryAssociationNeighborRows.mockResolvedValue(rows);

    const neo4jResult = await runImpact(makePort());

    expect(neo4jResult).toEqual(localResult);
    expect(mocks.openGroupAssociationSnapshot).toHaveBeenCalledWith(GROUP);
    expect(mocks.queryAssociationNeighborRows).toHaveBeenCalledWith(GROUP, {
      localRepo: 'app/backend',
      uids: ['Function:src/api.ts:publish'],
      direction: 'upstream',
    });
    expect(mocks.readBridgeMeta).not.toHaveBeenCalled();
    expect(mocks.queryBridge).not.toHaveBeenCalled();
    expect(mocks.closeBridgeDb).not.toHaveBeenCalled();
  });

  it('本地与 Neo4j 模式的跨仓 trace 输出一致', async () => {
    const rows = [crossingRow()];
    const segments: Record<string, unknown> = {
      [`frontend-registry:${FROM_UID}->consumer-uid`]: okTrace('callUsers', 'src/api.ts'),
      [`backend-registry:provider-uid->${TO_UID}`]: okTrace('getUsers', 'src/routes.ts'),
    };
    const traceImpl = vi.fn(
      async (repo, params) => segments[`${repo.name}:${params.from_uid}->${params.to_uid}`] ?? { status: 'no_path' },
    ) as GroupToolPort['trace'];

    mocks.isNeo4jBackendEnabled.mockReturnValue(false);
    mocks.readBridgeMeta.mockImplementation(async () => makeMeta());
    mocks.queryBridge.mockResolvedValue(rows);

    const localResult = await runGroupTrace(
      { port: makeTracePort(traceImpl), gitnexusDir: home },
      { name: GROUP, from: 'callUsers', to: 'getUsers' },
    );

    expect(mocks.openGroupAssociationSnapshot).not.toHaveBeenCalled();
    expect(mocks.queryAssociationCrossingsFrom).not.toHaveBeenCalled();
    expect(mocks.queryBridge).toHaveBeenCalledTimes(1);
    expect(String(mocks.queryBridge.mock.calls[0]![1])).toContain('LIMIT 51');
    expect(mocks.closeBridgeDb).toHaveBeenCalledWith(bridgeHandle);
    expect(localResult).toMatchObject({ status: 'ok' });

    mocks.readBridgeMeta.mockClear();
    mocks.getCachedBridgeReadOnly.mockClear();
    mocks.queryBridge.mockClear();
    mocks.closeBridgeDb.mockClear();
    mocks.isNeo4jBackendEnabled.mockReturnValue(true);
    mockAssociationSnapshot(makeMeta());
    mocks.queryAssociationCrossingsFrom.mockResolvedValue(rows);

    const neo4jResult = await runGroupTrace(
      { port: makeTracePort(traceImpl), gitnexusDir: home },
      { name: GROUP, from: 'callUsers', to: 'getUsers' },
    );

    expect(neo4jResult).toEqual(localResult);
    expect(mocks.queryAssociationCrossingsFrom).toHaveBeenCalledWith(GROUP, FROM_REPO, 51);
    expect(mocks.readBridgeMeta).not.toHaveBeenCalled();
    expect(mocks.getCachedBridgeReadOnly).not.toHaveBeenCalled();
    expect(mocks.queryBridge).not.toHaveBeenCalled();
    expect(mocks.closeBridgeDb).not.toHaveBeenCalled();
  });
});
