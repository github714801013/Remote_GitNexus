import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import {
  executeReadCypher,
  findImpact,
  findSymbolContext,
} from '../../src/core/neo4j/read-adapter.js';
import { initLbug, executeParameterized } from '../../src/core/lbug/pool-adapter.js';
import {
  parseCrossRepoApiQuery,
  queryCrossRepoApi,
  readCrossRepoContext,
} from '../../src/core/neo4j/cross-repo-query.js';

vi.mock('../../src/core/lbug/pool-adapter.js', () => ({
  initLbug: vi.fn(),
  executeQuery: vi.fn(),
  executeParameterized: vi.fn(),
  closeLbug: vi.fn(),
  pinRepo: vi.fn(() => () => {}),
  isLbugReady: vi.fn(() => true),
  isWriteQuery: vi.fn(() => false),
}));

vi.mock('../../src/core/neo4j/config.js', () => ({
  isNeo4jBackendEnabled: vi.fn(() => true),
}));

vi.mock('../../src/core/neo4j/read-adapter.js', () => ({
  executeReadCypher: vi.fn(async () => []),
  findSymbolContext: vi.fn(async () => []),
  findImpact: vi.fn(async () => []),
}));

const repo = {
  id: 'repo-a',
  name: 'Repo A',
  repoPath: '/repo/a',
  storagePath: '/repo/a/.gitnexus',
  lbugPath: '/repo/a/.gitnexus/lbug',
  indexedAt: '2026-05-30',
  lastCommit: 'a',
};

const providerRow = {
  repoId: 'dev-order-service',
  routeId: 'Route:POST /order/create',
  rawPath: '/order/create',
  path: '/order/create',
  method: 'POST',
  serviceName: 'ORDER-SERVICE',
  environment: 'dev',
  filePath: 'src/OrderController.java',
  handlerSymbolId: 'Method:create',
  handlerName: 'create',
  handlerKind: 'Method',
  handlerFilePath: 'src/OrderController.java',
  handlerStartLine: 10,
};

const callerRow = {
  repoId: 'dev-mall-frontend',
  nodeId: 'Method:submitOrder',
  name: 'submitOrder',
  kind: 'Method',
  filePath: 'src/api/order.ts',
  startLine: 3,
  method: 'POST',
  matchType: 'service_exact',
  confidence: 0.95,
  sourceLine: 12,
  updatedAt: '2026-12-24T00:00:00.000Z',
  consumerPath: '/order/create',
  consumerRawPath: '/order/create',
  consumerServiceName: 'ORDER-SERVICE',
  targetRepoId: 'dev-order-service',
  targetRouteId: 'Route:POST /order/create',
  targetMethod: 'POST',
  targetPath: '/order/create',
  targetRawPath: '/order/create',
  targetServiceName: 'ORDER-SERVICE',
};

function mockQueryReads(
  providers: Record<string, any>[] = [providerRow],
  callers: Record<string, any>[] = [callerRow],
) {
  vi.mocked(executeReadCypher).mockImplementation(async (cypher: string) => {
    if (cypher.includes('MATCH (r:Route)')) return providers;
    if (cypher.includes('CROSS_REPO_CALL]->(route:Route {repoId: target.repoId')) return callers;
    return [];
  });
}

describe('cross-repo API query parsing and execution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(executeReadCypher).mockReset();
    vi.mocked(executeReadCypher).mockResolvedValue([]);
    vi.mocked(findSymbolContext).mockResolvedValue([]);
    vi.mocked(findImpact).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('parses method/path, path-only, and service API queries without touching ordinary queries', () => {
    expect(parseCrossRepoApiQuery('POST /Order/Create?dry=1')).toMatchObject({
      method: 'POST',
      path: '/order/create',
      serviceName: null,
      serviceKey: null,
    });
    expect(parseCrossRepoApiQuery('/api/orders/{id}')).toMatchObject({
      method: null,
      path: '/api/orders/{param}',
    });
    expect(parseCrossRepoApiQuery('service:dev-order-service POST /order/create')).toMatchObject({
      method: 'POST',
      path: '/order/create',
      serviceName: 'dev-order-service',
      serviceKey: 'ORDER-SERVICE',
      environments: ['dev'],
    });
    expect(parseCrossRepoApiQuery('service order-service')).toMatchObject({
      method: null,
      path: null,
      serviceName: 'order-service',
      serviceKey: 'ORDER-SERVICE',
    });
    expect(parseCrossRepoApiQuery('handler')).toBeNull();
    expect(parseCrossRepoApiQuery('oa999UI/Views/productkc/kcTransferList.cshtml')).toBeNull();
    expect(parseCrossRepoApiQuery('service layer')).toBeNull();
    expect(parseCrossRepoApiQuery('service discovery')).toBeNull();
    expect(parseCrossRepoApiQuery('服务 发现')).toBeNull();
    expect(parseCrossRepoApiQuery('service order-service /api/orders')).toMatchObject({
      serviceName: 'order-service',
      path: '/api/orders',
    });
  });

  it('queries providers and callers using indexed route fields', async () => {
    mockQueryReads();
    const query = parseCrossRepoApiQuery('service:dev-order-service POST /order/create')!;
    const result = await queryCrossRepoApi(query);

    expect(result.cross_repo.providers).toHaveLength(1);
    expect(result.cross_repo.providers[0]).toMatchObject({
      repoId: 'dev-order-service',
      routeId: 'Route:POST /order/create',
      method: 'POST',
      path: '/order/create',
      serviceName: 'ORDER-SERVICE',
      environment: 'dev',
      handlerSymbolId: 'Method:create',
      handlerName: 'create',
      handlerStartLine: 10,
    });
    expect(result.cross_repo.callers[0]).toMatchObject({
      repoId: 'dev-mall-frontend',
      nodeId: 'Method:submitOrder',
      matchType: 'service_exact',
      targetRouteId: 'Route:POST /order/create',
    });
    expect(result.cross_repo.ambiguous).toBe(false);
    expect(result.cross_repo.candidates).toEqual([]);
    expect(result.matched_repos).toEqual(['dev-mall-frontend', 'dev-order-service']);

    const [providerCypher, providerParams] = vi.mocked(executeReadCypher).mock.calls[0] as [
      string,
      any,
    ];
    expect(providerCypher).toContain('MATCH (r:Route)');
    expect(providerCypher).toContain('r.serviceName IN $serviceNames');
    expect(providerCypher).toContain('r.normalizedPath = $path');
    expect(providerParams).toMatchObject({
      serviceNames: ['ORDER-SERVICE', 'DEV-ORDER-SERVICE'],
      path: '/order/create',
      method: 'POST',
      environments: ['dev'],
    });
  });

  it('returns candidates and marks ambiguity when multiple projects provide the path', async () => {
    mockQueryReads([
      providerRow,
      { ...providerRow, repoId: 'dev-legacy-order-service', routeId: 'Route:legacy' },
    ]);
    const result = await queryCrossRepoApi(parseCrossRepoApiQuery('/order/create')!);
    expect(result.cross_repo.ambiguous).toBe(true);
    expect(result.cross_repo.candidates).toHaveLength(2);
    expect(result.cross_repo.candidates[0]).toMatchObject({
      repoId: expect.any(String),
      matchType: 'path_unique',
      reason: 'ambiguous',
    });
  });

  it('intercepts ordinary MCP query API patterns with indexed Neo4j reads', async () => {
    mockQueryReads();
    const backend = new LocalBackend();

    const result = await (backend as any).query(repo, { query: 'POST /order/create' });

    expect(initLbug).not.toHaveBeenCalled();
    expect(executeParameterized).not.toHaveBeenCalled();
    expect(result.cross_repo.providers[0].repoId).toBe('dev-order-service');
    expect(result.cross_repo.callers[0].nodeId).toBe('Method:submitOrder');
    expect(result.associationStatus.state).toBe('idle');
    expect(executeReadCypher).toHaveBeenCalledTimes(2);
  });

  it('intercepts multi-repository query fanout with the Neo4j cross-repo query', async () => {
    mockQueryReads();
    const backend = new LocalBackend();
    (backend as any).selectToolRepository = vi.fn(async () => repo);

    const result = await (backend as any).queryRepositories(
      { repo: ['/repo/a'], query: 'GET /order/create' },
      10,
    );

    expect(initLbug).not.toHaveBeenCalled();
    expect(result.repos).toHaveLength(1);
    expect(result.cross_repo.providers[0].repoId).toBe('dev-order-service');
  });

  it('returns candidates for ambiguous outgoing caller evidence', async () => {
    vi.mocked(findSymbolContext).mockResolvedValue([
      {
        id: 'Function:client',
        name: 'client',
        type: 'Function',
        filePath: 'src/client.ts',
        incoming: [],
        outgoing: [],
      },
    ]);
    vi.mocked(executeReadCypher).mockImplementation(async (cypher: string) => {
      if (cypher.includes('OPTIONAL MATCH (h)-[:HANDLES_ROUTE]->(handledRoute')) return [];
      if (cypher.includes('OPTIONAL MATCH (caller)-[r:CROSS_REPO_CALL]->(route')) {
        return [
          {
            ...providerRow,
            matchType: 'path_unique',
            confidence: 0.75,
            calls: JSON.stringify([
              {
                nodeKind: 'symbol',
                name: 'client',
                filePath: 'src/client.ts',
                method: 'GET',
                path: '/api/orders',
                environments: [],
                sourceLine: 3,
                confidence: 0.9,
              },
            ]),
          },
        ];
      }
      if (cypher.includes('MATCH (r:Route)')) {
        return [
          { ...providerRow, method: 'GET', path: '/api/orders', rawPath: '/api/orders' },
          {
            ...providerRow,
            repoId: 'dev-legacy-order-service',
            routeId: 'Route:GET /api/orders:legacy',
            method: 'GET',
            path: '/api/orders',
            rawPath: '/api/orders',
          },
        ];
      }
      return [];
    });

    const context = await readCrossRepoContext('Repo A', 'Function:client');

    expect(context.candidates).toHaveLength(2);
    expect(context.candidates.map((c) => c.repoId)).toEqual([
      'dev-order-service',
      'dev-legacy-order-service',
    ]);
  });

  it('annotates context with one-hop cross-repo incoming and outgoing edges', async () => {
    vi.mocked(findSymbolContext).mockResolvedValue([
      {
        id: 'Function:handler',
        name: 'handler',
        type: 'Function',
        filePath: 'src/handler.ts',
        incoming: [],
        outgoing: [],
      },
    ]);
    vi.mocked(executeReadCypher).mockImplementation(async (cypher: string) => {
      if (cypher.includes('STEP_IN_PROCESS')) return [];
      if (cypher.includes('ENTRY_POINT_OF]->(target')) return [];
      if (cypher.includes('OPTIONAL MATCH (h)-[:HANDLES_ROUTE]->(handledRoute')) {
        return [callerRow];
      }
      if (cypher.includes('OPTIONAL MATCH (caller)-[r:CROSS_REPO_CALL]->(route')) {
        return [{ ...providerRow, matchType: 'service_exact', confidence: 0.95 }];
      }
      return [];
    });
    const backend = new LocalBackend();

    const result = await (backend as any).context(repo, { name: 'handler' });

    expect(result.status).toBe('found');
    expect(result.cross_repo.incoming).toHaveLength(1);
    expect(result.cross_repo.incoming[0]).toMatchObject({
      repoId: 'dev-mall-frontend',
      nodeId: 'Method:submitOrder',
      targetRouteId: 'Route:POST /order/create',
    });
    expect(result.cross_repo.outgoing[0]).toMatchObject({
      repoId: 'dev-order-service',
      routeId: 'Route:POST /order/create',
      handlerName: 'create',
    });
    expect(result.cross_repo.associationStatus).toMatchObject({
      repoId: 'Repo A',
      state: 'idle',
    });
  });

  it('annotates impact and trace with one-hop cross-repo results', async () => {
    vi.mocked(findImpact).mockResolvedValue([
      {
        id: 'Function:caller',
        name: 'caller',
        type: 'Function',
        filePath: 'src/caller.ts',
        depth: 1,
      },
    ]);
    vi.mocked(executeReadCypher).mockImplementation(async (cypher: string, params: any) => {
      if (cypher.includes('MATCH (n:CodeNode {repoId: $repoId, id: $target})')) {
        return [{ id: 'Function:handler' }];
      }
      if (cypher.includes('MATCH (r:Route)')) return [providerRow];
      if (cypher.includes('CROSS_REPO_CALL]->(route:Route {repoId: target.repoId')) {
        return [callerRow];
      }
      if (cypher.includes('OPTIONAL MATCH (h)-[:HANDLES_ROUTE]->(handledRoute')) {
        return [callerRow];
      }
      if (cypher.includes('OPTIONAL MATCH (caller)-[r:CROSS_REPO_CALL]->(route')) {
        return [providerRow];
      }
      if (cypher.includes('n.name = $symName')) {
        const name = params.symName as string;
        return [
          {
            id: `Function:${name}`,
            name,
            type: 'Function',
            filePath: `src/${name}.ts`,
            startLine: 1,
            endLine: 2,
          },
        ];
      }
      return [];
    });
    const backend = new LocalBackend();

    const impact = await (backend as any).impact(repo, {
      target: 'handler',
      direction: 'upstream',
      maxDepth: 2,
    });
    expect(impact.byDepth['1'][0].uid).toBe('Function:caller');
    expect(impact.cross_repo.upstream).toHaveLength(1);
    expect(impact.cross_repo.downstream).toHaveLength(1);

    const trace = await (backend as any)._traceImpl(repo, { from: 'from', to: 'to' });
    expect(trace.status).toBe('no_path');
    expect(trace.cross_repo.from.outgoing).toHaveLength(1);
    expect(trace.cross_repo.to.incoming).toHaveLength(1);
  });
});
