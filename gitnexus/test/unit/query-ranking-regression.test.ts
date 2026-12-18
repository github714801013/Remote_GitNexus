import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const executeReadCypherMock = vi.fn();
const executeParameterizedMock = vi.fn();
const loadMetaMock = vi.fn();
const backendState = vi.hoisted(() => ({ neo4jEnabled: false }));

vi.mock('@ladybugdb/core', () => ({
  default: {},
}));

vi.mock('../../src/core/lbug/pool-adapter.js', () => ({
  initLbug: vi.fn(),
  executeQuery: vi.fn(),
  executeParameterized: (...args: any[]) => executeParameterizedMock(...args),
  ensureVectorExtension: vi.fn(),
  closeLbug: vi.fn(),
  isLbugReady: vi.fn(() => true),
  statDbIdentity: vi.fn(),
  dbIdentityChanged: vi.fn(),
  getLbugDbIdentity: vi.fn(),
  pinRepo: vi.fn(() => () => {}),
}));

vi.mock('../../src/core/neo4j/config.js', () => ({
  isNeo4jBackendEnabled: () => backendState.neo4jEnabled,
}));

vi.mock('../../src/core/neo4j/read-adapter.js', () => ({
  executeReadCypher: (...args: any[]) => executeReadCypherMock(...args),
}));

vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/repo-manager.js')>();
  return {
    ...actual,
    loadMeta: (...args: any[]) => loadMetaMock(...args),
  };
});

vi.mock('../../src/core/search/zoekt-client.js', () => ({
  loadZoektConfig: () => ({ enabled: false, endpoints: [] }),
  ZoektClient: class {
    async search() {
      return { matches: [], stats: { matchCount: 0, durationMs: 0 } };
    }
  },
}));

import { LocalBackend } from '../../src/mcp/local/local-backend.js';

const NOW = Date.UTC(2026, 5, 1, 0, 0, 0);
const DAY = 86_400_000;
const RRF_K = 60;

const repo = {
  id: 'repo1',
  name: 'Repo One',
  repoPath: '/tmp/repo',
  storagePath: '/tmp/repo/.gitnexus',
  lbugPath: '/tmp/repo/.gitnexus/lbug',
  indexedAt: '2026-06-01T00:00:00Z',
  lastCommit: 'abc',
  stats: {},
} as any;

const symbol = (id: string, filePath: string) => ({
  nodeId: id,
  name: id.split(':').pop(),
  type: 'Function',
  filePath,
  startLine: 1,
  endLine: 2,
});

const oldSymbol = symbol('Function:src/old.ts:oldSymbol', 'src/old.ts');
const newSymbol = symbol('Function:src/new.ts:newSymbol', 'src/new.ts');

const procRow = (nodeId: string, pid: string) => ({
  nodeId,
  pid,
  label: `label-${pid}`,
  heuristicLabel: `summary-${pid}`,
  processType: 'intra_community',
  stepCount: 1,
  step: 1,
  entryPointId: '',
});

const createBackend = (bm25Results: any[], semanticResults: any[] = []) => {
  const backend = new LocalBackend();
  const internals = backend as any;
  internals.repos.set(repo.id, repo);
  internals.ensureInitialized = vi.fn().mockResolvedValue(undefined);
  internals.bm25Search = vi.fn().mockResolvedValue({ results: bm25Results, ftsUsed: true });
  internals.semanticSearch = vi.fn().mockResolvedValue(semanticResults);
  return internals;
};

const wireNeo4jReads = (options: {
  fileTimes?: any[];
  fileTimesError?: Error;
  processRows?: any[];
  memberRows?: any[];
}) => {
  executeReadCypherMock.mockImplementation(async (cypher: string) => {
    if (cypher.includes('lastCommitAt')) {
      if (options.fileTimesError) throw options.fileTimesError;
      return options.fileTimes ?? [];
    }
    if (cypher.includes('STEP_IN_PROCESS')) return options.processRows ?? [];
    if (cypher.includes('MEMBER_OF')) return options.memberRows ?? [];
    return [];
  });
};

const wireLbugReads = (options: {
  fileTimes?: any[];
  fileTimesError?: Error;
  processRows?: any[];
  memberRows?: any[];
}) => {
  executeParameterizedMock.mockImplementation(async (_path: string, cypher: string) => {
    if (cypher.includes('lastCommitAt')) {
      if (options.fileTimesError) throw options.fileTimesError;
      return options.fileTimes ?? [];
    }
    if (cypher.includes('STEP_IN_PROCESS')) return options.processRows ?? [];
    if (cypher.includes('MEMBER_OF')) return options.memberRows ?? [];
    return [];
  });
};

const expectedFactor = (ageDays: number): number => 0.25 * 0.5 ** (ageDays / 90);
const adjustedBaseScore = (rank: number, ageDays: number): number =>
  (1 / (RRF_K + rank + 1)) * (1 + expectedFactor(ageDays));

describe('query ranking with code recency weight', () => {
  let nowSpy: { mockRestore: () => void };

  beforeEach(() => {
    vi.clearAllMocks();
    backendState.neo4jEnabled = false;
    loadMetaMock.mockResolvedValue(null);
    nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  afterEach(() => {
    nowSpy.mockRestore();
  });

  it('Neo4j: 批量读取候选文件时间，按时间权重排序 merged 并进入 process priority', async () => {
    backendState.neo4jEnabled = true;
    const internals = createBackend([oldSymbol, newSymbol]);
    wireNeo4jReads({
      fileTimes: [
        { filePath: 'src/old.ts', lastCommitAt: NOW - 365 * DAY },
        { filePath: 'src/new.ts', lastCommitAt: NOW - 1 * DAY },
      ],
      processRows: [
        procRow(oldSymbol.nodeId, 'proc-old'),
        procRow(newSymbol.nodeId, 'proc-new'),
      ],
      memberRows: [{ nodeId: newSymbol.nodeId, cohesion: 0.5, module: 'm' }],
    });

    const result = await internals.query(repo, { query: 'handler', limit: 5 });

    expect(result.error).toBeUndefined();
    const timeCall = executeReadCypherMock.mock.calls.find(([cypher]) =>
      cypher.includes('lastCommitAt'),
    );
    expect(timeCall).toBeDefined();
    expect(timeCall![0]).toContain('UNWIND $filePaths AS p');
    expect(timeCall![0]).toContain('MATCH (f:File {repoId: $repoId, filePath: p})');
    expect(timeCall![0]).toContain('RETURN p AS filePath, f.lastCommitAt AS lastCommitAt');
    expect(timeCall![1]).toEqual({
      repoId: repo.name,
      filePaths: expect.arrayContaining(['src/old.ts', 'src/new.ts']),
    });
    expect(timeCall![1].filePaths).toHaveLength(2);

    expect(result.processes.map((p: any) => p.id)).toEqual(['proc-new', 'proc-old']);
    expect(result.process_symbols.map((s: any) => s.id)).toEqual([
      newSymbol.nodeId,
      oldSymbol.nodeId,
    ]);

    const expectedNewPriority = adjustedBaseScore(1, 1) + 0.5 * 0.1;
    const expectedOldPriority = adjustedBaseScore(0, 365);
    expect(result.processes[0].priority).toBeCloseTo(expectedNewPriority, 3);
    expect(result.processes[1].priority).toBeCloseTo(expectedOldPriority, 3);
    expect(result.processes[0].priority).toBeGreaterThan(result.processes[1].priority);
  });

  it('Neo4j: 文件时间查询失败时全部按中性处理，排序保持改造前顺序', async () => {
    backendState.neo4jEnabled = true;
    const internals = createBackend([oldSymbol, newSymbol]);
    wireNeo4jReads({
      fileTimesError: new Error('timeout reading File.lastCommitAt'),
      processRows: [
        procRow(oldSymbol.nodeId, 'proc-old'),
        procRow(newSymbol.nodeId, 'proc-new'),
      ],
    });

    const result = await internals.query(repo, { query: 'handler', limit: 5 });

    expect(result.error).toBeUndefined();
    expect(result.processes.map((p: any) => p.id)).toEqual(['proc-old', 'proc-new']);
    expect(result.process_symbols.map((s: any) => s.id)).toEqual([
      oldSymbol.nodeId,
      newSymbol.nodeId,
    ]);
    expect(result.processes[0].priority).toBeCloseTo(1 / (RRF_K + 1), 3);
    expect(result.processes[1].priority).toBeCloseTo(1 / (RRF_K + 2), 3);
    expect(result.partial).toBeUndefined();
  });

  it('Neo4j: 旧索引缺少 lastCommitAt 字段时因子为 0，排序与改造前一致', async () => {
    backendState.neo4jEnabled = true;
    const internals = createBackend([oldSymbol, newSymbol]);
    wireNeo4jReads({
      fileTimes: [
        { filePath: 'src/old.ts' },
        { filePath: 'src/new.ts', lastCommitAt: null },
      ],
      processRows: [
        procRow(oldSymbol.nodeId, 'proc-old'),
        procRow(newSymbol.nodeId, 'proc-new'),
      ],
    });

    const result = await internals.query(repo, { query: 'handler', limit: 5 });

    expect(result.processes.map((p: any) => p.id)).toEqual(['proc-old', 'proc-new']);
    expect(result.processes[0].priority).toBeCloseTo(1 / (RRF_K + 1), 3);
    expect(result.processes[1].priority).toBeCloseTo(1 / (RRF_K + 2), 3);
  });

  it('Neo4j: 无 nodeId 的文件级结果不受时间权重影响，字段与相对顺序不变', async () => {
    backendState.neo4jEnabled = true;
    const internals = createBackend([
      { name: 'old-file', type: 'File', filePath: 'src/old-file.ts' },
      { name: 'new-file', type: 'File', filePath: 'src/new-file.ts' },
    ]);
    wireNeo4jReads({ fileTimes: [] });

    const result = await internals.query(repo, { query: 'handler', limit: 5 });

    expect(result.error).toBeUndefined();
    const timeCalls = executeReadCypherMock.mock.calls.filter(([cypher]) =>
      cypher.includes('lastCommitAt'),
    );
    expect(timeCalls).toHaveLength(0);
    expect(result.definitions).toEqual([
      { name: 'old-file', type: 'File', filePath: 'src/old-file.ts' },
      { name: 'new-file', type: 'File', filePath: 'src/new-file.ts' },
    ]);
  });

  it('LadybugDB: 通过 executeParameterized 批量读取时间并应用权重', async () => {
    backendState.neo4jEnabled = false;
    const internals = createBackend([oldSymbol, newSymbol]);
    wireLbugReads({
      fileTimes: [
        { filePath: 'src/old.ts', lastCommitAt: NOW - 365 * DAY },
        { filePath: 'src/new.ts', lastCommitAt: NOW - 1 * DAY },
      ],
      processRows: [
        procRow(oldSymbol.nodeId, 'proc-old'),
        procRow(newSymbol.nodeId, 'proc-new'),
      ],
    });

    const result = await internals.query(repo, { query: 'handler', limit: 5 });

    expect(result.error).toBeUndefined();
    expect(executeReadCypherMock).not.toHaveBeenCalled();
    const timeCall = executeParameterizedMock.mock.calls.find(([, cypher]) =>
      cypher.includes('lastCommitAt'),
    );
    expect(timeCall).toBeDefined();
    expect(timeCall![0]).toBe(repo.lbugPath);
    expect(timeCall![1]).toContain('lastCommitAt');
    expect(timeCall![2]).toEqual({
      filePaths: expect.arrayContaining(['src/old.ts', 'src/new.ts']),
    });
    expect(result.processes.map((p: any) => p.id)).toEqual(['proc-new', 'proc-old']);
    expect(result.processes[0].priority).toBeCloseTo(adjustedBaseScore(1, 1), 3);
    expect(result.processes[1].priority).toBeCloseTo(adjustedBaseScore(0, 365), 3);
  });

  it('LadybugDB: 旧表无 lastCommitAt 列时 catch 后中性降级，不影响查询结果', async () => {
    backendState.neo4jEnabled = false;
    const internals = createBackend([oldSymbol, newSymbol]);
    wireLbugReads({
      fileTimesError: new Error("Binder exception: Cannot find property lastCommitAt for f."),
      processRows: [
        procRow(oldSymbol.nodeId, 'proc-old'),
        procRow(newSymbol.nodeId, 'proc-new'),
      ],
    });

    const result = await internals.query(repo, { query: 'handler', limit: 5 });

    expect(result.error).toBeUndefined();
    expect(result.partial).toBeUndefined();
    expect(result.processes.map((p: any) => p.id)).toEqual(['proc-old', 'proc-new']);
    expect(result.process_symbols.map((s: any) => s.id)).toEqual([
      oldSymbol.nodeId,
      newSymbol.nodeId,
    ]);
  });

  it('旧索引（无时间字段）下 definitions 排序与既有 RRF 排序一致', async () => {
    backendState.neo4jEnabled = true;
    const internals = createBackend([oldSymbol, newSymbol]);
    wireNeo4jReads({
      fileTimes: [],
      processRows: [],
    });

    const result = await internals.query(repo, { query: 'handler', limit: 5 });

    expect(result.definitions.map((d: any) => d.id)).toEqual([
      oldSymbol.nodeId,
      newSymbol.nodeId,
    ]);
  });
});
