import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractRegistry, StoredContract } from '../../../src/core/group/types.js';
import type { GroupConfig } from '../../../src/core/group/types.js';

const mocks = vi.hoisted(() => ({
  txRun: vi.fn(),
  executeWrite: vi.fn(),
  withNeo4jSession: vi.fn(),
  executeReadCypher: vi.fn(),
  readRegistryStrict: vi.fn(async () => []),
  readRegistry: vi.fn(async () => []),
}));

vi.mock('../../../src/core/neo4j/driver.js', () => ({
  withNeo4jSession: mocks.withNeo4jSession,
  getNeo4jDriver: vi.fn(),
  closeNeo4j: vi.fn(),
}));

vi.mock('../../../src/core/neo4j/read-adapter.js', () => ({
  executeReadCypher: mocks.executeReadCypher,
}));

vi.mock('../../../src/storage/repo-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/storage/repo-manager.js')>();
  return {
    ...actual,
    readRegistry: mocks.readRegistry,
    readRegistryStrict: mocks.readRegistryStrict,
  };
});

import {
  groupAssociationMeta,
  openGroupAssociationSnapshot,
  queryAssociationCrossingsFrom,
  queryAssociationNeighborRows,
  readGroupAssociation,
  replaceGroupAssociation,
} from '../../../src/core/neo4j/group-association-store.js';
import { createNeo4jGroupExecutor } from '../../../src/core/group/neo4j-graph-executor.js';
import {
  HttpRouteExtractor,
  RESOLVE_BY_NAME_QUERY,
} from '../../../src/core/group/extractors/http-route-extractor.js';
import {
  closeGroupAssociation,
  queryAssociationCrossingsFrom as querySourceCrossings,
  queryAssociationNeighbors,
} from '../../../src/core/group/association-source.js';
import { syncGroup } from '../../../src/core/group/sync.js';
import { _captureLogger } from '../../../src/core/logger.js';

const SECRET_PASSWORD = 'fake-neo4j-pass-06';
const SECRET_BEARER = 'fake-bearer-token-06';
const SECRET_BASIC = 'fake-basic-token-06';
const SECRET_TOKEN = 'fake-password-token-06';
const SECRET_VALUE = 'fake-token-value-06';

const sensitiveFailure = (): Error =>
  new Error(
    `auth failed for bolt://neo4j:${SECRET_PASSWORD}@db.local:7687 ` +
      `Authorization: Bearer ${SECRET_BEARER} ` +
      `Basic ${SECRET_BASIC} ` +
      `password=${SECRET_TOKEN} token=${SECRET_VALUE}`,
  );

const errorSurface = (value: unknown): string => {
  const parts: string[] = [];
  const visit = (item: unknown, depth: number): void => {
    if (depth > 6 || item === null || item === undefined) return;
    if (item instanceof Error) {
      parts.push(item.message, item.stack ?? '');
      visit((item as Error & { cause?: unknown }).cause, depth + 1);
      return;
    }
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      parts.push(String(item));
      return;
    }
    try {
      parts.push(JSON.stringify(item));
    } catch {
      parts.push(String(item));
    }
  };
  visit(value, 0);
  return parts.join('\n');
};

const rawStringValues = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(rawStringValues).join('\n');
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).map(rawStringValues).join('\n');
  }
  return String(value ?? '');
};

const assertNoCredentialLeak = (surface: string): void => {
  expect(surface).not.toContain(SECRET_PASSWORD);
  expect(surface).not.toContain(SECRET_BEARER);
  expect(surface).not.toContain(SECRET_BASIC);
  expect(surface).not.toContain(SECRET_TOKEN);
  expect(surface).not.toContain(SECRET_VALUE);
  expect(surface).not.toMatch(/Authorization:\s*Bearer\s+(?!\[redacted\])/i);
  expect(surface).not.toMatch(/Authorization:\s*Basic\s+(?!\[redacted\])/i);
};

const installDefaultMocks = (): void => {
  mocks.txRun.mockReset();
  mocks.txRun.mockImplementation(async () => ({ records: [] }));
  mocks.executeWrite.mockReset();
  mocks.executeWrite.mockImplementation(async (work: any) => work({ run: mocks.txRun }));
  mocks.withNeo4jSession.mockReset();
  mocks.withNeo4jSession.mockImplementation(async (work: any) =>
    work({ executeWrite: mocks.executeWrite }),
  );
  mocks.executeReadCypher.mockReset();
  mocks.executeReadCypher.mockImplementation(async () => []);
  mocks.readRegistryStrict.mockReset();
  mocks.readRegistryStrict.mockImplementation(async () => []);
  mocks.readRegistry.mockReset();
  mocks.readRegistry.mockImplementation(async () => []);
};

beforeEach(() => {
  installDefaultMocks();
  vi.stubEnv('GITNEXUS_NEO4J_PASSWORD', SECRET_PASSWORD);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const hostileGroup = 'grp"}) MATCH (n) DETACH DELETE n // HOSTILE_MARK';
const hostileRepo = "app/web' OR 1=1 // HOSTILE_MARK";
const hostileService = 'svc})-[r:EVIL]->(x) // HOSTILE_MARK';
const hostileContractId = 'http::GET::/x"}) MERGE (z:Evil) // HOSTILE_MARK';
const hostileUid = 'Method:handler"}) RETURN 1 // HOSTILE_MARK';
const hostileFile = 'src/a"; DROP CONSTRAINT c // HOSTILE_MARK.ts';

const makeHostileRegistry = (): ContractRegistry => {
  const provider: StoredContract = {
    contractId: hostileContractId,
    type: 'http',
    role: 'provider',
    repo: hostileRepo,
    service: hostileService,
    symbolUid: `${hostileUid}:provider`,
    symbolRef: { filePath: hostileFile, name: `provider${hostileUid}` },
    symbolName: `provider${hostileUid}`,
    confidence: 0.9,
    meta: { marker: `META_${hostileGroup}` },
  };
  const consumer: StoredContract = {
    contractId: hostileContractId,
    type: 'http',
    role: 'consumer',
    repo: `${hostileRepo}:consumer`,
    service: `${hostileService}:consumer`,
    symbolUid: `${hostileUid}:consumer`,
    symbolRef: { filePath: `${hostileFile}:consumer`, name: `consumer${hostileUid}` },
    symbolName: `consumer${hostileUid}`,
    confidence: 0.8,
    meta: { marker: `CONSUMER_${hostileGroup}` },
  };
  return {
    version: 1,
    generatedAt: hostileGroup,
    repoSnapshots: {
      [hostileRepo]: { indexedAt: hostileGroup, lastCommit: hostileUid },
    },
    missingRepos: [hostileRepo],
    unreadableRepos: [`${hostileRepo}:unreadable`],
    suppressedMatchStages: [],
    services: [
      {
        serviceName: hostileService,
        displayName: hostileGroup,
        repo: hostileRepo,
        service: hostileFile,
        source: 'repo',
      },
    ],
    contracts: [provider, consumer],
    crossLinks: [
      {
        from: {
          repo: consumer.repo,
          service: consumer.service,
          symbolUid: consumer.symbolUid,
          symbolRef: consumer.symbolRef,
        },
        to: {
          repo: provider.repo,
          service: provider.service,
          symbolUid: provider.symbolUid,
          symbolRef: provider.symbolRef,
        },
        type: 'http',
        contractId: hostileContractId,
        matchType: 'exact',
        confidence: 0.9,
        serviceName: hostileService,
      },
    ],
  };
};

const makeSyncConfig = (repos: Record<string, string>): GroupConfig => ({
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
});

describe('Neo4j 组关联参数化与组隔离', () => {
  it('写入、读取、邻居与跨仓查询把含注入特征的值只作为 $ 参数传递', async () => {
    const registry = makeHostileRegistry();

    await replaceGroupAssociation(hostileGroup, registry);
    expect(mocks.txRun).toHaveBeenCalled();
    const writeCalls = mocks.txRun.mock.calls as Array<[string, Record<string, unknown>]>;
    for (const [cypher, params] of writeCalls) {
      expect(cypher).not.toContain('HOSTILE_MARK');
      expect(cypher).not.toContain(hostileGroup);
      expect(cypher).not.toContain(hostileRepo);
      expect(cypher).not.toContain(hostileService);
      expect(cypher).not.toContain(hostileContractId);
      expect(params.groupName).toBe(hostileGroup);
    }
    const allWriteParams = rawStringValues(writeCalls.map(([, params]) => params));
    expect(allWriteParams).toContain(hostileRepo);
    expect(allWriteParams).toContain(hostileService);
    expect(allWriteParams).toContain(hostileContractId);
    expect(allWriteParams).toContain(hostileUid);
    const linkCall = writeCalls.find(([cypher]) => cypher.includes('ContractLink'));
    expect(linkCall).toBeDefined();
    expect(rawStringValues(linkCall?.[1])).toContain(hostileService);

    mocks.withNeo4jSession.mockClear();
    mocks.executeReadCypher.mockReset();
    mocks.executeReadCypher.mockImplementation(async (cypher: string) =>
      cypher.includes('AS snapshotRows')
        ? [
            {
              groupName: hostileGroup,
              version: 1,
              generatedAt: hostileGroup,
              missingRepos: [],
              hasUnreadableRepos: false,
              unreadableRepos: [],
              hasSuppressedMatchStages: false,
              suppressedMatchStages: [],
              snapshotRows: [],
              serviceRows: [],
              contractRows: [],
              linkRows: [],
            },
          ]
        : [],
    );
    await readGroupAssociation(hostileGroup);
    expect(mocks.withNeo4jSession).not.toHaveBeenCalled();
    expect(mocks.executeReadCypher).toHaveBeenCalledTimes(1);
    const [readCypher, readParams] = mocks.executeReadCypher.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(readCypher).not.toContain('HOSTILE_MARK');
    expect(readCypher).not.toContain(hostileGroup);
    expect(readCypher).toContain('$groupName');
    expect(readParams).toEqual({ groupName: hostileGroup });

    mocks.executeReadCypher.mockReset();
    mocks.executeReadCypher.mockImplementation(async () => []);
    await queryAssociationNeighborRows(hostileGroup, {
      localRepo: hostileRepo,
      uids: [`${hostileUid}:up`],
      direction: 'upstream',
    });
    await queryAssociationNeighborRows(hostileGroup, {
      localRepo: hostileRepo,
      uids: [`${hostileUid}:down`],
      direction: 'downstream',
    });
    await queryAssociationCrossingsFrom(hostileGroup, hostileRepo, 25);
    const readCalls = mocks.executeReadCypher.mock.calls as Array<
      [string, Record<string, unknown>]
    >;
    expect(readCalls).toHaveLength(3);
    for (const [cypher, params] of readCalls) {
      expect(cypher).not.toContain('HOSTILE_MARK');
      expect(cypher).not.toContain(hostileGroup);
      expect(cypher).not.toContain(hostileRepo);
      expect(params.groupName).toBe(hostileGroup);
    }
    expect(readCalls[0][1].localRepo).toBe(hostileRepo);
    expect(readCalls[0][1].uids).toEqual([`${hostileUid}:up`]);
    expect(readCalls[1][1].uids).toEqual([`${hostileUid}:down`]);
    expect(readCalls[2][1].fromRepo).toBe(hostileRepo);
  });

  it('图执行器把恶意 repoId 与查询参数只作为 $ 参数传递并保留 repoId 作用域', async () => {
    const executor = createNeo4jGroupExecutor(hostileRepo);

    await executor(RESOLVE_BY_NAME_QUERY, {
      name: hostileUid,
      fileDot: hostileFile,
      fileSlash: hostileFile,
    });

    const [cypher, params] = mocks.executeReadCypher.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(cypher).not.toContain('HOSTILE_MARK');
    expect(cypher).not.toContain(hostileRepo);
    expect(cypher).not.toContain(hostileUid);
    expect(cypher).not.toContain(hostileFile);
    expect(cypher).toContain('{repoId: $repoId}');
    expect(params).toEqual({
      name: hostileUid,
      fileDot: hostileFile,
      fileSlash: hostileFile,
      repoId: hostileRepo,
    });
  });

  it('读取与邻居/跨仓查询均绑定 $groupName 且不同组互不串用', async () => {
    mocks.executeReadCypher.mockImplementation(async () => []);
    await queryAssociationNeighborRows('alpha', {
      localRepo: 'app/web',
      uids: ['Method:a'],
      direction: 'upstream',
    });
    await queryAssociationNeighborRows('beta', {
      localRepo: 'app/web',
      uids: ['Method:b'],
      direction: 'downstream',
    });
    await queryAssociationCrossingsFrom('gamma', 'app/web', 5);
    await groupAssociationMeta('gamma');

    const calls = mocks.executeReadCypher.mock.calls as Array<
      [string, Record<string, unknown>]
    >;
    expect(calls).toHaveLength(4);
    const [alphaCypher, alphaParams] = calls[0];
    expect(alphaParams.groupName).toBe('alpha');
    expect(alphaParams.uids).toEqual(['Method:a']);
    expect(alphaCypher).toContain('consumer.groupName = $groupName');
    expect(alphaCypher).toContain('provider.groupName = $groupName');

    const [betaCypher, betaParams] = calls[1];
    expect(betaParams.groupName).toBe('beta');
    expect(betaParams.uids).toEqual(['Method:b']);
    expect(betaCypher).toContain('consumer.groupName = $groupName');
    expect(betaCypher).toContain('provider.groupName = $groupName');

    expect(calls[2][1].groupName).toBe('gamma');
    expect(calls[2][0]).toContain('consumer.groupName = $groupName');
    expect(calls[2][0]).toContain('provider.groupName = $groupName');
    expect(calls[3][1].groupName).toBe('gamma');

    for (const [cypher, params] of calls) {
      expect(cypher).not.toContain('alpha');
      expect(cypher).not.toContain('beta');
      expect(cypher).not.toContain('gamma');
      expect(Object.keys(params)).toContain('groupName');
    }
  });

  it('association-source 打开快照绑定组且后续查询只在内存投影上按组隔离', async () => {
    const baseLink = {
      consumerRepo: 'app/web',
      consumerRole: 'consumer',
      consumerFilePath: 'src/consumer.ts',
      consumerType: 'http',
      providerRole: 'provider',
      providerFilePath: 'src/provider.ts',
      providerType: 'http',
      matchType: 'exact',
      confidence: 0.9,
      serviceName: 'api',
    };
    mocks.executeReadCypher.mockImplementation(async (_cypher: string, params: any) => {
      if (params.groupName === hostileGroup) {
        return [
          {
            version: 1,
            generatedAt: '2026-10-17T00:00:00.000Z',
            missingRepos: [],
            hasUnreadableRepos: false,
            unreadableRepos: [],
            hasSuppressedMatchStages: false,
            suppressedMatchStages: [],
            snapshotLinks: [
              {
                ...baseLink,
                consumerRepo: hostileRepo,
                consumerSymbolUid: 'Method:x',
                providerRepo: hostileRepo,
                providerSymbolUid: `${hostileUid}:provider`,
                providerSymbolName: hostileService,
                contractId: hostileContractId,
              },
            ],
          },
        ];
      }
      if (params.groupName === 'other-group') {
        return [
          {
            version: 1,
            generatedAt: '2026-10-17T00:00:00.000Z',
            missingRepos: [],
            hasUnreadableRepos: false,
            unreadableRepos: [],
            hasSuppressedMatchStages: false,
            suppressedMatchStages: [],
            snapshotLinks: [
              {
                ...baseLink,
                consumerSymbolUid: 'Method:y',
                providerRepo: 'app/other',
                providerSymbolUid: 'Method:other',
                providerSymbolName: 'other',
                contractId: 'other::contract',
              },
            ],
          },
        ];
      }
      return [];
    });

    const snapshotA = await openGroupAssociationSnapshot(hostileGroup);
    const snapshotB = await openGroupAssociationSnapshot('other-group');
    if (!snapshotA || !snapshotB) throw new Error('expected snapshots');

    const sourceA = {
      kind: 'neo4j' as const,
      groupName: hostileGroup,
      meta: snapshotA.meta,
      snapshot: snapshotA,
    };
    const sourceB = {
      kind: 'neo4j' as const,
      groupName: 'other-group',
      meta: snapshotB.meta,
      snapshot: snapshotB,
    };
    const neighborsA = await queryAssociationNeighbors(sourceA, {
      localRepo: hostileRepo,
      uids: ['Method:x', 'Method:y'],
      direction: 'downstream',
    });
    expect(neighborsA).toHaveLength(1);
    expect(neighborsA[0].neighborRepo).toBe(hostileRepo);
    expect(neighborsA[0].contractId).toBe(hostileContractId);
    const neighborsB = await queryAssociationNeighbors(sourceB, {
      localRepo: 'app/web',
      uids: ['Method:x', 'Method:y'],
      direction: 'downstream',
    });
    expect(neighborsB).toHaveLength(1);
    expect(neighborsB[0].neighborRepo).toBe('app/other');
    expect(neighborsB[0].contractId).toBe('other::contract');
    const crossingsA = await querySourceCrossings(sourceA, hostileRepo, 25);
    expect(crossingsA).toHaveLength(1);
    expect(crossingsA[0].contractId).toBe(hostileContractId);
    const crossingsB = await querySourceCrossings(sourceB, hostileRepo, 25);
    expect(crossingsB).toEqual([]);

    const calls = mocks.executeReadCypher.mock.calls as Array<
      [string, Record<string, unknown>]
    >;
    expect(calls).toHaveLength(2);
    expect(calls.map(([, params]) => params.groupName)).toEqual([
      hostileGroup,
      'other-group',
    ]);
    for (const [cypher, params] of calls) {
      expect(cypher).toContain('AS snapshotLinks');
      expect(cypher).toContain('$groupName');
      expect(cypher).not.toContain('HOSTILE_MARK');
      expect(cypher).not.toContain(hostileGroup);
      expect(cypher).not.toContain(hostileRepo);
      expect(params).toEqual({ groupName: params.groupName });
    }

    await closeGroupAssociation(sourceA);
    await closeGroupAssociation(sourceB);
    await closeGroupAssociation(sourceA);
    expect(mocks.executeReadCypher).toHaveBeenCalledTimes(2);
  });

  it('两个执行器按不同 repoId 写入作用域，互不混用', async () => {
    await createNeo4jGroupExecutor('Repo-A')(RESOLVE_BY_NAME_QUERY, { name: 'same' });
    await createNeo4jGroupExecutor('Repo-B')(RESOLVE_BY_NAME_QUERY, { name: 'same' });
    const calls = mocks.executeReadCypher.mock.calls as Array<
      [string, Record<string, unknown>]
    >;
    expect(calls[0][1].repoId).toBe('Repo-A');
    expect(calls[1][1].repoId).toBe('Repo-B');
    expect(calls[0][0]).not.toContain('Repo-A');
    expect(calls[1][0]).not.toContain('Repo-B');
  });
});

describe('Neo4j 组关联空值与非法入参', () => {
  it('拒绝数组或字段类型错误的 registry，不触碰数据库', async () => {
    await expect(replaceGroupAssociation('shop', [] as any)).rejects.toThrow(
      /registry must be an object/,
    );
    await expect(replaceGroupAssociation('shop', null as any)).rejects.toThrow(
      /registry must be an object/,
    );
    const malformed: Array<any> = [
      { repoSnapshots: [] },
      { services: 'bad' },
      { contracts: {} },
      { crossLinks: 'bad' },
    ];
    for (const registry of malformed) {
      const error = await replaceGroupAssociation('shop', registry).catch((err) => err);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toMatch(/registry\.(repoSnapshots|services|contracts|crossLinks)/);
    }
    expect(mocks.withNeo4jSession).not.toHaveBeenCalled();
    expect(mocks.txRun).not.toHaveBeenCalled();
  });

  it('拒绝 uids 中非字符串或空白元素、空白 repo 与非法 limit，且不查询', async () => {
    const base = {
      localRepo: 'app/web',
      uids: ['Method:x'],
      direction: 'upstream' as const,
    };
    await expect(
      queryAssociationNeighborRows('shop', { ...base, uids: [123] as any }),
    ).rejects.toThrow(/uids/);
    await expect(
      queryAssociationNeighborRows('shop', { ...base, uids: [''] }),
    ).rejects.toThrow(/uids/);
    await expect(
      queryAssociationNeighborRows('shop', { ...base, uids: ['   '] }),
    ).rejects.toThrow(/uids/);
    await expect(
      queryAssociationNeighborRows('shop', { ...base, localRepo: '   ' }),
    ).rejects.toThrow(/localRepo/);
    await expect(
      queryAssociationNeighborRows('shop', null as any),
    ).rejects.toThrow(/params/);
    await expect(
      queryAssociationNeighborRows('shop', { ...base, direction: '' as any }),
    ).rejects.toThrow(/direction/);

    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '10' as any]) {
      await expect(queryAssociationCrossingsFrom('shop', 'app/web', limit)).rejects.toThrow(
        /limit/,
      );
    }
    await expect(queryAssociationCrossingsFrom('shop', '   ', 10)).rejects.toThrow(/fromRepo/);
    await expect(readGroupAssociation('   ')).rejects.toThrow(/groupName/);
    await expect(groupAssociationMeta('')).rejects.toThrow(/groupName/);
    expect(mocks.executeReadCypher).not.toHaveBeenCalled();
    expect(mocks.withNeo4jSession).not.toHaveBeenCalled();
    expect(mocks.txRun).not.toHaveBeenCalled();
  });
});

describe('Neo4j 组关联错误与日志脱敏', () => {
  it('store 读写错误的消息与 cause 不泄露密码、认证头与 token', async () => {
    mocks.executeReadCypher.mockRejectedValue(sensitiveFailure());
    const readError = await readGroupAssociation('secure').catch((err) => err);
    expect(readError).toBeInstanceOf(Error);
    expect(readError.message).toContain('secure');
    assertNoCredentialLeak(errorSurface(readError));

    const snapshotError = await openGroupAssociationSnapshot('secure').catch((err) => err);
    expect(snapshotError).toBeInstanceOf(Error);
    expect(snapshotError.message).toContain('secure');
    assertNoCredentialLeak(errorSurface(snapshotError));

    const neighborError = await queryAssociationNeighborRows('secure', {
      localRepo: 'app/web',
      uids: ['Method:x'],
      direction: 'upstream',
    }).catch((err) => err);
    assertNoCredentialLeak(errorSurface(neighborError));

    const crossingError = await queryAssociationCrossingsFrom('secure', 'app/web', 5).catch(
      (err) => err,
    );
    assertNoCredentialLeak(errorSurface(crossingError));

    mocks.executeReadCypher.mockRejectedValue(sensitiveFailure());
    const metaError = await groupAssociationMeta('secure').catch((err) => err);
    assertNoCredentialLeak(errorSurface(metaError));

    mocks.txRun.mockRejectedValue(sensitiveFailure());
    const writeError = await replaceGroupAssociation('secure', makeHostileRegistry()).catch(
      (err) => err,
    );
    expect(writeError).toBeInstanceOf(Error);
    expect(writeError.message).toContain('secure');
    assertNoCredentialLeak(errorSurface(writeError));
  });

  it('图执行器错误已包装脱敏，不会把凭据泄露到调用方', async () => {
    mocks.executeReadCypher.mockRejectedValue(sensitiveFailure());
    const executor = createNeo4jGroupExecutor('Repo-A');
    const error = await executor(RESOLVE_BY_NAME_QUERY, { name: 'handler' }).catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('Repo-A');
    assertNoCredentialLeak(errorSurface(error));
  });

  it('HttpRouteExtractor 捕获执行器错误后 debug 日志不含凭据', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-neo4j-sec-extractor-'));
    const cap = _captureLogger('debug');
    try {
      mocks.executeReadCypher.mockRejectedValue(sensitiveFailure());
      const executor = createNeo4jGroupExecutor('Repo-A');
      await new HttpRouteExtractor().extract(executor, tmpDir, {
        id: 'test-repo',
        path: 'test/repo',
        repoPath: tmpDir,
        storagePath: path.join(tmpDir, '.gitnexus'),
      });
      const surface = cap.text();
      expect(surface).toContain('HANDLES_ROUTE query failed');
      assertNoCredentialLeak(surface);
    } finally {
      cap.restore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('association-source 查询异常与读取结果错误不含凭据', async () => {
    mocks.executeReadCypher.mockRejectedValue(sensitiveFailure());
    const failedSnapshot = {
      meta: {} as any,
      queryNeighbors: async () => {
        throw sensitiveFailure();
      },
      queryCrossings: async () => [],
      close: async () => undefined,
    };
    const queryError = await queryAssociationNeighbors(
      { kind: 'neo4j', groupName: 'secure', meta: {} as any, snapshot: failedSnapshot },
      { localRepo: 'app/web', uids: ['Method:x'], direction: 'upstream' },
    ).catch((err) => err);
    expect(queryError).toBeInstanceOf(Error);
    expect(queryError.message).toContain('secure');
    assertNoCredentialLeak(errorSurface(queryError));
  });

  it('group sync 在 Neo4j 模式下脱敏失败原因与告警日志', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-neo4j-sec-sync-'));
    const cap = _captureLogger();
    try {
      vi.stubEnv('GITNEXUS_STORAGE_BACKEND', 'neo4j');
      mocks.executeReadCypher.mockResolvedValue([]);
      const result = await syncGroup(makeSyncConfig({ 'app/web': 'Web-Repo' }), {
        groupDir: path.join(tmpRoot, 'groups', 'demo'),
        resolveRepoHandle: async () => {
          throw sensitiveFailure();
        },
      });
      expect(result.failedRepos).toHaveLength(1);
      expect(result.failedRepos[0].reason).toContain('auth failed');
      assertNoCredentialLeak(errorSurface(result));
      const logSurface = cap.text();
      expect(logSurface).toContain('Could not extract contracts');
      assertNoCredentialLeak(logSurface);
    } finally {
      cap.restore();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
