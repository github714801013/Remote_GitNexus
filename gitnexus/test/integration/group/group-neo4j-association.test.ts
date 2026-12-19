import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { ContractRegistry, StoredContract } from '../../../src/core/group/types.js';
import { isNeo4jBackendEnabled } from '../../../src/core/neo4j/config.js';
import { closeNeo4j, getNeo4jDriver, withNeo4jSession } from '../../../src/core/neo4j/driver.js';
import { executeReadCypher } from '../../../src/core/neo4j/read-adapter.js';
import {
  GROUP_ASSOCIATION_CONSTRAINTS,
  GROUP_ASSOCIATION_INDEXES,
  ensureGroupAssociationSchema,
  queryAssociationCrossingsFrom,
  queryAssociationNeighborRows,
  readGroupAssociation,
  replaceGroupAssociation,
} from '../../../src/core/neo4j/group-association-store.js';

interface ProbeResult {
  available: boolean;
  reason: string;
}

const isLocalHost = (hostname: string): boolean => {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
};

/**
 * 仅探测本机显式配置的 Neo4j：未启用、缺凭据、非本地主机或连接失败都跳过，
 * 不尝试连接远端，也不在跳过原因中输出 URI/账号/密码。
 */
const probeLocalNeo4j = async (): Promise<ProbeResult> => {
  try {
    if (!isNeo4jBackendEnabled()) {
      return { available: false, reason: 'Neo4j 后端未启用（GITNEXUS_STORAGE_BACKEND 未设为 neo4j）' };
    }
    const uri = (process.env.GITNEXUS_NEO4J_URI ?? '').trim();
    if (!uri) {
      return { available: false, reason: '未配置本地 Neo4j 实例（GITNEXUS_NEO4J_URI 未设置）' };
    }
    if (!process.env.GITNEXUS_NEO4J_PASSWORD) {
      return { available: false, reason: '未配置本地 Neo4j 凭据（GITNEXUS_NEO4J_PASSWORD 未设置）' };
    }

    let hostname: string;
    try {
      const httpUri = uri.replace(
        /^(bolt|neo4j)(\+s)?:\/\//i,
        (_match, _scheme: string, secure?: string) => (secure ? 'https://' : 'http://'),
      );
      hostname = new URL(httpUri).hostname;
    } catch {
      return { available: false, reason: 'Neo4j URI 格式不合法，跳过本地集成测试' };
    }
    if (!isLocalHost(hostname)) {
      return { available: false, reason: 'Neo4j URI 非本机地址，集成测试拒绝连接远端实例' };
    }

    const driver = getNeo4jDriver();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), 2500);
        timer.unref?.();
      });
      const outcome = await Promise.race([
        driver.verifyConnectivity().then(
          () => 'ok' as const,
          () => 'error' as const,
        ),
        timeout,
      ]);
      if (outcome === 'timeout') {
        await closeNeo4j().catch(() => undefined);
        return { available: false, reason: '本地 Neo4j 实例连接超时' };
      }
      if (outcome === 'error') {
        await closeNeo4j().catch(() => undefined);
        return { available: false, reason: '本地 Neo4j 实例不可连接或认证失败' };
      }
      return { available: true, reason: '' };
    } catch {
      await closeNeo4j().catch(() => undefined);
      return { available: false, reason: '本地 Neo4j 实例探测失败' };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  } catch {
    return { available: false, reason: '本地 Neo4j 环境探测失败' };
  }
};

const probe = await probeLocalNeo4j();
const suiteName = probe.available
  ? 'Neo4j 组关联集成（本地实例）'
  : `Neo4j 组关联集成（跳过：${probe.reason}）`;

const runId = randomUUID().slice(0, 8);
const groupA = `it-assoc-a-${runId}`;
const groupB = `it-assoc-b-${runId}`;

const toNumber = (value: unknown): number => {
  if (typeof value === 'number') return value;
  if (value && typeof (value as { toNumber?: unknown }).toNumber === 'function') {
    return (value as { toNumber: () => number }).toNumber();
  }
  return Number(value ?? 0);
};

const makeRegistry = (tag: string, mode: 'full' | 'providerOnly'): ContractRegistry => {
  const provider: StoredContract = {
    contractId: `http::GET::/${tag}/orders`,
    type: 'http',
    role: 'provider',
    repo: 'app/api',
    service: `services/api-${tag}`,
    symbolUid: `Method:provider-${tag}`,
    symbolRef: { filePath: `src/provider-${tag}.ts`, name: `provider${tag}` },
    symbolName: `provider${tag}`,
    confidence: 0.9,
    meta: { tag, method: 'GET' },
  };
  if (mode === 'providerOnly') {
    return {
      version: 1,
      generatedAt: '2026-12-19T10:00:00.000Z',
      repoSnapshots: {
        'app/api': { indexedAt: '2026-12-18T11:00:00.000Z', lastCommit: `api-${tag}` },
      },
      missingRepos: [],
      unreadableRepos: [],
      suppressedMatchStages: [],
      services: [
        {
          serviceName: `svc-api-${tag}`,
          displayName: `API ${tag}`,
          repo: 'app/api',
          service: `services/api-${tag}`,
        },
      ],
      contracts: [provider],
      crossLinks: [],
    };
  }
  const consumer: StoredContract = {
    contractId: provider.contractId,
    type: 'http',
    role: 'consumer',
    repo: 'app/web',
    service: `services/web-${tag}`,
    symbolUid: `Method:consumer-${tag}`,
    symbolRef: { filePath: `src/consumer-${tag}.ts`, name: `consumer${tag}` },
    symbolName: `consumer${tag}`,
    confidence: 0.8,
    meta: { tag, method: 'GET', call: true },
  };
  return {
    version: 1,
    generatedAt: '2026-12-19T10:00:00.000Z',
    repoSnapshots: {
      'app/web': { indexedAt: '2026-12-18T10:00:00.000Z', lastCommit: `web-${tag}` },
      'app/api': { indexedAt: '2026-12-18T11:00:00.000Z', lastCommit: `api-${tag}` },
    },
    missingRepos: [],
    unreadableRepos: [],
    suppressedMatchStages: [],
    services: [
      {
        serviceName: `svc-web-${tag}`,
        displayName: `Web ${tag}`,
        repo: 'app/web',
        service: `services/web-${tag}`,
      },
      {
        serviceName: `svc-api-${tag}`,
        displayName: `API ${tag}`,
        repo: 'app/api',
        service: `services/api-${tag}`,
      },
    ],
    contracts: [provider, consumer],
    crossLinks: [
      {
        from: {
          repo: 'app/web',
          service: consumer.service,
          symbolUid: consumer.symbolUid,
          symbolRef: consumer.symbolRef,
        },
        to: {
          repo: 'app/api',
          service: provider.service,
          symbolUid: provider.symbolUid,
          symbolRef: provider.symbolRef,
        },
        type: 'http',
        contractId: provider.contractId,
        matchType: 'exact',
        confidence: 0.9,
        serviceName: `svc-api-${tag}`,
      },
    ],
  };
};

const cleanupGroup = async (groupName: string): Promise<void> => {
  await withNeo4jSession(async (session) => {
    await session.executeWrite(async (tx) => {
      await tx.run(
        'MATCH (n) WHERE n.groupName = $groupName ' +
          'AND (n:Group OR n:RepoSnapshot OR n:Service OR n:Contract) DETACH DELETE n',
        { groupName },
      );
    });
  });
};

const countRows = async (cypher: string, params: Record<string, unknown>): Promise<number> => {
  const rows = await executeReadCypher(cypher, params);
  return toNumber(rows[0]?.total);
};

const nodeCountByLabel = async (groupName: string, label: string): Promise<number> =>
  await countRows(
    `MATCH (n:${label} {groupName: $groupName}) RETURN count(n) AS total`,
    { groupName },
  );

describe.skipIf(!probe.available)(suiteName, () => {
  const firstTag = `first-${runId}`;
  const secondTag = `second-${runId}`;
  const otherTag = `other-${runId}`;
  const firstRegistry = makeRegistry(firstTag, 'full');
  const secondRegistry = makeRegistry(secondTag, 'providerOnly');
  const otherRegistry = makeRegistry(otherTag, 'full');

  afterAll(async () => {
    try {
      await cleanupGroup(groupA);
      await cleanupGroup(groupB);
    } finally {
      await closeNeo4j().catch(() => undefined);
    }
  });

  it('在真实实例上创建组关联约束与索引', async () => {
    await ensureGroupAssociationSchema();

    const constraintRows = await executeReadCypher(
      'SHOW CONSTRAINTS YIELD name RETURN name AS name',
    );
    const constraintNames = new Set(constraintRows.map((row) => String(row.name)));
    for (const statement of GROUP_ASSOCIATION_CONSTRAINTS) {
      const name = statement.match(/CREATE CONSTRAINT (\S+)/)?.[1];
      expect(name).toBeTruthy();
      expect(constraintNames.has(String(name))).toBe(true);
    }

    const indexRows = await executeReadCypher('SHOW INDEXES YIELD name RETURN name AS name');
    const indexNames = new Set(indexRows.map((row) => String(row.name)));
    for (const statement of GROUP_ASSOCIATION_INDEXES) {
      const name = statement.match(/CREATE INDEX (\S+)/)?.[1];
      expect(name).toBeTruthy();
      expect(indexNames.has(String(name))).toBe(true);
    }
  });

  it('同步写入后能完整读回，替换时原子清理旧节点与关系', async () => {
    await replaceGroupAssociation(groupA, firstRegistry);
    expect(await readGroupAssociation(groupA)).toStrictEqual(firstRegistry);
    expect(await nodeCountByLabel(groupA, 'Group')).toBe(1);
    expect(await nodeCountByLabel(groupA, 'RepoSnapshot')).toBe(2);
    expect(await nodeCountByLabel(groupA, 'Service')).toBe(2);
    expect(await nodeCountByLabel(groupA, 'Contract')).toBe(2);

    await replaceGroupAssociation(groupA, secondRegistry);
    expect(await readGroupAssociation(groupA)).toStrictEqual(secondRegistry);
    expect(await nodeCountByLabel(groupA, 'Group')).toBe(1);
    expect(await nodeCountByLabel(groupA, 'RepoSnapshot')).toBe(1);
    expect(await nodeCountByLabel(groupA, 'Service')).toBe(1);
    expect(await nodeCountByLabel(groupA, 'Contract')).toBe(1);

    const oldContractRows = await countRows(
      'MATCH (c:Contract {groupName: $groupName}) WHERE c.contractId = $contractId RETURN count(c) AS total',
      { groupName: groupA, contractId: firstRegistry.contracts[0].contractId },
    );
    expect(oldContractRows).toBe(0);
    const linkRows = await countRows(
      'MATCH (:Contract {groupName: $groupName})-[l:ContractLink]->(:Contract {groupName: $groupName}) RETURN count(l) AS total',
      { groupName: groupA },
    );
    expect(linkRows).toBe(0);
  });

  it('跨仓邻居与起点查询返回正确结果，且组间隔离', async () => {
    await replaceGroupAssociation(groupA, firstRegistry);
    await replaceGroupAssociation(groupB, otherRegistry);

    const downstream = await queryAssociationNeighborRows(groupA, {
      localRepo: 'app/web',
      uids: [`Method:consumer-${firstTag}`],
      direction: 'downstream',
    });
    expect(downstream).toHaveLength(1);
    expect(downstream[0].neighborRepo).toBe('app/api');
    expect(downstream[0].neighborUid).toBe(`Method:provider-${firstTag}`);
    expect(downstream[0].contractId).toBe(firstRegistry.contracts[0].contractId);

    const upstream = await queryAssociationNeighborRows(groupA, {
      localRepo: 'app/api',
      uids: [`Method:provider-${firstTag}`],
      direction: 'upstream',
    });
    expect(upstream).toHaveLength(1);
    expect(upstream[0].neighborRepo).toBe('app/web');
    expect(upstream[0].neighborUid).toBe(`Method:consumer-${firstTag}`);

    const crossings = await queryAssociationCrossingsFrom(groupA, 'app/web', 10);
    expect(crossings).toHaveLength(1);
    expect(crossings[0].providerRepo).toBe('app/api');
    expect(crossings[0].contractId).toBe(firstRegistry.contracts[0].contractId);

    const otherGroupRows = await queryAssociationNeighborRows(groupA, {
      localRepo: 'app/web',
      uids: [`Method:consumer-${otherTag}`],
      direction: 'downstream',
    });
    expect(otherGroupRows).toEqual([]);
    const otherCrossings = await queryAssociationCrossingsFrom(groupA, 'app/web', 10);
    expect(otherCrossings.every((row) => row.contractId !== otherRegistry.contracts[0].contractId)).toBe(
      true,
    );
    const groupBRead = await readGroupAssociation(groupB);
    expect(groupBRead).toStrictEqual(otherRegistry);
    const groupAMatches = await queryAssociationNeighborRows(groupB, {
      localRepo: 'app/web',
      uids: [`Method:consumer-${firstTag}`],
      direction: 'downstream',
    });
    expect(groupAMatches).toEqual([]);
  });
});
