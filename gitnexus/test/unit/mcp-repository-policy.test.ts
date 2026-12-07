import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { LocalBackend, type RepoListing } from '../../src/mcp/local/local-backend.js';
import { createMcpRepositoryPolicy } from '../../src/mcp/repository-policy.js';
import { createMCPServer } from '../../src/mcp/server.js';
import { createStreamableHttpHandler, startMcpHttpServer } from '../../src/mcp/http-transport.js';
import { mountMCPEndpoints } from '../../src/server/mcp-http.js';

const REPOS: RepoListing[] = [
  {
    name: 'Alpha',
    path: '/repos/alpha',
    indexedAt: '2026-01-01',
    lastCommit: 'a'.repeat(40),
  },
  {
    name: 'Beta',
    path: '/repos/beta',
    indexedAt: '2026-01-02',
    lastCommit: 'b'.repeat(40),
  },
  {
    name: 'Duplicate',
    path: '/repos/duplicate-one',
    indexedAt: '2026-01-03',
    lastCommit: 'c'.repeat(40),
  },
  {
    name: 'duplicate',
    path: '/repos/duplicate-two',
    indexedAt: '2026-01-04',
    lastCommit: 'd'.repeat(40),
  },
];

let home: string;
beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-list-policy-'));
  const entries = await Promise.all(
    REPOS.map(async (repo) => {
      const storagePath = path.join(home, path.basename(repo.path));
      await fs.mkdir(storagePath);
      await fs.writeFile(path.join(storagePath, 'lbug'), '');
      await fs.writeFile(
        path.join(storagePath, 'gitnexus.json'),
        JSON.stringify({ repoPath: repo.path, storagePath }),
      );
      return { ...repo, storagePath, remoteUrl: 'https://example.org/shared.git' };
    }),
  );
  await fs.writeFile(path.join(home, 'registry.json'), JSON.stringify(entries));
});
beforeEach(() => {
  vi.stubEnv('GITNEXUS_HOME', home);
});
afterAll(async () => fs.rm(home, { recursive: true, force: true }));

function createBackend(repos: RepoListing[] = REPOS) {
  const backend = Object.assign(new LocalBackend(), {
    countRepos: vi.fn().mockResolvedValue(repos.length),
    cachedRepoCount: vi.fn().mockReturnValue(repos.length),
    callTool: vi.fn().mockImplementation(async (name: string, args: Record<string, unknown>) => ({
      name,
      args,
    })),
    resolveRepo: vi.fn().mockImplementation(async (repo?: string) => ({
      name: repos.find((entry) => entry.path === repo)?.name ?? repo ?? repos[0]?.name,
      repoPath: repo ?? repos[0]?.path,
      lastCommit: 'a'.repeat(40),
    })),
    selectToolRepository: vi.fn().mockImplementation(async (repo?: string) => ({
      name: repos.find((entry) => entry.path === repo)?.name ?? repo ?? repos[0]?.name,
      repoPath: repo ?? repos[0]?.path,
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
  if (repos !== REPOS) {
    // 官方测试依赖真实 registry 提供分页与 siblings；请求范围测试传入独立仓库集合，
    // 这里让列表接口基于该集合模拟同样的可见性过滤与分页。
    Object.assign(backend, {
      listRepos: vi.fn().mockImplementation(async (visible?: (repoPath: string) => boolean) =>
        repos.filter((repo) => (visible ? visible(repo.path) : true)).map((repo) => ({ ...repo })),
      ),
      listReposPage: vi.fn().mockImplementation(
        async (
          params?: { limit?: unknown; offset?: unknown } | null,
          visible?: (repoPath: string) => boolean,
        ) => {
          const limit = typeof params?.limit === 'number' ? params.limit : 50;
          const offset = typeof params?.offset === 'number' ? params.offset : 0;
          const visibleRepos = repos
            .filter((repo) => (visible ? visible(repo.path) : true))
            .map((repo) => ({ ...repo }))
            .sort((a, b) => {
              const an = a.name.toLowerCase();
              const bn = b.name.toLowerCase();
              if (an !== bn) return an < bn ? -1 : 1;
              return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
            });
          const page = visibleRepos.slice(offset, offset + limit);
          const hasMore = offset + page.length < visibleRepos.length;
          return {
            repositories: page,
            pagination: {
              total: visibleRepos.length,
              limit,
              offset,
              returned: page.length,
              hasMore,
              ...(hasMore ? { nextOffset: offset + page.length } : {}),
            },
          };
        },
      ),
    });
  }
  return backend;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('MCP request repository scope', () => {
  const MAPPED_REPOS: RepoListing[] = [
    { name: 'dev-oanew', path: '/repos/dev-oanew', indexedAt: '2026-01-01', lastCommit: '1'.repeat(40) },
    { name: 'dev-oa-stock', path: '/repos/dev-oa-stock', indexedAt: '2026-01-02', lastCommit: '2'.repeat(40) },
    { name: 'oanew', path: '/repos/oanew', indexedAt: '2026-01-03', lastCommit: '3'.repeat(40) },
    { name: 'oa-stock', path: '/repos/oa-stock', indexedAt: '2026-01-04', lastCommit: '4'.repeat(40) },
  ];

  it('resolves dynamic project/environment candidates and tolerates a missing candidate', async () => {
    const repos: RepoListing[] = [
      {
        name: 'jiuji-m',
        path: '/repos/jiuji-m',
        indexedAt: '2026-01-01',
        lastCommit: '5'.repeat(40),
      },
      {
        name: 'dev-oa-stock',
        path: '/repos/dev-oa-stock',
        indexedAt: '2026-01-02',
        lastCommit: '6'.repeat(40),
      },
    ];
    const backend = createBackend(repos);
    const policy = await createMcpRepositoryPolicy(backend, {});

    const scoped = policy.forRequestScope({ projects: ' JIUJI-M ', env: 'pro, dev' });

    expect((await scoped.scopeBackend(backend).listRepos()).map((repo) => repo.name)).toEqual([
      'jiuji-m',
    ]);
  });

  it('uses the shared environment allowlist and maps iteng projects to iteng-prefixed repositories', async () => {
    vi.stubEnv('GITNEXUS_WEBHOOK_ALLOWED_ENVS', 'dev,pro,iteng');
    const backend = createBackend([
      {
        name: 'iteng-saasoanew',
        path: '/repos/iteng-saasoanew',
        indexedAt: '2026-01-01',
        lastCommit: '7'.repeat(40),
      },
    ]);
    const policy = await createMcpRepositoryPolicy(backend, {});

    expect(
      (await policy.forRequestScope({ projects: 'saasoanew', env: 'iteng' }).scopeBackend(backend).listRepos()).map(
        (repo) => repo.name,
      ),
    ).toEqual(['iteng-saasoanew']);
  });

  it('rejects an environment that is not in the shared allowlist', async () => {
    vi.stubEnv('GITNEXUS_WEBHOOK_ALLOWED_ENVS', 'dev,pro');
    const policy = await createMcpRepositoryPolicy(createBackend(), {});

    expect(() => policy.forRequestScope({ env: 'iteng' })).toThrow(
      /unknown environment: iteng/i,
    );
  });

  it('does not require projects when environment is provided', async () => {
    const repos: RepoListing[] = [
      {
        name: 'jiuji-m',
        path: '/repos/jiuji-m',
        indexedAt: '2026-01-01',
        lastCommit: '7'.repeat(40),
      },
      {
        name: 'dev-jiuji-m',
        path: '/repos/dev-jiuji-m',
        indexedAt: '2026-01-02',
        lastCommit: '8'.repeat(40),
      },
      {
        name: 'other',
        path: '/repos/other',
        indexedAt: '2026-01-03',
        lastCommit: '9'.repeat(40),
      },
    ];
    const backend = createBackend(repos);
    const policy = await createMcpRepositoryPolicy(backend, {});

    expect(
      (await policy.forRequestScope({ env: 'dev' }).scopeBackend(backend).listRepos()).map(
        (repo) => repo.name,
      ),
    ).toEqual(['dev-jiuji-m']);
  });

  it('rejects a project when none of its generated candidates are indexed', async () => {
    const backend = createBackend([
      {
        name: 'jiuji-m',
        path: '/repos/jiuji-m',
        indexedAt: '2026-01-01',
        lastCommit: 'a'.repeat(40),
      },
    ]);
    const policy = await createMcpRepositoryPolicy(backend, {});

    expect(() =>
      policy.forRequestScope({ projects: 'missing-project', env: 'dev,pro' }),
    ).toThrow(/unknown project|no repositories match/i);
  });

  it('maps projects and env headers to the explicit repository matrix', async () => {
    const policy = await createMcpRepositoryPolicy(createBackend(MAPPED_REPOS), {});

    const scoped = policy.forRequestScope({ projects: ' OANEW, oa-stock ', env: ' DEV ' });

    expect((await scoped.scopeBackend(createBackend(MAPPED_REPOS)).listRepos()).map((repo) => repo.name)).toEqual([
      'dev-oanew',
      'dev-oa-stock',
    ]);
  });

  it('treats a missing header dimension as a wildcard and rejects invalid values', async () => {
    const backend = createBackend(MAPPED_REPOS);
    const policy = await createMcpRepositoryPolicy(backend, {});

    expect(
      (await policy.forRequestScope({ env: 'pro' }).scopeBackend(backend).listRepos()).map(
        (repo) => repo.name,
      ),
    ).toEqual(['oanew', 'oa-stock']);
    expect(
      (await policy.forRequestScope({ projects: 'oa-stock' }).scopeBackend(backend).listRepos()).map(
        (repo) => repo.name,
      ),
    ).toEqual(['dev-oa-stock', 'oa-stock']);

    expect(() => policy.forRequestScope({ projects: 'unknown' })).toThrow(/unknown project/i);
    expect(() => policy.forRequestScope({ env: 'staging' })).toThrow(/unknown environment/i);
    expect(() => policy.forRequestScope({ projects: 'oanew,,oa-stock' })).toThrow(/empty/i);
    expect(() => policy.forRequestScope({ projects: '*' })).toThrow(/invalid/i);
  });

  it('intersects request scope with the global allowlist and keeps an empty intersection addressable', async () => {
    const backend = createBackend(MAPPED_REPOS);
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'dev-oanew,oa-stock',
    });

    const scoped = policy.forRequestScope({ projects: 'oanew,oa-stock', env: 'pro' });
    expect((await scoped.scopeBackend(backend).listRepos()).map((repo) => repo.name)).toEqual([
      'oa-stock',
    ]);

    const emptyScope = policy.forRequestScope({ projects: 'oanew', env: 'pro' }).scopeBackend(backend);
    await expect(emptyScope.listRepos()).resolves.toEqual([]);
    await expect(emptyScope.callTool('query', { search_query: 'auth' })).resolves.toMatchObject({
      repos: [],
      per_repo: [],
      warnings: [{ code: 'no_authorized_repos' }],
    });
    await expect(emptyScope.callTool('context', { name: 'auth' })).rejects.toThrow(
      /no repositories match/i,
    );
  });

  it('lets list_repos(isAll=true) inspect all index entries without widening tool scope', async () => {
    const backend = createBackend(MAPPED_REPOS);
    const policy = await createMcpRepositoryPolicy(backend, {});
    const scoped = policy.forRequestScope({ env: 'pro' }).scopeBackend(backend);

    const all = (await scoped.callTool('list_repos', { isAll: true })) as {
      repositories: RepoListing[];
    };
    expect(all.repositories.map((repo) => repo.name)).toEqual([
      'dev-oa-stock',
      'dev-oanew',
      'oa-stock',
      'oanew',
    ]);
    await expect(scoped.callTool('query', { search_query: 'auth', repo: 'dev-oanew' })).rejects.toThrow(
      /not available/i,
    );
  });
});

describe('MCP repository policy', () => {
  it('trims, resolves, and deduplicates configured repository specifiers', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: ' Alpha, /repos/beta, alpha, /repos/alpha ',
      GITNEXUS_MCP_DEFAULT_REPO: ' ALPHA ',
    });
    const scoped = policy.scopeBackend(backend);

    const repos = await scoped.listRepos();
    expect(repos.map((repo) => repo.name)).toEqual(['Alpha', 'Beta']);

    await scoped.callTool('query', { search_query: 'auth' });
    // 省略 repo 的 query 复用官方数组模式，一次调用传入去重后的授权仓库列表。
    expect(backend.callTool).toHaveBeenCalledTimes(1);
    expect(backend.callTool).toHaveBeenCalledWith(
      'query',
      {
        search_query: 'auth',
        repo: ['/repos/alpha', '/repos/beta'],
      },
      { internalRepositoryFanout: true },
    );
    await scoped.callTool('context', { name: 'auth', repo: ' beta ' });
    expect(backend.callTool).toHaveBeenLastCalledWith('context', {
      name: 'auth',
      repo: '/repos/beta',
    });
  });

  it('filters list_repos before applying pagination and totals', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: '/repos/duplicate-two,Alpha',
    });
    const scoped = policy.scopeBackend(backend);

    const params = { limit: 1, offset: 0 };
    const page = await scoped.listReposPage(params, () => true);
    expect(page.repositories.map((repo) => repo.name)).toEqual(['Alpha']);
    expect(page.repositories[0]?.siblings?.map((repo) => repo.path)).toEqual([
      '/repos/duplicate-two',
    ]);
    expect(page.pagination).toMatchObject({
      total: 2,
      returned: 1,
      hasMore: true,
      nextOffset: 1,
    });
    await expect(scoped.callTool('list_repos', params)).resolves.toEqual(page);
    const second = await scoped.listReposPage({ ...params, offset: 1 });
    expect(second.repositories.map((repo) => repo.path)).toEqual(['/repos/duplicate-two']);
    expect(second.pagination.hasMore).toBe(false);
    await expect(scoped.listReposPage({ ...params, offset: 2 })).resolves.toMatchObject({
      repositories: [],
      pagination: { total: 2, returned: 0, hasMore: false },
    });
    const onlyAlpha = vi.fn((path: string) => path === '/repos/alpha');
    const narrowed = await scoped.listRepos(onlyAlpha);
    expect(narrowed.map((repo) => repo.name)).toEqual(['Alpha']);
    expect(narrowed[0]?.siblings).toBeUndefined();
    expect(onlyAlpha.mock.calls.flat()).not.toContain('/repos/duplicate-one');
    expect(backend.callTool).not.toHaveBeenCalled();
  });

  it('uses the only allowed repository as the implicit default', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'Beta',
    });
    await policy.scopeBackend(backend).callTool('search', { query: 'auth' });
    expect(backend.callTool).toHaveBeenCalledWith('search', {
      query: 'auth',
      repo: '/repos/beta',
    });
  });

  it('treats an omitted query as the only allowed repository', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'Beta',
    });
    const scoped = policy.scopeBackend(backend);
    await scoped.callTool('query', { search_query: 'auth' });
    await scoped.callTool('query', { search_query: 'auth', repo: 'Beta' });
    expect(vi.mocked(backend.callTool).mock.calls[0]).toEqual(
      vi.mocked(backend.callTool).mock.calls[1],
    );
    expect(backend.callTool).toHaveBeenNthCalledWith(1, 'query', {
      search_query: 'auth',
      repo: '/repos/beta',
    });
  });

  it('allows query without repo to aggregate all allowed repositories', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'Alpha,Beta',
    });
    const scoped = policy.scopeBackend(backend);

    const result = await scoped.callTool('query', { search_query: 'auth' });
    expect(backend.callTool).toHaveBeenCalledTimes(1);
    expect(backend.callTool).toHaveBeenCalledWith(
      'query',
      {
        search_query: 'auth',
        repo: ['/repos/alpha', '/repos/beta'],
      },
      { internalRepositoryFanout: true },
    );
    expect(result).toMatchObject({
      name: 'query',
      args: { search_query: 'auth', repo: ['/repos/alpha', '/repos/beta'] },
    });
  });

  it.each(['', []])(
    'treats an adapter-materialized empty query repo as authorization-wide aggregation: %j',
    async (repo) => {
      const backend = createBackend();
      const policy = await createMcpRepositoryPolicy(backend, {
        GITNEXUS_MCP_ALLOWED_REPOS: 'Alpha,Beta',
      });
      await policy.scopeBackend(backend).callTool('query', { search_query: 'auth', repo });
      expect(backend.callTool).toHaveBeenCalledWith(
        'query',
        { search_query: 'auth', repo: ['/repos/alpha', '/repos/beta'] },
        { internalRepositoryFanout: true },
      );
    },
  );

  it.each([null, '   '])('rejects an invalid empty query repo: %j', async (repo) => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'Alpha,Beta',
    });
    await expect(
      policy.scopeBackend(backend).callTool('query', { search_query: 'auth', repo }),
    ).rejects.toThrow(/query\.repo must be a non-empty indexed repository name or path/);
    expect(backend.callTool).not.toHaveBeenCalled();
  });

  it('keeps the client-supplied array cap at ten entries', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'Alpha,Beta',
    });
    await expect(
      policy.scopeBackend(backend).callTool('query', {
        search_query: 'auth',
        repo: Array.from({ length: 11 }, (_, index) => `/repos/r${index}`),
      }),
    ).rejects.toThrow(/between 1 and 10/);
    expect(backend.callTool).not.toHaveBeenCalled();
  });

  it('aligns unrestricted schema with the refreshed snapshot when count and cache diverge', async () => {
    const backend = createBackend();
    vi.mocked(backend.countRepos).mockResolvedValue(2);
    vi.mocked(backend.cachedRepoCount).mockReturnValue(1);
    const policy = await createMcpRepositoryPolicy(backend, {});
    await expect(policy.toolSchemaRepoRequirements(backend)).resolves.toEqual({
      readOnlyRequiresRepo: false,
      mutatingRequiresRepo: false,
    });
    expect(backend.selectToolRepository).toHaveBeenCalledWith(undefined, undefined, {
      allowCwdDefault: true,
      refreshRegistry: true,
    });
  });

  it('keeps restricted schemas explicit when a multi-repo allowlist listing shrinks', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'Alpha,Beta',
    });
    const alpha = REPOS[0];
    if (!alpha) throw new Error('Alpha fixture is required');
    vi.spyOn(backend, 'listRepos').mockResolvedValue([{ ...alpha }]);

    await expect(policy.toolSchemaRepoRequirements(backend)).resolves.toEqual({
      readOnlyRequiresRepo: true,
      mutatingRequiresRepo: true,
    });
    // 列表收缩后，省略 repo 的 query 仍按当前授权范围走官方数组模式。
    await policy.scopeBackend(backend).callTool('query', { search_query: 'auth' });
    expect(backend.callTool).toHaveBeenCalledWith(
      'query',
      {
        search_query: 'auth',
        repo: ['/repos/alpha', '/repos/beta'],
      },
      { internalRepositoryFanout: true },
    );
  });

  it('fails startup when the default is outside the allowlist after canonical resolution', async () => {
    const backend = createBackend();
    await expect(
      createMcpRepositoryPolicy(backend, {
        GITNEXUS_MCP_ALLOWED_REPOS: 'Alpha',
        GITNEXUS_MCP_DEFAULT_REPO: 'Beta',
      }),
    ).rejects.toThrow(/default repository is not in the configured allowlist/i);
  });

  it.each([
    [{ GITNEXUS_MCP_ALLOWED_REPOS: 'Missing' }, 'invalid'],
    [{ GITNEXUS_MCP_ALLOWED_REPOS: 'Duplicate' }, 'ambiguous'],
    [{ GITNEXUS_MCP_DEFAULT_REPO: 'Duplicate' }, 'ambiguous'],
  ])('fails startup with a sanitized %s configuration error (case %#)', async (env, reason) => {
    const backend = createBackend();
    let message = '';
    try {
      await createMcpRepositoryPolicy(backend, env);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(new RegExp(reason, 'i'));
    expect(message).not.toContain('/repos/');
    expect(message).not.toContain('Alpha');
    expect(message).not.toContain('Beta');
  });

  it('allows a duplicate-name repository when configured by its unique path', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: '/repos/duplicate-two',
      GITNEXUS_MCP_DEFAULT_REPO: '/repos/duplicate-two',
    });
    await policy.scopeBackend(backend).callTool('overview', {});
    expect(backend.callTool).toHaveBeenCalledWith('overview', { repo: '/repos/duplicate-two' });
  });

  it('rejects hidden and ambiguous selections without revealing registry contents', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'Alpha',
    });
    const scoped = policy.scopeBackend(backend);

    for (const repo of ['Beta', 'Duplicate', '/repos/duplicate-two']) {
      await expect(scoped.callTool('context', { name: 'auth', repo })).rejects.toThrow(
        /repository is not available through this MCP server/i,
      );
    }
    expect(backend.callTool).not.toHaveBeenCalled();
  });

  it('enforces the policy on resources and group methods', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'Alpha',
    });
    const scoped = policy.scopeBackend(backend);

    await expect(scoped.resolveRepo('Beta')).rejects.toThrow(/not available/i);
    await expect(scoped.selectToolRepository('Beta')).rejects.toThrow(/not available/i);
    await expect(scoped.readGroupStatusResource('portfolio')).rejects.toThrow(
      /group.*unavailable/i,
    );
    await expect(scoped.readGroupContractsResource('portfolio', {})).rejects.toThrow(
      /group.*unavailable/i,
    );
    await expect(scoped.callTool('group_list', {})).rejects.toThrow(/group.*unavailable/i);
    await expect(
      scoped.callTool('query', { repo: '@portfolio', search_query: 'auth' }),
    ).rejects.toThrow(/group.*unavailable/i);
    expect(backend.readGroupStatusResource).not.toHaveBeenCalled();
  });

  it('enforces the allowlist on repo-scoped query methods without the resource guard', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'Alpha',
    });
    const scoped = policy.scopeBackend(backend);

    expect(() => scoped.queryClusters('Beta')).toThrow(/not available/i);
    expect(() => scoped.queryProcesses('Beta')).toThrow(/not available/i);
    expect(() => scoped.queryClusterDetail('area', 'Beta')).toThrow(/not available/i);
    expect(() => scoped.queryProcessDetail('proc', 'Beta')).toThrow(/not available/i);

    await scoped.queryClusters();
    expect(backend.queryClusters).toHaveBeenCalledWith('/repos/alpha', undefined);
    await scoped.queryClusterDetail('area');
    expect(backend.queryClusterDetail).toHaveBeenCalledWith('area', '/repos/alpha');
  });

  it.each(['GITNEXUS://GROUP/acme/status', 'gitnexus://user@group/acme/status'])(
    'rejects disguised group resource URI %s',
    async (uri) => {
      const backend = createBackend();
      const policy = await createMcpRepositoryPolicy(backend, {
        GITNEXUS_MCP_ALLOWED_REPOS: 'Alpha',
      });
      expect(() => policy.assertResourceUri(uri)).toThrow(/group.*unavailable/i);
    },
  );

  it.each([{ GITNEXUS_MCP_ALLOWED_REPOS: '   ' }, { GITNEXUS_MCP_DEFAULT_REPO: '   ' }])(
    'fails closed for explicitly blank repository configuration (case %#)',
    async (env) => {
      await expect(createMcpRepositoryPolicy(createBackend(), env)).rejects.toThrow(
        /must not be blank/i,
      );
    },
  );

  it('is transparent when no repository policy is configured', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {});
    await policy.scopeBackend(backend).callTool('query', { search_query: 'auth' });
    expect(backend.callTool).toHaveBeenCalledWith('query', { search_query: 'auth' });
    expect(await policy.scopeBackend(backend).listRepos()).toHaveLength(REPOS.length);
  });

  it('uses a configured default without restricting explicit dynamic selections', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_DEFAULT_REPO: 'Alpha',
    });
    const scoped = policy.scopeBackend(backend);

    await scoped.callTool('query', { search_query: 'auth' });
    expect(backend.callTool).toHaveBeenLastCalledWith('query', {
      search_query: 'auth',
      repo: '/repos/alpha',
    });

    await scoped.callTool('query', { search_query: 'auth', repo: 'newly-indexed' });
    expect(backend.callTool).toHaveBeenLastCalledWith('query', {
      search_query: 'auth',
      repo: 'newly-indexed',
    });
    await expect(scoped.callTool('list_repos', { limit: 1, offset: 1 })).resolves.toMatchObject({
      repositories: [{ name: 'Beta' }],
      pagination: { total: REPOS.length },
    });
  });

  it('enforces one policy across MCP tools, aliases, discovery, and resources', async () => {
    const backend = createBackend();
    const policy = await createMcpRepositoryPolicy(backend, {
      GITNEXUS_MCP_ALLOWED_REPOS: 'Alpha',
      GITNEXUS_MCP_DEFAULT_REPO: 'Alpha',
    });
    const server = createMCPServer(backend, { repositoryPolicy: policy });
    const client = new Client({ name: 'repo-policy-client', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).not.toContain('group_list');
      expect(tools.tools.map((tool) => tool.name)).not.toContain('group_sync');
      for (const tool of tools.tools) {
        expect(tool.description).not.toMatch(/GROUP MODE|CROSS-REPO|@<groupName>/);
      }

      const templates = await client.listResourceTemplates();
      expect(
        templates.resourceTemplates.every((item) => !item.uriTemplate.includes('/group/')),
      ).toBe(true);

      const repos = await client.callTool({ name: 'list_repos', arguments: {} });
      const reposText = (repos.content[0] as { text: string }).text;
      expect(reposText).toContain('Alpha');
      expect(reposText).not.toContain('Beta');
      expect(reposText).not.toContain('Duplicate');

      const query = await client.callTool({
        name: 'query',
        arguments: { search_query: 'auth' },
      });
      expect(query.isError).not.toBe(true);
      expect(backend.callTool).toHaveBeenLastCalledWith('query', {
        search_query: 'auth',
        repo: '/repos/alpha',
      });

      const hiddenAlias = await client.callTool({
        name: 'search',
        arguments: { query: 'auth', repo: 'Beta' },
      });
      expect(hiddenAlias.isError).toBe(true);
      expect((hiddenAlias.content[0] as { text: string }).text).toMatch(/not available/i);

      const reposResource = await client.readResource({ uri: 'gitnexus://repos' });
      const resourceText = (reposResource.contents[0] as { text: string }).text;
      expect(resourceText).toContain('Alpha');
      expect(resourceText).not.toContain('Beta');

      const setupResource = await client.readResource({ uri: 'gitnexus://setup' });
      const setupText = (setupResource.contents[0] as { text: string }).text;
      expect(setupText).toContain('Alpha');
      expect(setupText).not.toContain('Beta');

      const hiddenResource = await client.readResource({
        uri: 'gitnexus://repo/Beta/schema',
      });
      expect((hiddenResource.contents[0] as { text: string }).text).toMatch(/not available/i);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('refuses direct server construction when configured policy was not prevalidated', () => {
    vi.stubEnv('GITNEXUS_MCP_ALLOWED_REPOS', 'Alpha');
    expect(() => createMCPServer(createBackend())).toThrow(/must be validated/i);
  });

  it('fails standalone HTTP startup before binding when registry policy is invalid', async () => {
    vi.stubEnv('GITNEXUS_MCP_ALLOWED_REPOS', 'Missing');
    await expect(
      startMcpHttpServer(createBackend(), { host: '127.0.0.1', port: 0 }),
    ).rejects.toThrow(/invalid repository selection/i);
  });

  it('fails embedded HTTP startup before registering a route when policy is invalid', async () => {
    vi.stubEnv('GITNEXUS_MCP_ALLOWED_REPOS', 'Missing');
    const app = { all: vi.fn() };

    await expect(mountMCPEndpoints(app as never, createBackend())).rejects.toThrow(
      /invalid repository selection/i,
    );
    expect(app.all).not.toHaveBeenCalled();
  });

  it('rejects a custom HTTP server factory that would bypass configured policy', () => {
    vi.stubEnv('GITNEXUS_MCP_ALLOWED_REPOS', 'Alpha');
    expect(() =>
      createStreamableHttpHandler(createBackend(), {
        createServer: () => createMCPServer(createBackend()),
      }),
    ).toThrow(/cannot bypass configured repository policy/i);
  });
});
