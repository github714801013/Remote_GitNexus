import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { executeQuery } from '../../src/core/lbug/pool-adapter.js';
import { semanticSearchNeo4jAdaptive } from '../../src/core/neo4j/search-adapter.js';
import { embedQuery } from '../../src/mcp/core/embedder.js';
import { queryEmbeddingCache } from '../../src/core/search/query-embedding-cache.js';

vi.mock('../../src/core/lbug/pool-adapter.js', () => ({
  initLbug: vi.fn(),
  executeQuery: vi.fn(),
  executeParameterized: vi.fn(),
  closeLbug: vi.fn(),
  isLbugReady: vi.fn(() => true),
  isWriteQuery: vi.fn(() => false),
}));

vi.mock('../../src/core/neo4j/config.js', () => ({
  isNeo4jBackendEnabled: vi.fn(() => true),
}));

vi.mock('../../src/core/neo4j/search-adapter.js', () => ({
  semanticSearchNeo4jAdaptive: vi.fn(async () => [
    {
      repoId: 'Repo A',
      nodeId: 'Function:a',
      name: 'handler',
      type: 'Function',
      filePath: 'src/a.ts',
      chunkIndex: 0,
      startLine: 1,
      endLine: 5,
      score: 0.9,
      distance: 0.1,
    },
  ]),
}));

vi.mock('../../src/mcp/core/embedder.js', () => ({
  embedQuery: vi.fn(async () => [0.1, 0.2]),
  getEmbeddingDims: vi.fn(() => 2),
}));

const repo = {
  id: 'repo-a',
  name: 'Repo A',
  repoPath: '/repo/a',
  storagePath: '/repo/a/.gitnexus',
  lbugPath: '/repo/a/.gitnexus/lbug',
  indexedAt: '2026-05-30',
  lastCommit: 'abc',
};

const search = (backend: LocalBackend, query: string, limit = 3) =>
  (backend as any).semanticSearch(repo, query, limit);

describe('LocalBackend semanticSearch with Neo4j backend', () => {
  beforeEach(() => {
    queryEmbeddingCache.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    queryEmbeddingCache.clear();
  });

  it('uses Neo4j adaptive vector search instead of LadybugDB vector index', async () => {
    const backend = new LocalBackend();

    const results = await search(backend, 'find handler', 3);

    expect(embedQuery).toHaveBeenCalledWith('find handler');
    expect(semanticSearchNeo4jAdaptive).toHaveBeenCalledWith('Repo A', [0.1, 0.2], 3);
    expect(executeQuery).not.toHaveBeenCalled();
    expect(results).toEqual([
      expect.objectContaining({
        repoId: 'Repo A',
        nodeId: 'Function:a',
        filePath: 'src/a.ts',
      }),
    ]);
  });

  it('reuses the cached query embedding on repeated identical queries', async () => {
    const backend = new LocalBackend();

    const first = await search(backend, 'find handler', 3);
    const second = await search(backend, 'find handler', 3);

    expect(embedQuery).toHaveBeenCalledTimes(1);
    expect(semanticSearchNeo4jAdaptive).toHaveBeenCalledTimes(2);
    expect(second).toEqual(first);
  });

  it('embeds again for a different query', async () => {
    const backend = new LocalBackend();

    await search(backend, 'find handler', 3);
    await search(backend, 'find route', 3);

    expect(embedQuery).toHaveBeenCalledTimes(2);
    expect(embedQuery).toHaveBeenNthCalledWith(1, 'find handler');
    expect(embedQuery).toHaveBeenNthCalledWith(2, 'find route');
  });

  it('does not cache a failed embedding call', async () => {
    const backend = new LocalBackend();
    vi.mocked(embedQuery).mockRejectedValueOnce(new Error('embedding failed'));

    const failed = await search(backend, 'find handler', 3);
    const recovered = await search(backend, 'find handler', 3);

    expect(failed).toEqual([]);
    expect(embedQuery).toHaveBeenCalledTimes(2);
    expect(semanticSearchNeo4jAdaptive).toHaveBeenCalledTimes(1);
    expect(recovered).toEqual([expect.objectContaining({ nodeId: 'Function:a' })]);
  });
});
