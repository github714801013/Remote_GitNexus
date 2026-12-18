import { beforeEach, describe, expect, it, vi } from 'vitest';

const txRun = vi.fn();
const executeRead = vi.fn(async (work: any) => work({ run: txRun }));
const executeWrite = vi.fn(async (work: any) => work({ run: txRun }));
const withNeo4jSession = vi.fn(async (work: any) =>
  work({ executeRead, executeWrite }),
);

vi.mock('../../src/core/neo4j/driver.js', () => ({
  withNeo4jSession,
}));

const record = (values: Record<string, any>) => ({
  keys: Object.keys(values),
  get: (key: string) => values[key],
});

const toNumber = (value: any): number =>
  typeof value?.toNumber === 'function' ? value.toNumber() : Number(value);

const resultRow = (
  repoId: string,
  nodeId: string,
  score: number,
  overrides: Record<string, any> = {},
) => ({
  repoId,
  nodeId,
  name: nodeId.split(':').pop(),
  type: 'Function',
  filePath: 'src/a.ts',
  chunkIndex: 0,
  startLine: 1,
  endLine: 5,
  score,
  ...overrides,
});

const records = (rows: Record<string, any>[]) => ({
  records: rows.map((row) => record(row)),
});

const makeTargetRows = (count: number, prefix = 'Function:hit', repoId = 'repo-target') =>
  Array.from({ length: count }, (_, index) =>
    resultRow(repoId, `${prefix}-${index}`, 0.9 - index * 0.001),
  );

interface GlobalVectorRow {
  repoId: string;
  nodeId: string;
  name: string;
  type: string;
  filePath: string;
  chunkIndex: number;
  startLine: number;
  endLine: number;
  score: number;
  hasEmbeds?: boolean;
}

const fakeVectorQuery = (rows: GlobalVectorRow[]) => {
  const sorted = [...rows].sort((a, b) => b.score - a.score);
  return async (_cypher: string, params: any) => {
    const fetchLimit = toNumber(params.fetchLimit);
    const limit = toNumber(params.limit);
    const minScore = Number(params.minScore);
    const repoIds: string[] = params.repoIds ?? [params.repoId];
    const matched = sorted
      .slice(0, fetchLimit)
      .filter(
        (row) =>
          repoIds.includes(row.repoId) &&
          row.score >= minScore &&
          row.hasEmbeds !== false,
      )
      .slice(0, limit)
      .map((row) =>
        record({
          repoId: row.repoId,
          nodeId: row.nodeId,
          name: row.name,
          type: row.type,
          filePath: row.filePath,
          chunkIndex: row.chunkIndex,
          startLine: row.startLine,
          endLine: row.endLine,
          score: row.score,
        }),
      );
    return { records: matched };
  };
};

const fetchLimits = () =>
  txRun.mock.calls.map(([, params]) => toNumber(params.fetchLimit));

describe('Neo4j adaptive vector recall', () => {
  beforeEach(() => {
    txRun.mockReset();
    executeRead.mockClear();
    executeWrite.mockClear();
    withNeo4jSession.mockClear();
  });

  it('小 limit 首窗口满足时只查询一次，并沿用分数阈值、EMBEDS 约束与旧字段形状', async () => {
    txRun.mockResolvedValueOnce(
      records([
        resultRow('repo-target', 'Function:a', 0.92, {
          name: 'handler',
          filePath: 'src/first.ts',
          chunkIndex: { toNumber: () => 1 },
          startLine: { toNumber: () => 10 },
          endLine: { toNumber: () => 20 },
        }),
        resultRow('repo-target', 'Function:b', 0.84),
      ]),
    );
    const { semanticSearchNeo4jAdaptive } =
      await import('../../src/core/neo4j/search-adapter.js');

    const results = await semanticSearchNeo4jAdaptive('repo-target', [0.1, 0.2], 2);

    expect(withNeo4jSession).toHaveBeenCalledTimes(1);
    expect(executeRead).toHaveBeenCalledTimes(1);
    expect(executeWrite).not.toHaveBeenCalled();
    expect(txRun).toHaveBeenCalledTimes(1);

    const [cypher, params] = txRun.mock.calls[0];
    expect(cypher).toContain(
      "CALL db.index.vector.queryNodes('code_embedding_idx', $fetchLimit, $queryVector)",
    );
    expect(cypher).toContain('WHERE node.repoId = $repoId AND score >= $minScore');
    expect(cypher).toContain('MATCH (node)-[:EMBEDS]->(symbol)');
    expect(cypher).toContain('ORDER BY score DESC');
    expect(cypher).toContain('LIMIT $limit');
    expect(params.repoId).toBe('repo-target');
    expect(params.queryVector).toEqual([0.1, 0.2]);
    expect(params.minScore).toBe(0.1);
    expect(toNumber(params.fetchLimit)).toBe(200);
    expect(toNumber(params.limit)).toBe(2);

    expect(results).toEqual([
      {
        repoId: 'repo-target',
        nodeId: 'Function:a',
        name: 'handler',
        type: 'Function',
        filePath: 'src/first.ts',
        chunkIndex: 1,
        startLine: 10,
        endLine: 20,
        score: 0.92,
        distance: 1 - 0.92,
      },
      {
        repoId: 'repo-target',
        nodeId: 'Function:b',
        name: 'b',
        type: 'Function',
        filePath: 'src/a.ts',
        chunkIndex: 0,
        startLine: 1,
        endLine: 5,
        score: 0.84,
        distance: 1 - 0.84,
      },
    ]);
  });

  it('窗口从 max(200, limit*20) 开始去重递增，目标仓库命中达到 limit 即提前停止', async () => {
    txRun
      .mockResolvedValueOnce(records([]))
      .mockResolvedValueOnce(records(makeTargetRows(10)))
      .mockResolvedValueOnce(records(makeTargetRows(50)));
    const { semanticSearchNeo4jAdaptive } =
      await import('../../src/core/neo4j/search-adapter.js');

    const results = await semanticSearchNeo4jAdaptive('repo-target', [0.1], 50);

    expect(withNeo4jSession).toHaveBeenCalledTimes(1);
    expect(executeRead).toHaveBeenCalledTimes(1);
    expect(fetchLimits()).toEqual([1000, 2500, 5000]);
    expect(results).toHaveLength(50);
  });

  it('limit*20 超过 1000 时不会回头调用更小的 1000 窗口', async () => {
    txRun
      .mockResolvedValueOnce(records(makeTargetRows(1)))
      .mockResolvedValueOnce(records(makeTargetRows(100)));
    const { semanticSearchNeo4jAdaptive } =
      await import('../../src/core/neo4j/search-adapter.js');

    const results = await semanticSearchNeo4jAdaptive('repo-target', [0.1], 100);

    expect(fetchLimits()).toEqual([2000, 2500]);
    expect(results).toHaveLength(100);
  });

  it('稀疏仓库逐级扩展到 5000，结果与既有固定 5000 窗口 top-k 等价', async () => {
    const globalRows: GlobalVectorRow[] = [];
    for (let index = 0; index < 5000; index++) {
      const rank = index + 1;
      const target = rank === 450 || rank === 1300 || rank === 3300;
      globalRows.push({
        repoId: target ? 'repo-target' : 'repo-other',
        nodeId: `${target ? 'Function' : 'Class'}:rank-${rank}`,
        name: `rank-${rank}`,
        type: target ? 'Function' : 'Class',
        filePath: target ? 'src/target.ts' : 'src/other.ts',
        chunkIndex: 0,
        startLine: rank,
        endLine: rank + 1,
        score: 0.95 - index * 0.0001,
      });
    }
    txRun.mockImplementation(fakeVectorQuery(globalRows));
    const { semanticSearchNeo4jAdaptive } =
      await import('../../src/core/neo4j/search-adapter.js');
    const { semanticSearch: legacySemanticSearch } =
      await import('../../src/core/neo4j/embedding-adapter.js');

    const adaptive = await semanticSearchNeo4jAdaptive('repo-target', [0.1, 0.2], 3);
    const legacy = await legacySemanticSearch('repo-target', [0.1, 0.2], 3);

    expect(fetchLimits()).toEqual([200, 1000, 2500, 5000, 5000]);
    expect(withNeo4jSession).toHaveBeenCalledTimes(2);
    expect(adaptive.map((row) => row.nodeId)).toEqual([
      'Function:rank-450',
      'Function:rank-1300',
      'Function:rank-3300',
    ]);
    expect(adaptive.map((row) => row.repoId)).toEqual([
      'repo-target',
      'repo-target',
      'repo-target',
    ]);
    expect(adaptive.map((row) => row.score)).toEqual(
      [...adaptive.map((row) => row.score)].sort((a, b) => b - a),
    );
    expect(adaptive).toEqual(legacy);
  });

  it('不返回非目标仓库行，且只按目标仓库命中数判断是否提前停止', async () => {
    txRun
      .mockResolvedValueOnce(
        records([
          resultRow('repo-other', 'Class:other', 0.99),
          resultRow('repo-target', 'Function:first', 0.8),
        ]),
      )
      .mockResolvedValueOnce(
        records([
          resultRow('repo-target', 'Function:first', 0.8),
          resultRow('repo-target', 'Function:second', 0.7),
        ]),
      );
    const { semanticSearchNeo4jAdaptive } =
      await import('../../src/core/neo4j/search-adapter.js');

    const results = await semanticSearchNeo4jAdaptive('repo-target', [0.1], 2);

    expect(fetchLimits()).toEqual([200, 1000]);
    expect(results.map((row) => row.nodeId)).toEqual(['Function:first', 'Function:second']);
    expect(results.every((row) => row.repoId === 'repo-target')).toBe(true);
  });

  it('所有窗口都为空时依次扩展到 5000 并返回空数组', async () => {
    txRun.mockResolvedValue(records([]));
    const { semanticSearchNeo4jAdaptive } =
      await import('../../src/core/neo4j/search-adapter.js');

    const results = await semanticSearchNeo4jAdaptive('repo-target', [0.1], 1);

    expect(fetchLimits()).toEqual([200, 1000, 2500, 5000]);
    expect(results).toEqual([]);
  });

  it('limit 非正或非有限时直接返回空数组且不建立会话', async () => {
    const { semanticSearchNeo4jAdaptive } =
      await import('../../src/core/neo4j/search-adapter.js');

    await expect(semanticSearchNeo4jAdaptive('repo-target', [0.1], 0)).resolves.toEqual([]);
    await expect(semanticSearchNeo4jAdaptive('repo-target', [0.1], -5)).resolves.toEqual([]);
    await expect(semanticSearchNeo4jAdaptive('repo-target', [0.1], Number.NaN)).resolves.toEqual(
      [],
    );

    expect(withNeo4jSession).not.toHaveBeenCalled();
    expect(txRun).not.toHaveBeenCalled();
  });

  it('limit 很大导致首窗口超过 5000 时覆盖最大窗口且窗口内 top-k 与既有语义一致', async () => {
    const globalRows: GlobalVectorRow[] = Array.from({ length: 6000 }, (_, index) => {
      const rank = index + 1;
      const target = rank === 21 || rank === 41;
      return {
        repoId: target ? 'repo-target' : 'repo-other',
        nodeId: `${target ? 'Function' : 'Class'}:rank-${rank}`,
        name: `rank-${rank}`,
        type: target ? 'Function' : 'Class',
        filePath: target ? 'src/target.ts' : 'src/other.ts',
        chunkIndex: 0,
        startLine: rank,
        endLine: rank + 1,
        score: 0.95 - index * 0.00001,
      };
    });
    txRun.mockImplementation(fakeVectorQuery(globalRows));
    const { semanticSearchNeo4jAdaptive } =
      await import('../../src/core/neo4j/search-adapter.js');
    const { semanticSearch: legacySemanticSearch } =
      await import('../../src/core/neo4j/embedding-adapter.js');

    const adaptive = await semanticSearchNeo4jAdaptive('repo-target', [0.1], 300);
    const legacy = await legacySemanticSearch('repo-target', [0.1], 300);

    expect(fetchLimits()).toEqual([6000, 5000]);
    expect(adaptive).toEqual(legacy);
    expect(adaptive.map((row) => row.nodeId)).toEqual([
      'Function:rank-21',
      'Function:rank-41',
    ]);
  });
});
