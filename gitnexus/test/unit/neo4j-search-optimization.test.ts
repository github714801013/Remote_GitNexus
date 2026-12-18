import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FTS_INDEXES } from '../../src/core/search/fts-schema.js';

const executeReadCypherMock = vi.fn();

vi.mock('@ladybugdb/core', () => ({
  default: {},
}));

vi.mock('../../src/core/lbug/pool-adapter.js', () => ({
  initLbug: vi.fn(),
  executeQuery: vi.fn(),
  executeParameterized: vi.fn(),
  closeLbug: vi.fn(),
  isLbugReady: vi.fn().mockReturnValue(true),
  silenceStdout: vi.fn(),
  restoreStdout: vi.fn(),
  realStderrWrite: vi.fn(),
}));

vi.mock('../../src/core/neo4j/config.js', () => ({
  isNeo4jBackendEnabled: () => true,
}));

vi.mock('../../src/core/neo4j/read-adapter.js', () => ({
  executeReadCypher: (...args: any[]) => executeReadCypherMock(...args),
}));

vi.mock('../../src/core/search/bm25-index.js', () => ({
  searchFTSFromLbug: vi.fn(async () => {
    throw new Error('Neo4j BM25 test unexpectedly used LadybugDB FTS');
  }),
}));

import { LocalBackend } from '../../src/mcp/local/local-backend.js';

const makeRepo = (name = 'repo-target') => ({
  id: name,
  name,
  repoPath: `D:\\${name}`,
  storagePath: `D:\\${name}\\.gitnexus`,
  lbugPath: `D:\\${name}\\.gitnexus\\lbug`,
  indexedAt: 'now',
  lastCommit: 'c',
  stats: {},
});

const makeRow = (id: string, score: number, overrides: Record<string, any> = {}) => ({
  id,
  name: id.split(':').pop(),
  type: 'Function',
  filePath: 'src/order.ts',
  startLine: 10,
  endLine: 20,
  score,
  ...overrides,
});

const bm25 = (backend: any, repo: any, query: string, limit: number) =>
  backend.bm25Search(repo, query, limit);

describe('Neo4j 批量 BM25 检索优化', () => {
  beforeEach(() => {
    executeReadCypherMock.mockReset();
  });

  it('单次只读往返合并全部 FTS_INDEXES 并在查询内按 repoId 过滤', async () => {
    executeReadCypherMock.mockResolvedValue([makeRow('Function:src/order.ts:approve', 7.5)]);
    const backend = new LocalBackend();

    const result = await bm25(backend, makeRepo('repo-target'), 'order/approval', 10);

    expect(executeReadCypherMock).toHaveBeenCalledTimes(1);
    const [cypher, params] = executeReadCypherMock.mock.calls[0];
    expect(cypher.match(/db\.index\.fulltext\.queryNodes/g) ?? []).toHaveLength(FTS_INDEXES.length);
    for (const { indexName } of FTS_INDEXES) {
      expect(cypher).toContain(
        `db.index.fulltext.queryNodes('${indexName}', $query, {limit: $perIndexLimit})`,
      );
    }
    expect(cypher).toContain('UNION ALL');
    expect(cypher.match(/WHERE node\.repoId = \$repoId/g) ?? []).toHaveLength(FTS_INDEXES.length);
    expect(params).toEqual({
      repoId: 'repo-target',
      query: 'order\\/approval',
      perIndexLimit: 200,
    });
    expect(result).toEqual({
      ftsUsed: true,
      results: [
        {
          nodeId: 'Function:src/order.ts:approve',
          name: 'approve',
          type: 'Function',
          filePath: 'src/order.ts',
          startLine: 10,
          endLine: 20,
          bm25Score: 7.5,
        },
      ],
    });
  });

  it('直接调用适配器时返回旧行字段形状并按 score 降序截断到 limit', async () => {
    executeReadCypherMock.mockResolvedValue([
      makeRow('Function:low', 1),
      makeRow('Function:high', 7),
    ]);
    const { bm25SearchNeo4j } = await import('../../src/core/neo4j/search-adapter.js');

    const rows = await bm25SearchNeo4j('repo-target', 'order/approval', 1);

    expect(executeReadCypherMock).toHaveBeenCalledTimes(1);
    expect(executeReadCypherMock.mock.calls[0][1]).toEqual({
      repoId: 'repo-target',
      query: 'order\\/approval',
      perIndexLimit: 200,
    });
    expect(rows).toEqual([
      {
        id: 'Function:high',
        name: 'high',
        type: 'Function',
        filePath: 'src/order.ts',
        startLine: 10,
        endLine: 20,
        score: 7,
      },
    ]);
  });

  it('合并结果按 score 降序排序并只保留 limit 条', async () => {
    executeReadCypherMock.mockResolvedValue([
      makeRow('Function:a', 1),
      makeRow('Method:b', 9),
      makeRow('Class:c', 5),
    ]);
    const backend = new LocalBackend();

    const result = await bm25(backend, makeRepo(), 'handler', 2);

    expect(result.results.map((row: any) => [row.nodeId, row.bm25Score])).toEqual([
      ['Method:b', 9],
      ['Class:c', 5],
    ]);
  });

  it.each([
    [1, 200],
    [10, 200],
    [11, 220],
    [100, 2000],
  ])('limit=%i 时 perIndexLimit=%i', async (limit, expectedPerIndexLimit) => {
    executeReadCypherMock.mockResolvedValue([]);
    const backend = new LocalBackend();

    await bm25(backend, makeRepo(), 'handler', limit);

    expect(executeReadCypherMock).toHaveBeenCalledTimes(1);
    expect(executeReadCypherMock.mock.calls[0][1].perIndexLimit).toBe(expectedPerIndexLimit);
  });

  it('空结果与 CJK 查询保持结构完整且不触发回退', async () => {
    executeReadCypherMock.mockResolvedValue([]);
    const backend = new LocalBackend();

    const result = await bm25(backend, makeRepo('repo-missing'), '订单审批摘要', 10);

    expect(result).toEqual({ results: [], ftsUsed: true });
    expect(executeReadCypherMock).toHaveBeenCalledTimes(1);
    expect(executeReadCypherMock.mock.calls[0][1]).toEqual({
      repoId: 'repo-missing',
      query: '订单审批摘要',
      perIndexLimit: 200,
    });
  });

  it('批量查询失败时回退逐索引循环并保留 ftsUsed/missingIndexes/nonBenignErrors 诊断', async () => {
    let callIndex = 0;
    executeReadCypherMock.mockImplementation(async (cypher: string, params: any) => {
      callIndex++;
      if (callIndex === 1) {
        expect(cypher).toContain('UNION ALL');
        throw new Error('There is no such fulltext schema index: file_fts');
      }
      expect(cypher).toContain('db.index.fulltext.queryNodes(');
      expect(params).toEqual({ repoId: 'repo-target', query: 'handler', limit: 5 });
      if (cypher.includes("'file_fts'")) {
        throw new Error('There is no such fulltext schema index: file_fts');
      }
      if (cypher.includes("'class_fts'")) {
        throw new Error('connection reset by peer');
      }
      if (cypher.includes("'function_fts'")) {
        return [makeRow('Function:low', 2), makeRow('Function:high', 8)];
      }
      return [];
    });
    const backend = new LocalBackend();

    const result = await bm25(backend, makeRepo(), 'handler', 5);

    expect(callIndex).toBe(FTS_INDEXES.length + 1);
    expect(result.ftsUsed).toBe(true);
    expect(result.results.map((row: any) => [row.nodeId, row.bm25Score])).toEqual([
      ['Function:high', 8],
      ['Function:low', 2],
    ]);
    expect(result.missingIndexes).toEqual(['File.file_fts']);
    expect(result.nonBenignErrors).toEqual([expect.stringContaining('class_fts')]);
    expect(result.nonBenignErrors[0]).toContain('connection reset by peer');
  });

  it('批量查询失败但逐索引全部成功时保持旧返回结构', async () => {
    let callIndex = 0;
    executeReadCypherMock.mockImplementation(async () => {
      callIndex++;
      if (callIndex === 1) throw new Error('batched fulltext query failed');
      return [];
    });
    const backend = new LocalBackend();

    const result = await bm25(backend, makeRepo(), 'handler', 5);

    expect(callIndex).toBe(FTS_INDEXES.length + 1);
    expect(result).toEqual({ results: [], ftsUsed: true });
  });

  it('批量查询失败且所有索引都失败时返回空结果与 ftsUsed:false', async () => {
    let callIndex = 0;
    executeReadCypherMock.mockImplementation(async (cypher: string) => {
      callIndex++;
      if (callIndex === 1) throw new Error('batched fulltext query failed');
      if (cypher.includes("'file_fts'")) {
        throw new Error('There is no such fulltext schema index: file_fts');
      }
      throw new Error('connection reset by peer');
    });
    const backend = new LocalBackend();

    const result = await bm25(backend, makeRepo(), 'handler', 5);

    expect(callIndex).toBe(FTS_INDEXES.length + 1);
    expect(result.results).toEqual([]);
    expect(result.ftsUsed).toBe(false);
    expect(result.missingIndexes).toEqual(['File.file_fts']);
    expect(result.nonBenignErrors).toHaveLength(FTS_INDEXES.length - 1);
  });
});
