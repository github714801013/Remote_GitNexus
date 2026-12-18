import { afterEach, describe, expect, it, vi } from 'vitest';

const txRun = vi.fn();
const executeRead = vi.fn(async (work: any) => work({ run: txRun }));
const withNeo4jSession = vi.fn(async (work: any) => work({ executeRead }));

vi.mock('../../src/core/lbug/pool-adapter.js', () => ({
  isWriteQuery: vi.fn((query: string) => /DELETE|CREATE|SET|MERGE|DROP|ALTER/i.test(query)),
}));

vi.mock('../../src/core/neo4j/driver.js', () => ({
  withNeo4jSession,
}));

const record = (values: Record<string, any>) => ({
  keys: Object.keys(values),
  get: (key: string) => values[key],
});

describe('Neo4j read adapter', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('executes read cypher and maps records to plain objects', async () => {
    txRun.mockResolvedValueOnce({
      records: [record({ name: 'handler', filePath: 'src/a.ts' })],
    });
    const { executeReadCypher } = await import('../../src/core/neo4j/read-adapter.js');

    const rows = await executeReadCypher('MATCH (n) RETURN n.name AS name', { limit: 1 });

    expect(txRun).toHaveBeenCalledWith('MATCH (n) RETURN n.name AS name', { limit: 1 });
    expect(rows).toEqual([{ name: 'handler', filePath: 'src/a.ts' }]);
  });

  it('rejects write cypher', async () => {
    const { executeReadCypher } = await import('../../src/core/neo4j/read-adapter.js');

    await expect(executeReadCypher('MATCH (n) DETACH DELETE n')).rejects.toThrow(
      'Write operations are not allowed in Neo4j read queries.',
    );
    expect(txRun).not.toHaveBeenCalled();
  });

  it('allows Neo4j fulltext index read procedures', async () => {
    txRun.mockResolvedValueOnce({
      records: [record({ id: 'File:a', filePath: 'src/a.ts', score: 1.2 })],
    });
    const { executeReadCypher } = await import('../../src/core/neo4j/read-adapter.js');

    const rows = await executeReadCypher(
      "CALL db.index.fulltext.queryNodes('file_fts', $query) YIELD node, score RETURN node.id AS id, node.filePath AS filePath, score",
      { query: 'handler' },
    );

    expect(txRun).toHaveBeenCalledWith(expect.stringContaining('db.index.fulltext.queryNodes'), {
      query: 'handler',
    });
    expect(rows).toEqual([{ id: 'File:a', filePath: 'src/a.ts', score: 1.2 }]);
  });

  it('allows multiple Neo4j fulltext index read procedures in one union query', async () => {
    txRun.mockResolvedValueOnce({
      records: [record({ id: 'Function:a', score: 1.5 })],
    });
    const { executeReadCypher } = await import('../../src/core/neo4j/read-adapter.js');

    const rows = await executeReadCypher(
      "CALL db.index.fulltext.queryNodes('file_fts', $query, {limit: $perIndexLimit}) YIELD node, score WHERE node.repoId = $repoId RETURN node.id AS id, score AS score" +
        " UNION ALL " +
        "CALL db.index.fulltext.queryNodes('function_fts', $query, {limit: $perIndexLimit}) YIELD node, score WHERE node.repoId = $repoId RETURN node.id AS id, score AS score",
      { repoId: 'repo-a', query: 'handler', perIndexLimit: 200 },
    );

    expect(txRun).toHaveBeenCalledTimes(1);
    expect(txRun).toHaveBeenCalledWith(expect.stringContaining("'function_fts'"), {
      repoId: 'repo-a',
      query: 'handler',
      perIndexLimit: 200,
    });
    expect(rows).toEqual([{ id: 'Function:a', score: 1.5 }]);
  });

  it('still rejects writes combined with fulltext reads', async () => {
    const { executeReadCypher } = await import('../../src/core/neo4j/read-adapter.js');

    await expect(
      executeReadCypher(
        "CALL db.index.fulltext.queryNodes('file_fts', $query) YIELD node, score SET node.flag = true RETURN node",
      ),
    ).rejects.toThrow('Write operations are not allowed in Neo4j read queries.');
    expect(txRun).not.toHaveBeenCalled();
  });

  it('still rejects other db.index procedures', async () => {
    const { executeReadCypher } = await import('../../src/core/neo4j/read-adapter.js');

    await expect(
      executeReadCypher(
        "CALL db.index.vector.queryNodes('code_embedding_idx', 10, $vector) YIELD node, score RETURN node",
      ),
    ).rejects.toThrow('Write operations are not allowed in Neo4j read queries.');
    expect(txRun).not.toHaveBeenCalled();
  });

  it('finds symbol context by repoId and target', async () => {
    txRun.mockResolvedValueOnce({ records: [record({ id: 'Function:a', name: 'a' })] });
    const { findSymbolContext } = await import('../../src/core/neo4j/read-adapter.js');

    await findSymbolContext('repo-a', 'handler', 5);

    expect(txRun).toHaveBeenCalledWith(
      expect.stringContaining('WHERE n.id = $target OR n.name = $target'),
      expect.objectContaining({
        repoId: 'repo-a',
        target: 'handler',
        filePath: null,
        kind: null,
      }),
    );
    const params = txRun.mock.calls[0][1];
    expect(params.limit.toNumber()).toBe(5);
  });

  it('finds symbol context with file path and kind filters', async () => {
    txRun.mockResolvedValueOnce({
      records: [record({ id: 'Method:target', name: 'submitCheck' })],
    });
    const { findSymbolContext } = await import('../../src/core/neo4j/read-adapter.js');

    await findSymbolContext('repo-a', 'submitCheck', 10, {
      filePath: 'RefundMoneyServiceImpl.java',
      kind: 'Method',
    });

    expect(txRun).toHaveBeenCalledWith(
      expect.stringContaining(
        "replace(toLower(coalesce(n.filePath, '')), '\\\\', '/') CONTAINS $filePath",
      ),
      expect.objectContaining({
        repoId: 'repo-a',
        target: 'submitCheck',
        filePath: 'refundmoneyserviceimpl.java',
        kind: 'Method',
      }),
    );
    expect(txRun.mock.calls[0][0]).toContain('$kind IN labels(n)');
  });

  it('finds upstream impact with bounded depth', async () => {
    txRun.mockResolvedValueOnce({ records: [record({ id: 'Function:caller', depth: 1 })] });
    const { findImpact } = await import('../../src/core/neo4j/read-adapter.js');

    await findImpact('repo-a', 'Function:callee', 'upstream', 2);

    expect(txRun).toHaveBeenCalledWith(expect.stringContaining('[*1..2]->(target'), {
      repoId: 'repo-a',
      target: 'Function:callee',
      filePath: null,
      kind: null,
    });
  });

  it('finds downstream impact with bounded depth', async () => {
    txRun.mockResolvedValueOnce({ records: [record({ id: 'Function:callee', depth: 1 })] });
    const { findImpact } = await import('../../src/core/neo4j/read-adapter.js');

    await findImpact('repo-a', 'Function:caller', 'downstream', 3);

    expect(txRun).toHaveBeenCalledWith(expect.stringContaining('(source)-[*1..3]->'), {
      repoId: 'repo-a',
      target: 'Function:caller',
      filePath: null,
      kind: null,
    });
  });
});
