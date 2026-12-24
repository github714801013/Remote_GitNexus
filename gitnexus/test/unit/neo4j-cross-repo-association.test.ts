import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCrossRepoAssociation } from '../../src/core/neo4j/cross-repo-association.js';
import { executeReadCypher } from '../../src/core/neo4j/read-adapter.js';
import { withNeo4jSession } from '../../src/core/neo4j/driver.js';
import { HttpRouteExtractor } from '../../src/core/group/extractors/http-route-extractor.js';
import { crossRepoPathToken } from '../../src/core/neo4j/cross-repo-matching.js';

vi.mock('../../src/core/neo4j/read-adapter.js', () => ({
  executeReadCypher: vi.fn(),
}));
vi.mock('../../src/core/neo4j/driver.js', () => ({
  withNeo4jSession: vi.fn(),
}));

const txWrites: Array<{ cypher: string; params: any }> = [];
let failOnCypher = '';

function setupTx() {
  txWrites.length = 0;
  const txRun = vi.fn(async (cypher: string, params: any) => {
    txWrites.push({ cypher, params });
    if (failOnCypher && cypher.includes(failOnCypher)) throw new Error('tx failed');
    return { records: [] };
  });
  const executeWrite = vi.fn(async (work: (tx: any) => Promise<unknown>) =>
    work({ run: txRun }),
  );
  vi.mocked(withNeo4jSession).mockImplementation(async (work: any) =>
    work({ executeWrite }),
  );
  return { executeWrite, txRun };
}

function providerContract(overrides: Record<string, unknown> = {}) {
  return {
    contractId: 'http::POST::/order/create',
    type: 'http' as const,
    role: 'provider' as const,
    symbolUid: 'Method:createRoute',
    symbolRef: { filePath: 'src/routes.ts', name: 'createRoute' },
    symbolName: 'createRoute',
    confidence: 0.9,
    meta: {
      method: 'POST',
      path: '/order/create',
      rawPath: '/order/create',
      routeId: 'Route:POST /order/create',
      line: 20,
      serviceName: 'order-service',
    },
    ...overrides,
  };
}

function consumerContract(overrides: Record<string, unknown> = {}) {
  return {
    contractId: 'http::POST::/order/create',
    type: 'http' as const,
    role: 'consumer' as const,
    symbolUid: 'Method:submitOrder',
    symbolRef: { filePath: 'src/api/order.ts', name: 'submitOrder' },
    symbolName: 'submitOrder',
    confidence: 0.9,
    meta: {
      method: 'POST',
      path: '/order/create',
      rawPath: '/order/create',
      line: 12,
      serviceName: 'order-service',
      framework: 'axios',
    },
    ...overrides,
  };
}

const globalOrderProvider = {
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

describe('runCrossRepoAssociation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    txWrites.length = 0;
    failOnCypher = '';
    vi.spyOn(HttpRouteExtractor.prototype, 'extract').mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes provider route metadata, caller evidence, and cross-repo edges in one transaction', async () => {
    vi.mocked(HttpRouteExtractor.prototype.extract).mockResolvedValue([
      providerContract(),
      consumerContract(),
    ] as any);
    vi.mocked(executeReadCypher).mockImplementation(async (cypher: string) => {
      if (cypher.includes('MATCH (r:Route {repoId: $repoId})')) {
        return [
          {
            routeId: 'Route:POST /order/create',
            rawPath: '/order/create',
            method: 'POST',
            filePath: 'src/routes.ts',
            normalizedPath: '',
          },
        ];
      }
      if (cypher.includes('r.repoId <> $repoId AND r.normalizedPath IN $paths')) {
        return [globalOrderProvider];
      }
      if (cypher.includes("cross_repo_http_calls_fts")) return [];
      return [];
    });
    const { executeWrite } = setupTx();

    const summary = await runCrossRepoAssociation({
      repoId: 'dev-mall-frontend',
      repoPath: '/repos/mall',
    });

    expect(summary).toMatchObject({
      repoId: 'dev-mall-frontend',
      providerRoutes: 1,
      callers: 1,
      edges: 1,
    });
    expect(executeWrite).toHaveBeenCalledTimes(1);
    expect(txWrites.some((w) => w.cypher.includes('CROSS_REPO_CALL]->(:Route) DELETE r'))).toBe(true);
    // 不再无条件清空全部入边；只有被本次提供方路由覆盖且已重新计算证据的来源节点才定向清理。
    expect(txWrites.some((w) => w.cypher.includes('->(to:Route {repoId: $repoId}) DELETE r'))).toBe(
      false,
    );

    const routeWrite = txWrites.find((w) => w.cypher.includes('SET r.normalizedPath'));
    expect(routeWrite?.params.routes).toEqual([
      {
        routeId: 'Route:POST /order/create',
        normalizedPath: '/order/create',
        serviceName: 'ORDER-SERVICE',
        environment: 'dev',
      },
    ]);

    const evidenceWrite = txWrites.find((w) => w.cypher.includes('SET n.crossRepoHttpCalls'));
    expect(evidenceWrite?.params.nodes).toHaveLength(1);
    expect(evidenceWrite?.params.nodes[0].nodeId).toBe('Method:submitOrder');
    expect(JSON.parse(evidenceWrite?.params.nodes[0].callsJson)[0]).toMatchObject({
      method: 'POST',
      path: '/order/create',
      serviceName: 'ORDER-SERVICE',
      sourceLine: 12,
    });
    expect(evidenceWrite?.params.nodes[0].keys).toContain(crossRepoPathToken('/order/create'));

    const edgeWrite = txWrites.find((w) => w.cypher.includes('MERGE (from)-[r:CROSS_REPO_CALL]'));
    expect(edgeWrite?.params.edges).toHaveLength(1);
    expect(edgeWrite?.params.edges[0]).toMatchObject({
      fromRepoId: 'dev-mall-frontend',
      fromId: 'Method:submitOrder',
      toRepoId: 'dev-order-service',
      toId: 'Route:POST /order/create',
      props: {
        type: 'CROSS_REPO_CALL',
        method: 'POST',
        path: '/order/create',
        serviceName: 'ORDER-SERVICE',
        matchType: 'service_exact',
        confidence: 0.95,
        sourceLine: 12,
      },
    });
    expect(edgeWrite?.params.edges[0].props.updatedAt).toEqual(expect.any(String));
  });

  it('restores inbound CROSS_REPO_CALL edges after a provider index rebuild', async () => {
    vi.mocked(HttpRouteExtractor.prototype.extract).mockResolvedValue([
      providerContract({
        contractId: 'http::POST::/api/orders',
        meta: {
          method: 'POST',
          path: '/api/orders',
          rawPath: '/api/orders',
          routeId: 'Route:POST /api/orders',
          line: 30,
        },
      }),
    ] as any);
    vi.mocked(executeReadCypher).mockImplementation(async (cypher: string, params: any) => {
      if (cypher.includes('MATCH (r:Route {repoId: $repoId})')) {
        return [
          {
            routeId: 'Route:POST /api/orders',
            rawPath: '/api/orders',
            method: 'POST',
            filePath: 'src/OrderController.java',
            normalizedPath: '',
          },
        ];
      }
      if (cypher.includes('r.repoId <> $repoId AND r.normalizedPath IN $paths')) return [];
      if (cypher.includes('cross_repo_http_calls_fts')) {
        expect(params.query).toContain(crossRepoPathToken('/api/orders'));
        return [
          {
            repoId: 'dev-mall-frontend',
            nodeId: 'Method:submitOrder',
            name: 'submitOrder',
            filePath: 'src/api/order.ts',
            calls: JSON.stringify([
              {
                nodeKind: 'symbol',
                name: 'submitOrder',
                filePath: 'src/api/order.ts',
                method: 'POST',
                path: '/order-service/api/orders',
                rawPath: '/order-service/api/orders',
                environments: ['dev'],
                sourceLine: 5,
                confidence: 0.9,
              },
            ]),
          },
        ];
      }
      return [];
    });
    setupTx();

    const summary = await runCrossRepoAssociation({
      repoId: 'dev-order-service',
      repoPath: '/repos/order',
    });

    expect(summary.edges).toBe(1);
    const edgeWrite = txWrites.find((w) => w.cypher.includes('MERGE (from)-[r:CROSS_REPO_CALL]'));
    expect(edgeWrite?.params.edges[0]).toMatchObject({
      fromRepoId: 'dev-mall-frontend',
      fromId: 'Method:submitOrder',
      toRepoId: 'dev-order-service',
      toId: 'Route:POST /api/orders',
      props: {
        matchType: 'gateway_mapping',
        sourceLine: 5,
        consumerPath: '/order-service/api/orders',
      },
    });
  });

  it('does not create an edge when inbound matching is ambiguous', async () => {
    vi.mocked(HttpRouteExtractor.prototype.extract).mockResolvedValue([
      providerContract({
        contractId: 'http::POST::/api/orders',
        meta: {
          method: 'POST',
          path: '/api/orders',
          rawPath: '/api/orders',
          routeId: 'Route:POST /api/orders',
        },
      }),
    ] as any);
    vi.mocked(executeReadCypher).mockImplementation(async (cypher: string) => {
      if (cypher.includes('MATCH (r:Route {repoId: $repoId})')) {
        return [
          {
            routeId: 'Route:POST /api/orders',
            rawPath: '/api/orders',
            method: 'POST',
            filePath: 'src/OrderController.java',
            normalizedPath: '',
          },
        ];
      }
      if (cypher.includes('r.repoId <> $repoId AND r.normalizedPath IN $paths')) {
        return [
          {
            ...globalOrderProvider,
            repoId: 'dev-legacy-order-service',
            routeId: 'Route:POST /api/orders:legacy',
            rawPath: '/api/orders',
            path: '/api/orders',
          },
        ];
      }
      if (cypher.includes('cross_repo_http_calls_fts')) {
        return [
          {
            repoId: 'dev-mall-frontend',
            nodeId: 'Method:submitOrder',
            name: 'submitOrder',
            filePath: 'src/api/order.ts',
            calls: JSON.stringify([
              {
                nodeKind: 'symbol',
                name: 'submitOrder',
                filePath: 'src/api/order.ts',
                method: 'POST',
                path: '/api/orders',
                environments: ['dev'],
                sourceLine: 5,
                confidence: 0.9,
              },
            ]),
          },
        ];
      }
      return [];
    });
    setupTx();

    await runCrossRepoAssociation({
      repoId: 'dev-order-service',
      repoPath: '/repos/order',
    });

    expect(txWrites.some((w) => w.cypher.includes('MERGE (from)-[r:CROSS_REPO_CALL]'))).toBe(false);
  });

  it('queries fulltext once per path token instead of one globally capped OR query', async () => {
    vi.mocked(HttpRouteExtractor.prototype.extract).mockResolvedValue([
      providerContract({
        contractId: 'http::GET::/a',
        meta: {
          method: 'GET',
          path: '/a',
          rawPath: '/a',
          routeId: 'Route:GET /a',
          line: 1,
        },
      }),
      providerContract({
        contractId: 'http::GET::/b',
        meta: {
          method: 'GET',
          path: '/b',
          rawPath: '/b',
          routeId: 'Route:GET /b',
          line: 2,
        },
      }),
    ] as any);
    const ftsQueries: string[] = [];
    vi.mocked(executeReadCypher).mockImplementation(async (cypher: string, params: any) => {
      if (cypher.includes('MATCH (r:Route {repoId: $repoId})')) {
        return [
          {
            routeId: 'Route:GET /a',
            rawPath: '/a',
            method: 'GET',
            filePath: 'src/a.ts',
            normalizedPath: '/a',
          },
          {
            routeId: 'Route:GET /b',
            rawPath: '/b',
            method: 'GET',
            filePath: 'src/b.ts',
            normalizedPath: '/b',
          },
        ];
      }
      if (cypher.includes('cross_repo_http_calls_fts')) {
        ftsQueries.push(String(params.query));
        return [];
      }
      return [];
    });
    setupTx();

    await runCrossRepoAssociation({ repoId: 'dev-provider', repoPath: '/repos/provider' });

    expect(ftsQueries).toEqual([
      crossRepoPathToken('/a'),
      crossRepoPathToken('/b'),
    ]);
    expect(ftsQueries.every((query) => !query.includes(' OR '))).toBe(true);
  });

  it('keeps edges to provider routes missing from a partial extraction', async () => {
    vi.mocked(HttpRouteExtractor.prototype.extract).mockResolvedValue([
      providerContract({
        contractId: 'http::POST::/api/orders',
        meta: {
          method: 'POST',
          path: '/api/orders',
          rawPath: '/api/orders',
          routeId: 'Route:POST /api/orders',
          line: 3,
        },
      }),
    ] as any);
    vi.mocked(executeReadCypher).mockImplementation(async (cypher: string) => {
      if (cypher.includes('MATCH (r:Route {repoId: $repoId})')) {
        return [
          {
            routeId: 'Route:POST /api/orders',
            rawPath: '/api/orders',
            method: 'POST',
            filePath: 'src/orders.ts',
            normalizedPath: '/api/orders',
          },
          {
            routeId: 'Route:POST /api/payments',
            rawPath: '/api/payments',
            method: 'POST',
            filePath: 'src/payments.ts',
            normalizedPath: '/api/payments',
          },
        ];
      }
      if (cypher.includes('MATCH (node:CodeNode)-[:CROSS_REPO_CALL]->(:Route {repoId: $repoId})')) {
        return [
          {
            repoId: 'dev-frontend',
            nodeId: 'Method:pay',
            name: 'pay',
            filePath: 'src/pay.ts',
            calls: JSON.stringify([
              {
                method: 'POST',
                path: '/api/payments',
                environments: ['dev'],
                sourceLine: 8,
                confidence: 0.9,
              },
            ]),
          },
        ];
      }
      if (cypher.includes('cross_repo_http_calls_fts')) return [];
      return [];
    });
    setupTx();

    await runCrossRepoAssociation({ repoId: 'dev-provider', repoPath: '/repos/provider' });

    const inboundDelete = txWrites.find((w) => w.cypher.includes('to.id IN $coveredRouteIds'));
    expect(inboundDelete?.params.coveredRouteIds).toEqual(['Route:POST /api/orders']);
    expect(inboundDelete?.params.sources).toEqual([
      { repoId: 'dev-frontend', nodeId: 'Method:pay' },
    ]);
  });

  it('uses wildcard method when the Route node has no method so POST inbound is kept', async () => {
    vi.mocked(HttpRouteExtractor.prototype.extract).mockResolvedValue([
      providerContract({
        contractId: 'http::GET::/api/orders',
        meta: {
          method: 'GET',
          path: '/api/orders',
          rawPath: '/api/orders',
          routeId: 'Route:GET /api/orders',
          line: 4,
        },
      }),
    ] as any);
    vi.mocked(executeReadCypher).mockImplementation(async (cypher: string) => {
      if (cypher.includes('MATCH (r:Route {repoId: $repoId})')) {
        return [
          {
            routeId: 'Route:GET /api/orders',
            rawPath: '/api/orders',
            method: '',
            filePath: 'src/orders.ts',
            normalizedPath: '/api/orders',
          },
        ];
      }
      if (cypher.includes('cross_repo_http_calls_fts')) {
        return [
          {
            repoId: 'dev-frontend',
            nodeId: 'Method:submit',
            name: 'submit',
            filePath: 'src/submit.ts',
            calls: JSON.stringify([
              {
                method: 'POST',
                path: '/api/orders',
                environments: ['dev'],
                sourceLine: 11,
                confidence: 0.9,
              },
            ]),
          },
        ];
      }
      return [];
    });
    setupTx();

    const summary = await runCrossRepoAssociation({
      repoId: 'dev-provider',
      repoPath: '/repos/provider',
    });

    expect(summary.edges).toBe(1);
    const edgeWrite = txWrites.find((w) => w.cypher.includes('MERGE (from)-[r:CROSS_REPO_CALL]'));
    expect(edgeWrite?.params.edges[0]).toMatchObject({
      fromRepoId: 'dev-frontend',
      fromId: 'Method:submit',
      toRepoId: 'dev-provider',
      toId: 'Route:GET /api/orders',
    });
  });

  it('preserves old edges when inbound fulltext lookup fails', async () => {
    vi.mocked(HttpRouteExtractor.prototype.extract).mockResolvedValue([
      providerContract({
        contractId: 'http::POST::/api/orders',
        meta: {
          method: 'POST',
          path: '/api/orders',
          rawPath: '/api/orders',
          routeId: 'Route:POST /api/orders',
        },
      }),
    ] as any);
    vi.mocked(executeReadCypher).mockImplementation(async (cypher: string) => {
      if (cypher.includes('MATCH (r:Route {repoId: $repoId})')) {
        return [
          {
            routeId: 'Route:POST /api/orders',
            rawPath: '/api/orders',
            method: 'POST',
            filePath: 'src/OrderController.java',
            normalizedPath: '',
          },
        ];
      }
      if (cypher.includes('cross_repo_http_calls_fts')) {
        throw new Error('fulltext index unavailable');
      }
      return [];
    });
    setupTx();

    await expect(
      runCrossRepoAssociation({ repoId: 'dev-order-service', repoPath: '/repos/order' }),
    ).rejects.toThrow('fulltext index unavailable');
    expect(withNeo4jSession).not.toHaveBeenCalled();
  });

  it('propagates transaction failure without committing partial writes', async () => {
    vi.mocked(HttpRouteExtractor.prototype.extract).mockResolvedValue([
      providerContract(),
      consumerContract(),
    ] as any);
    vi.mocked(executeReadCypher).mockImplementation(async (cypher: string) => {
      if (cypher.includes('MATCH (r:Route {repoId: $repoId})')) {
        return [
          {
            routeId: 'Route:POST /order/create',
            rawPath: '/order/create',
            method: 'POST',
            filePath: 'src/routes.ts',
            normalizedPath: '',
          },
        ];
      }
      if (cypher.includes('r.repoId <> $repoId AND r.normalizedPath IN $paths')) {
        return [globalOrderProvider];
      }
      return [];
    });
    const { executeWrite } = setupTx();
    failOnCypher = 'MERGE (from)-[r:CROSS_REPO_CALL]';

    await expect(
      runCrossRepoAssociation({ repoId: 'dev-mall-frontend', repoPath: '/repos/mall' }),
    ).rejects.toThrow('tx failed');
    expect(executeWrite).toHaveBeenCalledTimes(1);
    expect(withNeo4jSession).toHaveBeenCalledTimes(1);
  });
});
