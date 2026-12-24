import { describe, expect, it, vi } from 'vitest';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { createMcpRepositoryPolicy } from '../../src/mcp/repository-policy.js';

const repositories = [
  { name: 'dev-alpha', path: '/repos/alpha', indexedAt: '2026-01-01', lastCommit: 'a' },
  { name: 'dev-beta', path: '/repos/beta', indexedAt: '2026-01-01', lastCommit: 'b' },
  { name: 'dev-gamma', path: '/repos/gamma', indexedAt: '2026-01-01', lastCommit: 'c' },
];

function provider(repoId: string) {
  return {
    repoId,
    routeId: `Route:GET /api/orders:${repoId}`,
    method: 'GET',
    path: '/api/orders',
    rawPath: '/api/orders',
    serviceName: 'ORDER-SERVICE',
    environment: 'dev',
    filePath: 'src/routes.ts',
  };
}

function caller(repoId: string, targetRepoId: string) {
  return {
    repoId,
    nodeId: `Method:call:${repoId}`,
    name: 'call',
    kind: 'Method',
    filePath: 'src/api.ts',
    method: 'GET',
    matchType: 'path_unique',
    confidence: 0.75,
    sourceLine: 1,
    updatedAt: '2026-12-24T00:00:00.000Z',
    targetRepoId,
    targetRouteId: `Route:GET /api/orders:${targetRepoId}`,
    targetMethod: 'GET',
    targetPath: '/api/orders',
    targetRawPath: '/api/orders',
    targetServiceName: 'ORDER-SERVICE',
  };
}

function createBackend(payload: unknown) {
  return Object.assign(new LocalBackend(), {
    countRepos: vi.fn().mockResolvedValue(repositories.length),
    cachedRepoCount: vi.fn().mockReturnValue(repositories.length),
    listRepos: vi.fn(async () => repositories),
    callTool: vi.fn(async () => payload),
    resolveRepo: vi.fn(async (repo?: string) => ({
      name: repositories.find((entry) => entry.path === repo)?.name ?? repo ?? repositories[0]!.name,
      repoPath: repo ?? repositories[0]!.path,
      lastCommit: 'a'.repeat(40),
    })),
    selectToolRepository: vi.fn(async (repo?: string) => ({
      name: repositories.find((entry) => entry.path === repo)?.name ?? repo ?? repositories[0]!.name,
      repoPath: repo ?? repositories[0]!.path,
      lastCommit: 'a'.repeat(40),
    })),
    getContext: vi.fn().mockReturnValue(null),
    queryClusters: vi.fn().mockResolvedValue({ clusters: [] }),
    queryProcesses: vi.fn().mockResolvedValue({ processes: [] }),
    queryClusterDetail: vi.fn().mockResolvedValue({ error: 'not found' }),
    queryProcessDetail: vi.fn().mockResolvedValue({ error: 'not found' }),
    readGroupContractsResource: vi.fn().mockResolvedValue('contracts'),
    readGroupStatusResource: vi.fn().mockResolvedValue('status'),
  });
}

const payload = {
  processes: [],
  process_symbols: [],
  definitions: [],
  matches: [],
  matched_repos: ['dev-alpha', 'dev-beta', 'dev-gamma'],
  per_repo: [],
  partial: false,
  cross_repo: {
    query: { method: 'GET', path: '/api/orders', serviceName: null, environments: [] },
    providers: [provider('dev-alpha'), provider('dev-beta'), provider('dev-gamma')],
    callers: [
      caller('dev-alpha', 'dev-beta'),
      caller('dev-beta', 'dev-gamma'),
      caller('dev-gamma', 'dev-alpha'),
    ],
    candidates: [provider('dev-beta')],
    ambiguous: true,
    associationStatus: { state: 'ready', queued: 0, updating: 0, ready: 1, failed: 0 },
  },
  associationStatus: { state: 'ready', queued: 0, updating: 0, ready: 1, failed: 0 },
};

describe('MCP repository policy cross-repo filtering', () => {
  it('filters cross_repo payload to the allowed repository without changing backend call args', async () => {
    const backend = createBackend(payload);
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'dev-alpha',
    });
    const scoped = policy.scopeBackend(backend);

    const result: any = await scoped.callTool('query', { search_query: 'GET /api/orders' });

    expect(backend.callTool).toHaveBeenCalledWith('query', {
      search_query: 'GET /api/orders',
      repo: '/repos/alpha',
    });
    expect(result.cross_repo.providers.map((p: any) => p.repoId)).toEqual(['dev-alpha']);
    expect(result.cross_repo.callers).toEqual([]);
    expect(result.cross_repo.candidates).toEqual([]);
    expect(result.cross_repo.ambiguous).toBe(false);
    expect(result.matched_repos).toEqual(['dev-alpha']);
  });

  it('keeps authorized candidates for context payloads without providers', async () => {
    const backend = createBackend({
      status: 'found',
      cross_repo: {
        incoming: [],
        outgoing: [],
        candidates: [
          {
            ...provider('dev-alpha'),
            matchType: 'path_unique',
            confidence: 0.75,
            reason: 'ambiguous',
          },
          {
            ...provider('dev-beta'),
            matchType: 'path_unique',
            confidence: 0.75,
            reason: 'ambiguous',
          },
        ],
        associationStatus: {
          repoId: 'dev-alpha',
          state: 'ready',
          attempts: 1,
          enqueuedAt: '2026-12-24T00:00:00.000Z',
        },
      },
    });
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'dev-alpha',
    });
    const scoped = policy.scopeBackend(backend);

    const result: any = await scoped.callTool('context', { name: 'handler' });

    expect(result.cross_repo.candidates.map((p: any) => p.repoId)).toEqual(['dev-alpha']);
    expect(result.cross_repo.associationStatus.repoId).toBe('dev-alpha');
  });

  it('filters impact and trace cross_repo views without clearing authorized candidates', async () => {
    const tracePayload = {
      status: 'ok',
      cross_repo: {
        from: {
          outgoing: [provider('dev-alpha'), provider('dev-beta')],
          candidates: [
            {
              ...provider('dev-alpha'),
              matchType: 'path_unique',
              confidence: 0.75,
              reason: 'ambiguous',
            },
            {
              ...provider('dev-beta'),
              matchType: 'path_unique',
              confidence: 0.75,
              reason: 'ambiguous',
            },
          ],
        },
        to: {
          incoming: [caller('dev-beta', 'dev-gamma'), caller('dev-gamma', 'dev-beta')],
        },
        associationStatus: {
          repoId: 'dev-alpha',
          state: 'ready',
          attempts: 1,
          enqueuedAt: '2026-12-24T00:00:00.000Z',
        },
      },
    };
    const backend = createBackend(tracePayload);
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'dev-alpha',
    });
    const scoped = policy.scopeBackend(backend);

    const result: any = await scoped.callTool('trace', { from: 'a', to: 'b' });

    expect(result.cross_repo.from.outgoing.map((p: any) => p.repoId)).toEqual(['dev-alpha']);
    expect(result.cross_repo.from.candidates.map((p: any) => p.repoId)).toEqual(['dev-alpha']);
    expect(result.cross_repo.to.incoming).toEqual([]);
  });

  it('filters internal fanout aggregation results as well', async () => {
    const backend = createBackend(payload);
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'dev-alpha,dev-beta',
    });
    const scoped = policy.scopeBackend(backend);

    const result: any = await scoped.callTool('query', { search_query: 'GET /api/orders' });

    expect(backend.callTool).toHaveBeenCalledWith(
      'query',
      {
        search_query: 'GET /api/orders',
        repo: ['/repos/alpha', '/repos/beta'],
      },
      { internalRepositoryFanout: true },
    );
    expect(result.cross_repo.providers.map((p: any) => p.repoId)).toEqual([
      'dev-alpha',
      'dev-beta',
    ]);
    expect(result.cross_repo.callers.map((c: any) => c.repoId)).toEqual(['dev-alpha']);
    expect(result.cross_repo.candidates.map((p: any) => p.repoId)).toEqual(['dev-beta']);
    expect(result.cross_repo.ambiguous).toBe(true);
    expect(result.matched_repos).toEqual(['dev-alpha', 'dev-beta']);
  });
});
