import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMBEDDING_TABLE_NAME, NODE_TABLES } from 'gitnexus-shared';

const mocks = vi.hoisted(() => ({
  txRun: vi.fn(),
  executeWrite: vi.fn(),
  withNeo4jSession: vi.fn(),
  executeReadCypher: vi.fn(),
}));
const { txRun, executeWrite, withNeo4jSession, executeReadCypher } = mocks;

vi.mock('../../src/core/neo4j/driver.js', () => ({
  withNeo4jSession: mocks.withNeo4jSession,
}));

vi.mock('../../src/core/neo4j/read-adapter.js', () => ({
  executeReadCypher: mocks.executeReadCypher,
}));

import {
  GROUP_ASSOCIATION_CONSTRAINTS,
  GROUP_ASSOCIATION_INDEXES,
  GROUP_ASSOCIATION_WRITE_BATCH_SIZE,
  GROUP_ASSOCIATION_WRITE_TIMEOUT_MS,
  NO_GROUP_ASSOCIATION_ERROR,
  ensureGroupAssociationSchema,
  groupAssociationMeta,
  openGroupAssociationSnapshot,
  queryAssociationCrossingsFrom,
  queryAssociationNeighborRows,
  readGroupAssociation,
  replaceGroupAssociation,
} from '../../src/core/neo4j/group-association-store.js';
import { getNeo4jSchemaStatements } from '../../src/core/neo4j/schema.js';
import { BRIDGE_SCHEMA_VERSION } from '../../src/core/group/bridge-schema.js';
import type { ContractRegistry, StoredContract } from '../../src/core/group/types.js';
import { bridgeProvenanceUnknown } from '../../src/core/group/cross-impact.js';
import { crossRepoCompleteness } from '../../src/core/group/completeness.js';

const installDefaultMocks = (): void => {
  vi.clearAllMocks();
  txRun.mockReset();
  txRun.mockImplementation(async () => ({ records: [] }));
  executeWrite.mockReset();
  executeWrite.mockImplementation(async (work: any) => work({ run: txRun }));
  withNeo4jSession.mockReset();
  withNeo4jSession.mockImplementation(async (work: any) => work({ executeWrite }));
  executeReadCypher.mockReset();
  executeReadCypher.mockImplementation(async () => []);
};

beforeEach(() => {
  installDefaultMocks();
});

const originalPassword = process.env.GITNEXUS_NEO4J_PASSWORD;
afterEach(() => {
  if (originalPassword === undefined) {
    delete process.env.GITNEXUS_NEO4J_PASSWORD;
  } else {
    process.env.GITNEXUS_NEO4J_PASSWORD = originalPassword;
  }
});

const sha256Hex = (...parts: string[]): string =>
  createHash('sha256').update(parts.join('\0')).digest('hex');

const contractNodeIdFor = (contract: StoredContract): string =>
  sha256Hex(
    contract.repo,
    contract.contractId,
    contract.role,
    contract.symbolRef.filePath,
  );

const makeRegistry = (): ContractRegistry => ({
  version: 1,
  generatedAt: '2026-12-19T10:00:00.000Z',
  repoSnapshots: {
    'app/web': { indexedAt: '2026-12-18T10:00:00.000Z', lastCommit: 'web-sha' },
    'app/api': { indexedAt: '2026-12-18T11:00:00.000Z', lastCommit: 'api-sha' },
  },
  missingRepos: ['app/missing'],
  unreadableRepos: [],
  suppressedMatchStages: ['wildcard'],
  services: [
    {
      serviceName: 'web',
      displayName: 'Web Service',
      repo: 'app/web',
      service: 'services/web',
      source: 'spring.application.name',
    },
    {
      serviceName: 'api',
      displayName: 'API Service',
      repo: 'app/api',
    },
  ],
  contracts: [
    {
      contractId: 'http::GET::/orders',
      type: 'http',
      role: 'consumer',
      repo: 'app/web',
      service: 'services/web',
      symbolUid: 'Method:getOrders',
      symbolRef: { filePath: 'src/orders.ts', name: 'getOrders' },
      symbolName: 'getOrders',
      confidence: 0.8,
      meta: { source: 'http', serviceName: 'Web', nested: { a: 1 } },
    },
    {
      contractId: 'http::GET::/orders',
      type: 'http',
      role: 'provider',
      repo: 'app/api',
      service: 'services/api',
      symbolUid: 'Method:listOrders',
      symbolRef: { filePath: 'src/routes.ts', name: 'listOrders' },
      symbolName: 'listOrders',
      confidence: 0.95,
      meta: { source: 'http', serviceName: 'api', tags: ['x', 'y'] },
    },
  ],
  crossLinks: [
    {
      from: {
        repo: 'app/web',
        service: 'services/web',
        symbolUid: 'Method:getOrders',
        symbolRef: { filePath: 'src/orders.ts', name: 'getOrders' },
      },
      to: {
        repo: 'app/api',
        service: 'services/api',
        symbolUid: 'Method:listOrders',
        symbolRef: { filePath: 'src/routes.ts', name: 'listOrders' },
      },
      type: 'http',
      contractId: 'http::GET::/orders',
      matchType: 'exact',
      confidence: 0.9,
      serviceName: 'api',
    },
  ],
});

const toGroupAssociationRow = (registry: ContractRegistry): Record<string, any> => ({
  version: registry.version,
  generatedAt: registry.generatedAt,
  missingRepos: registry.missingRepos,
  hasUnreadableRepos: registry.unreadableRepos !== undefined,
  unreadableRepos: registry.unreadableRepos ?? [],
  hasSuppressedMatchStages: registry.suppressedMatchStages !== undefined,
  suppressedMatchStages: registry.suppressedMatchStages ?? [],
  snapshotRows: Object.entries(registry.repoSnapshots ?? {})
    .map(([repoPath, snapshot], ordinal) => ({
      repoPath,
      indexedAt: snapshot.indexedAt,
      lastCommit: snapshot.lastCommit,
      ordinal,
    }))
    .reverse(),
  serviceRows: (registry.services ?? [])
    .map((service, ordinal) => ({
      serviceName: service.serviceName,
      displayName: service.displayName,
      repo: service.repo,
      service: service.service ?? null,
      source: service.source ?? null,
      ordinal,
    }))
    .reverse(),
  contractRows: (registry.contracts ?? [])
    .map((contract, ordinal) => ({
      id: contractNodeIdFor(contract),
      contractId: contract.contractId,
      type: contract.type,
      role: contract.role,
      repo: contract.repo,
      service: contract.service ?? null,
      symbolUid: contract.symbolUid,
      filePath: contract.symbolRef.filePath,
      symbolName: contract.symbolName,
      symbolRefJson: JSON.stringify(contract.symbolRef),
      metaJson: JSON.stringify(contract.meta),
      confidence: contract.confidence,
      ordinal,
    }))
    .reverse(),
  linkRows: (registry.crossLinks ?? [])
    .map((link, ordinal) => ({
      fromRepo: link.from.repo,
      fromService: link.from.service ?? null,
      fromSymbolUid: link.from.symbolUid,
      fromFilePath: link.from.symbolRef.filePath,
      fromSymbolName: link.from.symbolRef.name,
      fromSymbolRefJson: JSON.stringify(link.from.symbolRef),
      toRepo: link.to.repo,
      toService: link.to.service ?? null,
      toSymbolUid: link.to.symbolUid,
      toFilePath: link.to.symbolRef.filePath,
      toSymbolName: link.to.symbolRef.name,
      toSymbolRefJson: JSON.stringify(link.to.symbolRef),
      matchType: link.matchType,
      confidence: link.confidence,
      contractId: link.contractId,
      linkFromRepo: link.from.repo,
      linkToRepo: link.to.repo,
      serviceName: link.serviceName ?? '',
      type: link.type,
      degraded: link.degraded === true ? true : null,
      ordinal,
    }))
    .reverse(),
});

const mockReadForRegistry = (registry: ContractRegistry): void => {
  executeReadCypher.mockImplementation(async (cypher: string) =>
    cypher.includes('AS snapshotRows') ? [toGroupAssociationRow(registry)] : [],
  );
};

describe('Neo4j group association schema', () => {
  it('defines fixed, idempotent constraints and indexes for group association labels', () => {
    expect(GROUP_ASSOCIATION_CONSTRAINTS).toHaveLength(4);
    expect(GROUP_ASSOCIATION_INDEXES).toHaveLength(3);

    const all = [...GROUP_ASSOCIATION_CONSTRAINTS, ...GROUP_ASSOCIATION_INDEXES];
    for (const statement of all) {
      expect(statement).toContain('IF NOT EXISTS');
    }
    expect(GROUP_ASSOCIATION_CONSTRAINTS).toEqual([
      'CREATE CONSTRAINT gitnexus_Group_groupName IF NOT EXISTS FOR (n:`Group`) REQUIRE n.groupName IS UNIQUE',
      'CREATE CONSTRAINT gitnexus_RepoSnapshot_group_repoPath IF NOT EXISTS FOR (n:`RepoSnapshot`) REQUIRE (n.groupName, n.repoPath) IS UNIQUE',
      'CREATE CONSTRAINT gitnexus_Service_group_id IF NOT EXISTS FOR (n:`Service`) REQUIRE (n.groupName, n.id) IS UNIQUE',
      'CREATE CONSTRAINT gitnexus_Contract_group_id IF NOT EXISTS FOR (n:`Contract`) REQUIRE (n.groupName, n.id) IS UNIQUE',
    ]);
    expect(GROUP_ASSOCIATION_INDEXES).toEqual([
      'CREATE INDEX gitnexus_Contract_group_repo IF NOT EXISTS FOR (n:`Contract`) ON (n.groupName, n.repo)',
      'CREATE INDEX gitnexus_Contract_group_contractId IF NOT EXISTS FOR (n:`Contract`) ON (n.groupName, n.contractId)',
      'CREATE INDEX gitnexus_Contract_group_symbolUid IF NOT EXISTS FOR (n:`Contract`) ON (n.groupName, n.symbolUid)',
    ]);
    const names = all.map((statement) => {
      const match = /CREATE (?:CONSTRAINT|INDEX) (\S+)/.exec(statement);
      return match?.[1] ?? '';
    });
    expect(new Set(names).size).toBe(all.length);
  });

  it('merges group association statements into getNeo4jSchemaStatements without regressing code graph schema', () => {
    const statements = getNeo4jSchemaStatements({ embeddingDims: 512 });

    expect(statements.constraints).toEqual(
      expect.arrayContaining(GROUP_ASSOCIATION_CONSTRAINTS),
    );
    expect(statements.indexes).toEqual(expect.arrayContaining(GROUP_ASSOCIATION_INDEXES));
    expect(statements.all).toEqual(
      expect.arrayContaining([...GROUP_ASSOCIATION_CONSTRAINTS, ...GROUP_ASSOCIATION_INDEXES]),
    );
    expect(statements.all).toEqual([
      ...statements.constraints,
      ...statements.indexes,
      ...statements.vectorIndexes,
    ]);

    expect(statements.constraints).toContain(
      'CREATE CONSTRAINT gitnexus_CodeNode_repo_id IF NOT EXISTS FOR (n:`CodeNode`) REQUIRE (n.repoId, n.id) IS UNIQUE',
    );
    for (const label of NODE_TABLES) {
      expect(statements.constraints).toContain(
        `CREATE CONSTRAINT gitnexus_${label}_repo_id IF NOT EXISTS FOR (n:\`${label}\`) REQUIRE (n.repoId, n.id) IS UNIQUE`,
      );
    }
    expect(statements.constraints).toContain(
      `CREATE CONSTRAINT gitnexus_${EMBEDDING_TABLE_NAME}_repo_id IF NOT EXISTS FOR (n:\`${EMBEDDING_TABLE_NAME}\`) REQUIRE (n.repoId, n.id) IS UNIQUE`,
    );
    expect(statements.indexes).toContain(
      'CREATE INDEX gitnexus_File_repo_filePath IF NOT EXISTS FOR (n:`File`) ON (n.repoId, n.filePath)',
    );
    expect(statements.indexes).toContain(
      'CREATE FULLTEXT INDEX file_fts IF NOT EXISTS FOR (n:`File`) ON EACH [n.name, n.filePath, n.content]',
    );
    expect(statements.vectorIndexes).toContain(
      "CREATE VECTOR INDEX code_embedding_idx IF NOT EXISTS FOR (n:`CodeEmbedding`) ON (n.embedding) OPTIONS { indexConfig: { `vector.dimensions`: 512, `vector.similarity_function`: 'cosine' } }",
    );
  });

  it('ensures group association schema idempotently in one write transaction per call', async () => {
    const expectedStatements = [...GROUP_ASSOCIATION_CONSTRAINTS, ...GROUP_ASSOCIATION_INDEXES];

    await ensureGroupAssociationSchema();

    expect(withNeo4jSession).toHaveBeenCalledTimes(1);
    expect(executeWrite).toHaveBeenCalledTimes(1);
    expect(txRun.mock.calls.map(([statement]) => statement)).toEqual(expectedStatements);
    expect(txRun.mock.calls.every(([, params]) => params === undefined)).toBe(true);

    await ensureGroupAssociationSchema();

    expect(executeWrite).toHaveBeenCalledTimes(2);
    expect(txRun.mock.calls.map(([statement]) => statement)).toEqual([
      ...expectedStatements,
      ...expectedStatements,
    ]);
  });
});

describe('replaceGroupAssociation', () => {
  it('atomically replaces the group association with deterministic node properties and links', async () => {
    const registry = makeRegistry();

    await replaceGroupAssociation('shop', registry);

    expect(withNeo4jSession).toHaveBeenCalledTimes(1);
    expect(executeWrite).toHaveBeenCalledTimes(1);
    expect(executeWrite.mock.calls[0][1]).toEqual({
      timeout: GROUP_ASSOCIATION_WRITE_TIMEOUT_MS,
    });

    const calls = txRun.mock.calls.map(([cypher, params]) => ({ cypher, params }));
    expect(calls).toHaveLength(6);

    const [deleteCall, groupCall, snapshotCall, serviceCall, contractCall, linkCall] = calls;

    expect(deleteCall.cypher).toContain('DETACH DELETE');
    expect(deleteCall.cypher).toContain('$groupName');
    for (const label of ['Group', 'RepoSnapshot', 'Service', 'Contract']) {
      expect(deleteCall.cypher).toContain(`:${label}`);
    }
    expect(deleteCall.cypher).not.toContain('CodeNode');
    expect(deleteCall.cypher).not.toContain('CodeEmbedding');
    expect(deleteCall.params).toEqual({ groupName: 'shop' });

    expect(groupCall.cypher).toContain('CREATE (g:Group');
    expect(groupCall.params).toEqual({
      groupName: 'shop',
      version: 1,
      generatedAt: registry.generatedAt,
      missingRepos: ['app/missing'],
      hasUnreadableRepos: true,
      unreadableRepos: [],
      hasSuppressedMatchStages: true,
      suppressedMatchStages: ['wildcard'],
    });

    expect(snapshotCall.cypher).toContain('UNWIND $snapshots AS row');
    expect(snapshotCall.cypher).toContain('RepoSnapshot');
    expect(snapshotCall.cypher).toContain('HAS_SNAPSHOT');
    expect(snapshotCall.params).toEqual({
      groupName: 'shop',
      snapshots: [
        {
          repoPath: 'app/web',
          indexedAt: '2026-12-18T10:00:00.000Z',
          lastCommit: 'web-sha',
          ordinal: 0,
        },
        {
          repoPath: 'app/api',
          indexedAt: '2026-12-18T11:00:00.000Z',
          lastCommit: 'api-sha',
          ordinal: 1,
        },
      ],
    });

    expect(serviceCall.cypher).toContain('UNWIND $services AS row');
    expect(serviceCall.cypher).toContain('Service');
    expect(serviceCall.cypher).toContain('HAS_SERVICE');
    expect(serviceCall.params).toEqual({
      groupName: 'shop',
      services: [
        {
          id: 'web',
          ordinal: 0,
          serviceName: 'web',
          displayName: 'Web Service',
          repo: 'app/web',
          service: 'services/web',
          source: 'spring.application.name',
        },
        {
          id: 'api',
          ordinal: 1,
          serviceName: 'api',
          displayName: 'API Service',
          repo: 'app/api',
        },
      ],
    });

    const [consumerContract, providerContract] = registry.contracts;
    const consumerId = contractNodeIdFor(consumerContract);
    const providerId = contractNodeIdFor(providerContract);
    expect(consumerId).toBe(
      sha256Hex(
        'app/web',
        'http::GET::/orders',
        'consumer',
        'src/orders.ts',
      ),
    );
    expect(contractCall.cypher).toContain('UNWIND $contracts AS row');
    expect(contractCall.cypher).toContain('Contract');
    expect(contractCall.cypher).toContain('HAS_CONTRACT');
    expect(contractCall.params).toEqual({
      groupName: 'shop',
      contracts: [
        {
          id: consumerId,
          ordinal: 0,
          contractId: 'http::GET::/orders',
          type: 'http',
          role: 'consumer',
          repo: 'app/web',
          service: 'services/web',
          symbolUid: 'Method:getOrders',
          filePath: 'src/orders.ts',
          symbolName: 'getOrders',
          symbolRefJson: JSON.stringify({ filePath: 'src/orders.ts', name: 'getOrders' }),
          confidence: 0.8,
          metaJson: JSON.stringify({ source: 'http', serviceName: 'Web', nested: { a: 1 } }),
        },
        {
          id: providerId,
          ordinal: 1,
          contractId: 'http::GET::/orders',
          type: 'http',
          role: 'provider',
          repo: 'app/api',
          service: 'services/api',
          symbolUid: 'Method:listOrders',
          filePath: 'src/routes.ts',
          symbolName: 'listOrders',
          symbolRefJson: JSON.stringify({ filePath: 'src/routes.ts', name: 'listOrders' }),
          confidence: 0.95,
          metaJson: JSON.stringify({ source: 'http', serviceName: 'api', tags: ['x', 'y'] }),
        },
      ],
    });

    expect(linkCall.cypher).toContain('UNWIND $links AS row');
    expect(linkCall.cypher).toContain('ContractLink');
    expect(linkCall.cypher).toContain('consumer:Contract');
    expect(linkCall.cypher).toContain('provider:Contract');
    expect(linkCall.cypher).toContain('$groupName');
    expect(linkCall.cypher).toContain('row.degraded = true');
    expect(linkCall.params).toEqual({
      groupName: 'shop',
      links: [
        {
          fromId: consumerId,
          toId: providerId,
          matchType: 'exact',
          confidence: 0.9,
          contractId: 'http::GET::/orders',
          fromRepo: 'app/web',
          toRepo: 'app/api',
          serviceName: 'api',
          type: 'http',
          ordinal: 0,
        },
      ],
    });
    expect('degraded' in linkCall.params.links[0]).toBe(false);
  });

  it('scopes deletion and writes to the current group and isolates multiple groups', async () => {
    const registryA = makeRegistry();
    const registryB = {
      ...makeRegistry(),
      generatedAt: '2026-12-19T12:00:00.000Z',
    };

    await replaceGroupAssociation('group-a', registryA);
    const firstCount = txRun.mock.calls.length;
    await replaceGroupAssociation('group-b', registryB);
    const secondCount = txRun.mock.calls.length;

    const callsA = txRun.mock.calls.slice(0, firstCount);
    const callsB = txRun.mock.calls.slice(firstCount, secondCount);

    for (const [cypher, params] of [...callsA, ...callsB]) {
      expect(cypher).toContain('$groupName');
      expect(cypher).not.toContain('group-a');
      expect(cypher).not.toContain('group-b');
      expect(['group-a', 'group-b']).toContain(params.groupName);
    }
    expect(callsA.every(([, params]) => params.groupName === 'group-a')).toBe(true);
    expect(callsB.every(([, params]) => params.groupName === 'group-b')).toBe(true);

    const deleteQuery = callsA[0][0];
    expect(deleteQuery).toContain('DETACH DELETE');
    expect(deleteQuery).toContain('n.groupName = $groupName');
    expect(deleteQuery).not.toMatch(/CodeNode|CodeEmbedding/);
  });

  it('is idempotent when the same group is synced repeatedly', async () => {
    const registry = makeRegistry();

    await replaceGroupAssociation('shop', registry);
    const firstRun = txRun.mock.calls.map(([cypher, params]) => ({ cypher, params }));
    txRun.mockClear();

    await replaceGroupAssociation('shop', registry);
    const secondRun = txRun.mock.calls.map(([cypher, params]) => ({ cypher, params }));

    expect(secondRun).toEqual(firstRun);
    expect(secondRun[0].cypher).toContain('DETACH DELETE');
    expect(executeWrite).toHaveBeenCalledTimes(2);
  });

  it('keeps all write steps inside one transaction and rolls back when a step fails', async () => {
    const failure = new Error(
      'write failed bolt://neo4j:write-secret@localhost:7687 Authorization: Bearer write-token',
    );
    txRun.mockImplementation(async (cypher: string) => {
      if (cypher.includes('UNWIND $contracts AS row')) {
        throw failure;
      }
      return { records: [] };
    });
    let committed = false;
    executeWrite.mockImplementation(async (work: any) => {
      const result = await work({ run: txRun });
      committed = true;
      return result;
    });

    const error = await replaceGroupAssociation('shop', makeRegistry()).catch((err) => err);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('shop');
    expect(error.message).not.toContain('write-secret');
    expect(error.message).not.toContain('write-token');
    expect(committed).toBe(false);
    expect(executeWrite).toHaveBeenCalledTimes(1);

    const failureIndex = txRun.mock.calls.findIndex(([cypher]) =>
      cypher.includes('UNWIND $contracts AS row'),
    );
    expect(failureIndex).toBe(4);
    expect(txRun.mock.calls).toHaveLength(failureIndex + 1);
    expect(txRun.mock.calls.some(([cypher]) => cypher.includes('UNWIND $links AS row'))).toBe(
      false,
    );
  });

  it('splits large collections into UNWIND batches within the same transaction', async () => {
    const contracts: StoredContract[] = Array.from({ length: 1201 }, (_, index) => ({
      contractId: `http::GET::/bulk-${index}`,
      type: 'http',
      role: 'provider',
      repo: 'bulk-repo',
      symbolUid: `Method:bulk${index}`,
      symbolRef: { filePath: `src/bulk-${index}.ts`, name: `bulk${index}` },
      symbolName: `bulk${index}`,
      confidence: 1,
      meta: { index },
    }));
    const registry: ContractRegistry = {
      version: 1,
      generatedAt: '2026-12-19T10:00:00.000Z',
      repoSnapshots: {},
      missingRepos: [],
      contracts,
      crossLinks: [],
    };

    await replaceGroupAssociation('bulk', registry);

    expect(GROUP_ASSOCIATION_WRITE_BATCH_SIZE).toBe(500);
    expect(executeWrite).toHaveBeenCalledTimes(1);
    const contractCalls = txRun.mock.calls.filter(([cypher]) =>
      cypher.includes('UNWIND $contracts AS row'),
    );
    expect(contractCalls.map(([, params]) => params.contracts.length)).toEqual([500, 500, 201]);
    expect(contractCalls.map(([, params]) => params.contracts[0].ordinal)).toEqual([
      0, 500, 1000,
    ]);
    expect(executeWrite.mock.calls[0][1]).toEqual({
      timeout: GROUP_ASSOCIATION_WRITE_TIMEOUT_MS,
    });
  });

  it('keeps the first duplicate contract by deterministic node id', async () => {
    const first: StoredContract = {
      contractId: 'http::GET::/dup',
      type: 'http',
      role: 'consumer',
      repo: 'repo-a',
      symbolUid: 'Method:first',
      symbolRef: { filePath: 'src/dup.ts', name: 'first' },
      symbolName: 'first',
      confidence: 0.4,
      meta: { version: 1 },
    };
    const duplicate: StoredContract = {
      ...first,
      symbolUid: 'Method:second',
      symbolRef: { filePath: 'src/dup.ts', name: 'second' },
      symbolName: 'second',
      confidence: 0.9,
      meta: { version: 2 },
    };
    const registry: ContractRegistry = {
      version: 1,
      generatedAt: '2026-12-19T10:00:00.000Z',
      repoSnapshots: {},
      missingRepos: [],
      contracts: [first, duplicate],
      crossLinks: [],
    };

    await replaceGroupAssociation('dup-group', registry);

    const contractCall = txRun.mock.calls.find(([cypher]) =>
      cypher.includes('UNWIND $contracts AS row'),
    );
    expect(contractCall?.[1].contracts).toHaveLength(1);
    expect(contractCall?.[1].contracts[0]).toMatchObject({
      id: contractNodeIdFor(first),
      ordinal: 0,
      symbolUid: 'Method:first',
      confidence: 0.4,
      symbolRefJson: JSON.stringify(first.symbolRef),
      metaJson: JSON.stringify(first.meta),
    });
  });

  it('resolves link endpoints with the same three-tier lookup and skips missing endpoints', async () => {
    const contracts: StoredContract[] = [
      {
        contractId: 'http::GET::/tier1',
        type: 'http',
        role: 'consumer',
        repo: 'repo-c',
        symbolUid: 'Method:uidTarget',
        symbolRef: { filePath: 'src/uid.ts', name: 'uidTarget' },
        symbolName: 'uidTarget',
        confidence: 0.9,
        meta: {},
      },
      {
        contractId: 'http::GET::/tier2',
        type: 'http',
        role: 'consumer',
        repo: 'repo-c',
        symbolUid: 'contract-ref-uid',
        symbolRef: { filePath: 'src/ref.ts', name: 'refContractName' },
        symbolName: 'refContractName',
        confidence: 0.9,
        meta: {},
      },
      {
        contractId: 'http::GET::/tier3',
        type: 'http',
        role: 'consumer',
        repo: 'repo-c',
        symbolUid: 'contract-file-uid',
        symbolRef: { filePath: 'src/only.ts', name: 'onlyContract' },
        symbolName: 'onlyContract',
        confidence: 0.9,
        meta: {},
      },
      {
        contractId: 'http::GET::/ambig-1',
        type: 'http',
        role: 'consumer',
        repo: 'repo-c',
        symbolUid: 'contract-ambig-1',
        symbolRef: { filePath: 'src/ambig.ts', name: 'ambigOne' },
        symbolName: 'ambigOne',
        confidence: 0.9,
        meta: {},
      },
      {
        contractId: 'http::GET::/ambig-2',
        type: 'http',
        role: 'consumer',
        repo: 'repo-c',
        symbolUid: 'contract-ambig-2',
        symbolRef: { filePath: 'src/ambig.ts', name: 'ambigTwo' },
        symbolName: 'ambigTwo',
        confidence: 0.9,
        meta: {},
      },
      {
        contractId: 'http::GET::/tier1',
        type: 'http',
        role: 'provider',
        repo: 'repo-p',
        symbolUid: 'Method:providerUid',
        symbolRef: { filePath: 'src/p.ts', name: 'providerTarget' },
        symbolName: 'providerTarget',
        confidence: 0.9,
        meta: {},
      },
      {
        contractId: 'http::GET::/tier2',
        type: 'http',
        role: 'provider',
        repo: 'repo-p',
        symbolUid: 'provider-ref-uid',
        symbolRef: { filePath: 'src/pref.ts', name: 'providerRefName' },
        symbolName: 'providerRefName',
        confidence: 0.9,
        meta: {},
      },
      {
        contractId: 'http::GET::/tier3',
        type: 'http',
        role: 'provider',
        repo: 'repo-p',
        symbolUid: 'provider-file-uid',
        symbolRef: { filePath: 'src/pfile.ts', name: 'providerFile' },
        symbolName: 'providerFile',
        confidence: 0.9,
        meta: {},
      },
    ];
    const makeEndpoint = (
      repo: string,
      symbolUid: string,
      filePath: string,
      name: string,
    ) => ({
      repo,
      service: 'svc',
      symbolUid,
      symbolRef: { filePath, name },
    });
    const registry: ContractRegistry = {
      version: 1,
      generatedAt: '2026-12-19T10:00:00.000Z',
      repoSnapshots: {},
      missingRepos: [],
      contracts,
      crossLinks: [
        {
          from: makeEndpoint('repo-c', 'Method:uidTarget', 'wrong/file.ts', 'wrongName'),
          to: makeEndpoint('repo-p', 'Method:providerUid', 'wrong/provider.ts', 'wrongProvider'),
          type: 'http',
          contractId: 'http::GET::/tier1',
          matchType: 'exact',
          confidence: 0.91,
        },
        {
          from: makeEndpoint('repo-c', '', 'src/ref.ts', 'refContractName'),
          to: makeEndpoint('repo-p', '', 'src/pref.ts', 'providerRefName'),
          type: 'http',
          contractId: 'http::GET::/tier2',
          matchType: 'manifest',
          confidence: 0.82,
        },
        {
          from: makeEndpoint('repo-c', 'unknown-uid', 'src/only.ts', 'otherName'),
          to: makeEndpoint('repo-p', 'unknown-uid', 'src/pfile.ts', 'otherName'),
          type: 'http',
          contractId: 'http::GET::/tier3',
          matchType: 'wildcard',
          confidence: 0.73,
        },
        {
          from: makeEndpoint('repo-missing', 'uid', 'src/x.ts', 'x'),
          to: makeEndpoint('repo-p', 'Method:providerUid', 'src/p.ts', 'providerTarget'),
          type: 'http',
          contractId: 'http::GET::/missing-from',
          matchType: 'exact',
          confidence: 0.5,
        },
        {
          from: makeEndpoint('repo-c', 'Method:uidTarget', 'src/uid.ts', 'uidTarget'),
          to: makeEndpoint('repo-missing', 'uid', 'src/x.ts', 'x'),
          type: 'http',
          contractId: 'http::GET::/missing-to',
          matchType: 'exact',
          confidence: 0.5,
        },
        {
          from: makeEndpoint('repo-c', 'unknown-uid', 'src/ambig.ts', 'unknown'),
          to: makeEndpoint('repo-p', 'Method:providerUid', 'src/p.ts', 'providerTarget'),
          type: 'http',
          contractId: 'http::GET::/ambiguous',
          matchType: 'exact',
          confidence: 0.5,
        },
      ],
    };

    await replaceGroupAssociation('tiers', registry);

    const linkCall = txRun.mock.calls.find(([cypher]) =>
      cypher.includes('UNWIND $links AS row'),
    );
    const links = linkCall?.[1].links ?? [];
    expect(links).toHaveLength(3);
    expect(links.map((link: any) => link.fromId)).toEqual([
      contractNodeIdFor(contracts[0]),
      contractNodeIdFor(contracts[1]),
      contractNodeIdFor(contracts[2]),
    ]);
    expect(links.map((link: any) => link.toId)).toEqual([
      contractNodeIdFor(contracts[5]),
      contractNodeIdFor(contracts[6]),
      contractNodeIdFor(contracts[7]),
    ]);
    expect(links.map((link: any) => link.ordinal)).toEqual([0, 1, 2]);
    expect(links.map((link: any) => link.matchType)).toEqual(['exact', 'manifest', 'wildcard']);
    expect(links.map((link: any) => link.confidence)).toEqual([0.91, 0.82, 0.73]);
  });

  it('writes degraded only when true and keeps optional service fields optional', async () => {
    const consumer: StoredContract = {
      contractId: 'http::GET::/d',
      type: 'http',
      role: 'consumer',
      repo: 'repo-a',
      symbolUid: 'Method:consumer',
      symbolRef: { filePath: 'src/c.ts', name: 'consumer' },
      symbolName: 'consumer',
      confidence: 0.8,
      meta: {},
    };
    const provider: StoredContract = {
      contractId: 'http::GET::/d',
      type: 'http',
      role: 'provider',
      repo: 'repo-b',
      symbolUid: 'Method:provider',
      symbolRef: { filePath: 'src/p.ts', name: 'provider' },
      symbolName: 'provider',
      confidence: 0.8,
      meta: {},
    };
    const baseEndpoint = {
      repo: 'repo-a',
      symbolUid: 'Method:consumer',
      symbolRef: { filePath: 'src/c.ts', name: 'consumer' },
    };
    const registry: ContractRegistry = {
      version: 1,
      generatedAt: '2026-12-19T10:00:00.000Z',
      repoSnapshots: {},
      missingRepos: [],
      contracts: [consumer, provider],
      crossLinks: [
        {
          from: baseEndpoint,
          to: {
            repo: 'repo-b',
            symbolUid: 'Method:provider',
            symbolRef: { filePath: 'src/p.ts', name: 'provider' },
          },
          type: 'http',
          contractId: 'http::GET::/d',
          matchType: 'exact',
          confidence: 0.8,
        },
        {
          from: baseEndpoint,
          to: {
            repo: 'repo-b',
            symbolUid: 'Method:provider',
            symbolRef: { filePath: 'src/p.ts', name: 'provider' },
          },
          type: 'http',
          contractId: 'http::GET::/d::degraded',
          matchType: 'exact',
          confidence: 0.7,
          degraded: true,
          serviceName: 'svc',
        },
      ],
    };

    await replaceGroupAssociation('deg', registry);

    const contractCall = txRun.mock.calls.find(([cypher]) =>
      cypher.includes('UNWIND $contracts AS row'),
    );
    expect('service' in contractCall?.[1].contracts[0]).toBe(false);
    expect('service' in contractCall?.[1].contracts[1]).toBe(false);

    const linkCall = txRun.mock.calls.find(([cypher]) =>
      cypher.includes('UNWIND $links AS row'),
    );
    expect('degraded' in linkCall?.[1].links[0]).toBe(false);
    expect(linkCall?.[1].links[0].serviceName).toBe('');
    expect(linkCall?.[1].links[1].degraded).toBe(true);
    expect(linkCall?.[1].links[1].serviceName).toBe('svc');
  });
});

describe('readGroupAssociation and groupAssociationMeta', () => {
  it('round-trips the full registry including JSON fields and ordinal order', async () => {
    const registry = makeRegistry();
    mockReadForRegistry(registry);

    const result = await readGroupAssociation('shop');

    expect(result).not.toBeNull();
    expect(result).toStrictEqual(registry);
    expect(result?.services).toHaveLength(2);
    expect('service' in (result?.services?.[1] ?? {})).toBe(false);
    expect('source' in (result?.services?.[1] ?? {})).toBe(false);
    expect(result?.contracts[0].symbolRef).toEqual({
      filePath: 'src/orders.ts',
      name: 'getOrders',
    });
    expect(result?.contracts[0].meta).toEqual({
      source: 'http',
      serviceName: 'Web',
      nested: { a: 1 },
    });

    expect(withNeo4jSession).not.toHaveBeenCalled();
    expect(executeReadCypher).toHaveBeenCalledTimes(1);
    const [cypher, params] = executeReadCypher.mock.calls[0];
    expect(cypher).toContain('MATCH (g:Group {groupName: $groupName})');
    expect(cypher).toContain('OPTIONAL MATCH (g)-[:HAS_SNAPSHOT]->');
    expect(cypher).toContain('OPTIONAL MATCH (g)-[:HAS_SERVICE]->');
    expect(cypher).toContain('OPTIONAL MATCH (g)-[:HAS_CONTRACT]->(c:Contract)');
    expect(cypher).toContain('AS snapshotRows');
    expect(cypher).toContain('AS serviceRows');
    expect(cypher).toContain('AS contractRows');
    expect(cypher).toContain('AS linkRows');
    expect(cypher).toContain('consumer.groupName = $groupName');
    expect(cypher).toContain('provider.groupName = $groupName');
    expect(cypher).toContain('$groupName');
    expect(params).toEqual({ groupName: 'shop' });
    expect(cypher).not.toContain('shop');
  });

  it('preserves unreadable/suppressed tri-state and omits empty services', async () => {
    const base = {
      version: 1,
      generatedAt: '2026-12-19T10:00:00.000Z',
      missingRepos: [],
    };

    await replaceGroupAssociation('tri', {
      ...base,
      repoSnapshots: {},
      contracts: [],
      crossLinks: [],
    });
    const groupCall = txRun.mock.calls[1];
    expect(groupCall[1]).toMatchObject({
      hasUnreadableRepos: false,
      unreadableRepos: [],
      hasSuppressedMatchStages: false,
      suppressedMatchStages: [],
    });

    executeReadCypher.mockImplementation(async (cypher: string) =>
      cypher.includes('AS snapshotRows')
        ? [
            {
              ...base,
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

    const unrecorded = await readGroupAssociation('tri');
    expect(unrecorded).not.toBeNull();
    expect('unreadableRepos' in (unrecorded as object)).toBe(false);
    expect('suppressedMatchStages' in (unrecorded as object)).toBe(false);
    expect('services' in (unrecorded as object)).toBe(false);
    expect(unrecorded?.unreadableRepos).toBeUndefined();
    expect(unrecorded?.suppressedMatchStages).toBeUndefined();

    executeReadCypher.mockImplementation(async (cypher: string) =>
      cypher.includes('AS snapshotRows')
        ? [
            {
              ...base,
              hasUnreadableRepos: true,
              unreadableRepos: [],
              hasSuppressedMatchStages: true,
              suppressedMatchStages: [],
              snapshotRows: [],
              serviceRows: [],
              contractRows: [],
              linkRows: [],
            },
          ]
        : [],
    );

    const measuredEmpty = await readGroupAssociation('tri');
    expect(measuredEmpty).not.toBeNull();
    expect(measuredEmpty?.unreadableRepos).toEqual([]);
    expect(measuredEmpty?.suppressedMatchStages).toEqual([]);
    expect('unreadableRepos' in (measuredEmpty as object)).toBe(true);
    expect('suppressedMatchStages' in (measuredEmpty as object)).toBe(true);
  });

  it('round-trips contracts without optional service and returns null for an unsynced group', async () => {
    const contract: StoredContract = {
      contractId: 'lib::widget',
      type: 'lib',
      role: 'provider',
      repo: 'repo-a',
      symbolUid: 'Class:Widget',
      symbolRef: { filePath: 'src/widget.ts', name: 'Widget' },
      symbolName: 'Widget',
      confidence: 1,
      meta: { nested: { list: [1, 2, 3] }, flag: true, text: '中文' },
    };
    const registry: ContractRegistry = {
      version: 3,
      generatedAt: '2026-12-19T10:00:00.000Z',
      repoSnapshots: {},
      missingRepos: [],
      contracts: [contract],
      crossLinks: [],
    };

    await replaceGroupAssociation('minimal', registry);
    const contractCall = txRun.mock.calls.find(([cypher]) =>
      cypher.includes('UNWIND $contracts AS row'),
    );
    expect('service' in contractCall?.[1].contracts[0]).toBe(false);

    executeReadCypher.mockImplementation(async (cypher: string) =>
      cypher.includes('AS snapshotRows')
        ? [
            {
              version: 3,
              generatedAt: registry.generatedAt,
              missingRepos: [],
              hasUnreadableRepos: false,
              unreadableRepos: [],
              hasSuppressedMatchStages: false,
              suppressedMatchStages: [],
              snapshotRows: [],
              serviceRows: [],
              contractRows: [
                {
                  contractId: contract.contractId,
                  type: contract.type,
                  role: contract.role,
                  repo: contract.repo,
                  service: null,
                  symbolUid: contract.symbolUid,
                  filePath: contract.symbolRef.filePath,
                  symbolName: contract.symbolName,
                  symbolRefJson: JSON.stringify(contract.symbolRef),
                  metaJson: JSON.stringify(contract.meta),
                  confidence: contract.confidence,
                  ordinal: 0,
                },
              ],
              linkRows: [],
            },
          ]
        : [],
    );

    const result = await readGroupAssociation('minimal');
    expect(result).toStrictEqual(registry);
    expect('service' in (result?.contracts[0] ?? {})).toBe(false);
    expect(result?.contracts[0].meta).toEqual(contract.meta);

    executeReadCypher.mockReset();
    executeReadCypher.mockResolvedValueOnce([]);
    await expect(readGroupAssociation('ghost')).resolves.toBeNull();
    expect(executeReadCypher).toHaveBeenCalledTimes(1);

    executeReadCypher.mockReset();
    executeReadCypher.mockResolvedValueOnce([]);
    await expect(groupAssociationMeta('ghost')).resolves.toBeNull();
    expect(executeReadCypher).toHaveBeenCalledTimes(1);
  });

  it('builds BridgeMeta-compatible completeness metadata with fixed bridge schema version', async () => {
    const groupRow = {
      version: 99,
      generatedAt: '2026-12-19T10:00:00.000Z',
      missingRepos: ['missing/repo'],
      hasUnreadableRepos: true,
      unreadableRepos: ['bad/repo'],
      hasSuppressedMatchStages: true,
      suppressedMatchStages: ['wildcard'],
    };
    executeReadCypher.mockResolvedValueOnce([groupRow]);

    const meta = await groupAssociationMeta('shop');

    expect(executeReadCypher).toHaveBeenCalledTimes(1);
    expect(executeReadCypher).toHaveBeenCalledWith(
      expect.stringContaining('MATCH (g:Group'),
      { groupName: 'shop' },
    );
    expect(meta).toMatchObject({
      version: BRIDGE_SCHEMA_VERSION,
      generatedAt: groupRow.generatedAt,
      missingRepos: ['missing/repo'],
      unreadableRepos: ['bad/repo'],
      suppressedMatchStages: ['wildcard'],
      pairedWithDatabase: true,
      repoListsUnreadable: false,
    });
    expect(bridgeProvenanceUnknown(meta!)).toBe(false);
    expect(
      crossRepoCompleteness({
        unreadableRepos: meta?.unreadableRepos,
        missingRepos: meta?.missingRepos,
        suppressedMatchStages: meta?.suppressedMatchStages,
        provenanceUnknown: bridgeProvenanceUnknown(meta!),
        inScope: () => true,
      }),
    ).toEqual({
      truncated: true,
      truncationReason: 'incomplete-sync',
      riskEpistemic: 'lower-bound',
      incompleteRepos: ['bad/repo', 'missing/repo'],
    });

    executeReadCypher.mockReset();
    executeReadCypher.mockResolvedValueOnce([
      {
        version: 1,
        generatedAt: groupRow.generatedAt,
        missingRepos: [],
        hasUnreadableRepos: false,
        unreadableRepos: [],
        hasSuppressedMatchStages: false,
        suppressedMatchStages: [],
      },
    ]);
    const cleanMeta = await groupAssociationMeta('shop');
    expect(cleanMeta).toBeDefined();
    expect('unreadableRepos' in (cleanMeta as object)).toBe(false);
    expect('suppressedMatchStages' in (cleanMeta as object)).toBe(false);
    expect(cleanMeta?.version).toBe(BRIDGE_SCHEMA_VERSION);
    expect(cleanMeta?.pairedWithDatabase).toBe(true);
    expect(cleanMeta?.repoListsUnreadable).toBe(false);
  });
});

describe('openGroupAssociationSnapshot memory projection', () => {
  const makeSnapshotRow = (overrides: Record<string, any> = {}): Record<string, any> => {
    const link = (patch: Record<string, any> = {}): Record<string, any> => ({
      consumerRepo: 'app/web',
      consumerRole: 'consumer',
      consumerSymbolUid: 'Method:c1',
      consumerFilePath: 'src/c1.ts',
      consumerType: 'http',
      providerRepo: 'app/api',
      providerRole: 'provider',
      providerSymbolUid: 'Method:p1',
      providerFilePath: 'src/p1.ts',
      providerSymbolName: 'p1',
      providerType: 'http',
      matchType: 'exact',
      confidence: 0.8,
      contractId: 'c::a',
      serviceName: 'api',
      ...patch,
    });
    return {
      version: 2,
      generatedAt: '2026-12-19T10:00:00.000Z',
      missingRepos: ['app/missing'],
      hasUnreadableRepos: true,
      unreadableRepos: ['app/bad'],
      hasSuppressedMatchStages: true,
      suppressedMatchStages: ['wildcard'],
      snapshotLinks: [
        link(),
        link({ confidence: 0.9, contractId: 'c::b' }),
        link({ confidence: 0.9, contractId: 'c::a2' }),
        link({
          providerRepo: 'app/other',
          providerSymbolUid: 'Method:p3',
          providerFilePath: 'src/p3.ts',
          providerSymbolName: 'p3',
          confidence: 0.95,
          contractId: 'c::c',
          serviceName: 'other',
        }),
        link({
          consumerRole: 'provider',
          providerSymbolUid: 'Method:p2',
          providerFilePath: 'src/p2.ts',
          providerSymbolName: 'p2',
          confidence: 0.99,
          contractId: 'c::e',
        }),
        link({
          consumerSymbolUid: 'Method:c2',
          consumerFilePath: 'src/c2.ts',
          providerSymbolUid: 'Method:p4',
          providerFilePath: 'src/p4.ts',
          providerSymbolName: 'p4',
          providerRole: 'consumer',
          confidence: 0.99,
          contractId: 'c::f',
        }),
      ],
      ...overrides,
    };
  };

  it('单条查询读取并保留方向/角色过滤、排序、limit 与幂等 close', async () => {
    executeReadCypher.mockResolvedValueOnce([makeSnapshotRow()]);

    const snapshot = await openGroupAssociationSnapshot('shop');
    if (!snapshot) throw new Error('expected snapshot');

    expect(executeReadCypher).toHaveBeenCalledTimes(1);
    const [cypher, params] = executeReadCypher.mock.calls[0];
    expect(cypher).toContain('MATCH (g:Group {groupName: $groupName})');
    expect(cypher).toContain('ContractLink');
    expect(cypher).toContain('AS snapshotLinks');
    expect(cypher).toContain('consumer.groupName = $groupName');
    expect(cypher).toContain('provider.groupName = $groupName');
    expect(cypher).not.toContain('shop');
    expect(params).toEqual({ groupName: 'shop' });
    expect(snapshot.meta).toMatchObject({
      version: BRIDGE_SCHEMA_VERSION,
      generatedAt: '2026-12-19T10:00:00.000Z',
      missingRepos: ['app/missing'],
      unreadableRepos: ['app/bad'],
      suppressedMatchStages: ['wildcard'],
      pairedWithDatabase: true,
      repoListsUnreadable: false,
    });

    const downstream = await snapshot.queryNeighbors({
      localRepo: 'app/web',
      uids: ['Method:c1', 'Method:c2'],
      direction: 'downstream',
    });
    expect(downstream.map((row) => row.contractId)).toEqual([
      'c::f',
      'c::c',
      'c::a2',
      'c::b',
      'c::a',
    ]);
    expect(downstream[0]).toMatchObject({
      neighborRepo: 'app/api',
      neighborUid: 'Method:p4',
      neighborFilePath: 'src/p4.ts',
      contractType: 'http',
      serviceName: 'api',
    });

    const downstreamC1 = await snapshot.queryNeighbors({
      localRepo: 'app/web',
      uids: ['Method:c1'],
      direction: 'downstream',
    });
    expect(downstreamC1.map((row) => row.contractId)).toEqual([
      'c::c',
      'c::a2',
      'c::b',
      'c::a',
    ]);
    expect(downstreamC1.map((row) => row.neighborUid)).toEqual([
      'Method:p3',
      'Method:p1',
      'Method:p1',
      'Method:p1',
    ]);
    expect(downstreamC1[0]).toMatchObject({ neighborRepo: 'app/other', serviceName: 'other' });

    const upstream = await snapshot.queryNeighbors({
      localRepo: 'app/api',
      uids: ['Method:p1', 'Method:p2', 'Method:p4'],
      direction: 'upstream',
    });
    expect(upstream.map((row) => row.contractId)).toEqual([
      'c::e',
      'c::a2',
      'c::b',
      'c::a',
    ]);
    expect(upstream.map((row) => row.neighborUid)).toEqual([
      'Method:c1',
      'Method:c1',
      'Method:c1',
      'Method:c1',
    ]);

    const crossings = await snapshot.queryCrossings('app/web', 3);
    expect(crossings.map((row) => row.contractId)).toEqual(['c::c', 'c::a2', 'c::b']);
    expect(crossings[0]).toMatchObject({
      consumerUid: 'Method:c1',
      providerUid: 'Method:p3',
      consumerFile: 'src/c1.ts',
      providerFile: 'src/p3.ts',
      providerRepo: 'app/other',
      providerName: 'p3',
      contractType: 'http',
      serviceName: 'other',
    });
    const allCrossings = await snapshot.queryCrossings('app/web', 10);
    expect(allCrossings.map((row) => row.contractId)).toEqual([
      'c::c',
      'c::a2',
      'c::b',
      'c::a',
    ]);
    await expect(
      snapshot.queryNeighbors({
        localRepo: 'app/web',
        uids: [],
        direction: 'downstream',
      }),
    ).resolves.toEqual([]);
    await expect(
      snapshot.queryNeighbors({
        localRepo: 'app/web',
        uids: ['Method:c1'],
        direction: 'sideways' as any,
      }),
    ).rejects.toThrow(/direction/);
    await expect(snapshot.queryCrossings('   ', 10)).rejects.toThrow(/fromRepo/);
    await expect(snapshot.queryCrossings('app/web', 0)).rejects.toThrow(/limit/);

    expect(executeReadCypher).toHaveBeenCalledTimes(1);
    await snapshot.close();
    await snapshot.close();
    expect(executeReadCypher).toHaveBeenCalledTimes(1);

    executeReadCypher.mockReset();
    executeReadCypher.mockResolvedValueOnce([]);
    await expect(openGroupAssociationSnapshot('ghost')).resolves.toBeNull();
    expect(executeReadCypher).toHaveBeenCalledTimes(1);
  });
});

describe('association cross-repo query helpers', () => {
  const neighborAliases = [
    'neighborRepo',
    'neighborUid',
    'neighborFilePath',
    'matchType',
    'confidence',
    'contractId',
    'contractType',
    'serviceName',
  ];
  const crossingAliases = [
    'consumerUid',
    'providerUid',
    'consumerFile',
    'providerFile',
    'providerRepo',
    'providerName',
    'matchType',
    'confidence',
    'contractId',
    'contractType',
    'serviceName',
  ];

  it('returns no neighbor rows without querying for empty uids', async () => {
    const result = await queryAssociationNeighborRows('shop', {
      localRepo: 'app/web',
      uids: [],
      direction: 'upstream',
    });

    expect(result).toEqual([]);
    expect(executeReadCypher).not.toHaveBeenCalled();
  });

  it('queries upstream and downstream neighbor rows with group scoping and bridge columns', async () => {
    const upstreamRows = [
      {
        neighborRepo: 'app/web',
        neighborUid: 'Method:getOrders',
        neighborFilePath: 'src/orders.ts',
        matchType: 'exact',
        confidence: 0.9,
        contractId: 'http::GET::/orders',
        contractType: 'http',
        serviceName: 'api',
      },
    ];
    executeReadCypher.mockResolvedValueOnce(upstreamRows);

    const upstream = await queryAssociationNeighborRows('shop', {
      localRepo: 'app/api',
      uids: ['Method:listOrders'],
      direction: 'upstream',
    });

    expect(upstream).toEqual(upstreamRows);
    expect(executeReadCypher).toHaveBeenCalledTimes(1);
    const [upstreamCypher, upstreamParams] = executeReadCypher.mock.calls[0];
    expect(upstreamCypher).toContain('MATCH (consumer:Contract)-[l:ContractLink]->(provider:Contract)');
    expect(upstreamCypher).toContain('consumer.groupName = $groupName');
    expect(upstreamCypher).toContain('provider.groupName = $groupName');
    expect(upstreamCypher).toContain('provider.repo = $localRepo');
    expect(upstreamCypher).toContain('provider.symbolUid IN $uids');
    expect(upstreamCypher).toContain("provider.role = 'provider'");
    for (const alias of neighborAliases) {
      expect(upstreamCypher).toContain(`AS ${alias}`);
    }
    expect(upstreamParams).toEqual({
      groupName: 'shop',
      localRepo: 'app/api',
      uids: ['Method:listOrders'],
    });
    expect(upstreamCypher).not.toContain('shop');
    expect(upstreamCypher).not.toContain('app/api');
    expect(upstreamCypher).not.toContain('Method:listOrders');

    const downstreamRows = [
      {
        neighborRepo: 'app/api',
        neighborUid: 'Method:listOrders',
        neighborFilePath: 'src/routes.ts',
        matchType: 'exact',
        confidence: 0.9,
        contractId: 'http::GET::/orders',
        contractType: 'http',
        serviceName: 'api',
      },
    ];
    executeReadCypher.mockResolvedValueOnce(downstreamRows);

    const downstream = await queryAssociationNeighborRows('shop', {
      localRepo: 'app/web',
      uids: ['Method:getOrders'],
      direction: 'downstream',
    });

    expect(downstream).toEqual(downstreamRows);
    const [downstreamCypher, downstreamParams] = executeReadCypher.mock.calls[1];
    expect(downstreamCypher).toContain('consumer.groupName = $groupName');
    expect(downstreamCypher).toContain('provider.groupName = $groupName');
    expect(downstreamCypher).toContain('consumer.repo = $localRepo');
    expect(downstreamCypher).toContain('consumer.symbolUid IN $uids');
    expect(downstreamCypher).toContain("consumer.role = 'consumer'");
    for (const alias of neighborAliases) {
      expect(downstreamCypher).toContain(`AS ${alias}`);
    }
    expect(downstreamParams).toEqual({
      groupName: 'shop',
      localRepo: 'app/web',
      uids: ['Method:getOrders'],
    });
  });

  it('queries crossings from a repo with bridge columns, ordering, limit and group scoping', async () => {
    const rows = [
      {
        consumerUid: 'Method:getOrders',
        providerUid: 'Method:listOrders',
        consumerFile: 'src/orders.ts',
        providerFile: 'src/routes.ts',
        providerRepo: 'app/api',
        providerName: 'listOrders',
        matchType: 'exact',
        confidence: 0.9,
        contractId: 'http::GET::/orders',
        contractType: 'http',
        serviceName: 'api',
      },
    ];
    executeReadCypher.mockResolvedValueOnce(rows);

    const result = await queryAssociationCrossingsFrom('shop', 'app/web', 51);

    expect(result).toEqual(rows);
    expect(executeReadCypher).toHaveBeenCalledTimes(1);
    const [cypher, params] = executeReadCypher.mock.calls[0];
    expect(cypher).toContain(
      'MATCH (consumer:Contract)-[l:ContractLink]->(provider:Contract)',
    );
    expect(cypher).toContain('consumer.groupName = $groupName');
    expect(cypher).toContain('provider.groupName = $groupName');
    expect(cypher).toContain('consumer.repo = $fromRepo');
    expect(cypher).toContain("consumer.role = 'consumer'");
    expect(cypher).toContain("provider.role = 'provider'");
    for (const alias of crossingAliases) {
      expect(cypher).toContain(`AS ${alias}`);
    }
    expect(cypher).toContain(
      'ORDER BY l.confidence DESC, contractId, consumerUid, providerUid',
    );
    expect(cypher).toContain('LIMIT $limit');
    expect(params.groupName).toBe('shop');
    expect(params.fromRepo).toBe('app/web');
    expect(params.limit.toNumber()).toBe(51);
    expect(cypher).not.toContain('shop');
    expect(cypher).not.toContain('app/web');
  });

  it('returns readable empty results for an unsynced group query', async () => {
    executeReadCypher.mockResolvedValueOnce([]);
    executeReadCypher.mockResolvedValueOnce([]);

    await expect(
      queryAssociationNeighborRows('ghost', {
        localRepo: 'app/web',
        uids: ['Method:x'],
        direction: 'downstream',
      }),
    ).resolves.toEqual([]);
    await expect(queryAssociationCrossingsFrom('ghost', 'app/web', 10)).resolves.toEqual([]);
    expect(executeReadCypher).toHaveBeenCalledTimes(2);
  });
});

describe('errors and input validation', () => {
  it('formats the unsynced group error', () => {
    expect(NO_GROUP_ASSOCIATION_ERROR('shop')).toBe(
      'No Neo4j group association for group "shop". Run group_sync first.',
    );
  });

  it('rejects empty group names and invalid query inputs before touching Neo4j', async () => {
    await expect(readGroupAssociation('')).rejects.toThrow(/groupName/);
    await expect(groupAssociationMeta('   ')).rejects.toThrow(/groupName/);
    await expect(replaceGroupAssociation('', makeRegistry())).rejects.toThrow(/groupName/);
    await expect(
      queryAssociationNeighborRows('', {
        localRepo: 'app/web',
        uids: ['Method:x'],
        direction: 'upstream',
      }),
    ).rejects.toThrow(/groupName/);
    await expect(
      queryAssociationNeighborRows('shop', {
        localRepo: 'app/web',
        uids: ['Method:x'],
        direction: 'sideways' as any,
      }),
    ).rejects.toThrow(/direction/);
    await expect(queryAssociationCrossingsFrom('shop', '', 10)).rejects.toThrow(/fromRepo/);
    await expect(queryAssociationCrossingsFrom('shop', 'app/web', 0)).rejects.toThrow(/limit/);
    await expect(queryAssociationCrossingsFrom('shop', 'app/web', -1)).rejects.toThrow(/limit/);

    expect(executeReadCypher).not.toHaveBeenCalled();
    expect(withNeo4jSession).not.toHaveBeenCalled();
    expect(txRun).not.toHaveBeenCalled();
  });

  it('wraps Neo4j failures with group context and redacts credentials', async () => {
    process.env.GITNEXUS_NEO4J_PASSWORD = 'env-top-secret';
    const failure = new Error(
      'auth failed bolt://neo4j:env-top-secret@localhost:7687 Authorization: Bearer token-abc-123 password=env-top-secret',
    );
    executeReadCypher.mockRejectedValue(failure);

    const operations: Array<() => Promise<unknown>> = [
      () => readGroupAssociation('secure-group'),
      () => groupAssociationMeta('secure-group'),
      () =>
        queryAssociationNeighborRows('secure-group', {
          localRepo: 'app/web',
          uids: ['Method:x'],
          direction: 'upstream',
        }),
      () => queryAssociationCrossingsFrom('secure-group', 'app/web', 10),
    ];

    for (const operation of operations) {
      const error = (await operation().catch((err) => err)) as Error;
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('secure-group');
      expect(error.message).toContain('Neo4j group association');
      expect(error.message).not.toContain('env-top-secret');
      expect(error.message).not.toContain('token-abc-123');
      expect(error.message).not.toContain('Bearer token');
    }

    txRun.mockReset();
    txRun.mockRejectedValue(failure);
    const writeError = await replaceGroupAssociation('secure-group', makeRegistry()).catch(
      (err) => err,
    );
    expect(writeError).toBeInstanceOf(Error);
    expect(writeError.message).toContain('secure-group');
    expect(writeError.message).not.toContain('env-top-secret');
    expect(writeError.message).not.toContain('token-abc-123');
  });

  it('redacts credentials when schema setup fails', async () => {
    process.env.GITNEXUS_NEO4J_PASSWORD = 'schema-secret';
    txRun.mockReset();
    txRun.mockRejectedValue(
      new Error('schema failed bolt://neo4j:schema-secret@localhost:7687 token=schema-token'),
    );

    const error = await ensureGroupAssociationSchema().catch((err) => err);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('schema');
    expect(error.message).not.toContain('schema-secret');
    expect(error.message).not.toContain('schema-token');
  });
});
