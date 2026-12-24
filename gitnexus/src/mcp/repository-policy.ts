import path from 'node:path';
import type { LocalBackend, McpToolCallContext } from './local/local-backend.js';
import { getAllowedEnvironments } from '../config/environment-policy.js';
import { INVALID_QUERY_REPOSITORY_MESSAGE } from './local/local-backend.js';
import { parseQueryRepositories } from './local/multi-repo-query.js';
import { scrubGroupDescription } from './read-only-policy.js';
import type { GITNEXUS_TOOLS } from './tools.js';

type GitNexusTool = (typeof GITNEXUS_TOOLS)[number];

const CANONICAL_ALLOWED = 'GITNEXUS_MCP_ALLOWED_REPOS';
const CANONICAL_DEFAULT = 'GITNEXUS_MCP_DEFAULT_REPO';
const NO_SCOPE_REPOSITORIES_MESSAGE =
  'No repositories match the MCP request scope available through this server.';

interface RawRepositoryPolicy {
  allowed?: string[];
  defaultRepo?: string;
}

interface ResolvedRepository {
  name: string;
  path: string;
  pathKey: string;
}

export interface McpRequestScopeHeaders {
  projects?: string | readonly string[];
  env?: string | readonly string[];
}

type RequestEnvironment = string;

function repositoryNameForEnvironment(project: string, environment: RequestEnvironment): string {
  return environment === 'pro' ? project : `${environment}-${project}`;
}

function repositoryMatchesEnvironment(
  repositoryName: string,
  environment: RequestEnvironment,
  configuredEnvironments: readonly RequestEnvironment[],
): boolean {
  const normalized = repositoryName.toLowerCase();
  if (environment !== 'pro') return normalized.startsWith(`${environment}-`);
  return !configuredEnvironments
    .filter((configuredEnvironment) => configuredEnvironment !== 'pro')
    .some((configuredEnvironment) => normalized.startsWith(`${configuredEnvironment}-`));
}

function parseRequestHeaderList(
  value: string | readonly string[] | undefined,
  headerName: 'projects' | 'env',
): string[] | undefined {
  if (value === undefined) return undefined;
  const rawValues = Array.isArray(value) ? value : [value];
  const entries = rawValues.flatMap((item) => item.split(','));
  if (entries.length === 0 || entries.some((entry) => entry.trim() === '')) {
    throw new Error(`MCP ${headerName} header contains an empty value.`);
  }
  return entries.map((entry) => entry.trim().toLowerCase());
}

function validateRequestScope(
  headers: McpRequestScopeHeaders,
): {
  projects?: string[];
  env?: RequestEnvironment[];
  allowedEnvironments: RequestEnvironment[];
} | undefined {
  const projects = parseRequestHeaderList(headers.projects, 'projects');
  const env = parseRequestHeaderList(headers.env, 'env');
  if (projects === undefined && env === undefined) return undefined;
  const allowedEnvironments = getAllowedEnvironments();

  for (const project of projects ?? []) {
    if (project === '*') {
      throw new Error('MCP projects header contains an invalid wildcard value.');
    }
  }
  for (const environment of env ?? []) {
    if (environment === '*') {
      throw new Error('MCP env header contains an invalid wildcard value.');
    }
    if (!allowedEnvironments.includes(environment)) {
      throw new Error('MCP env header contains an unknown environment: ' + environment + '.');
    }
  }
  return { projects, env: env as RequestEnvironment[] | undefined, allowedEnvironments };
}

function configuredValue(
  env: NodeJS.ProcessEnv,
  key: string,
): { key: string; value: string } | undefined {
  const value = env[key];
  return value === undefined ? undefined : { key, value };
}

function parseRepositoryPolicy(env: NodeJS.ProcessEnv): RawRepositoryPolicy {
  const allowedRaw = configuredValue(env, CANONICAL_ALLOWED);
  const defaultRaw = configuredValue(env, CANONICAL_DEFAULT);

  let allowed: string[] | undefined;
  if (allowedRaw) {
    allowed = allowedRaw.value
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (allowed.length === 0) throw new Error(`${allowedRaw.key} must not be blank.`);
  }

  let defaultRepo: string | undefined;
  if (defaultRaw) {
    defaultRepo = defaultRaw.value.trim();
    if (!defaultRepo) throw new Error(`${defaultRaw.key} must not be blank.`);
  }

  return { allowed, defaultRepo };
}

function normalizedPath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isAbsolutePath(value: string): boolean {
  return path.isAbsolute(value) || path.win32.isAbsolute(value);
}

function resolveSpecifier(
  specifier: string,
  registry: readonly ResolvedRepository[],
): { repo?: ResolvedRepository; reason?: 'invalid' | 'ambiguous' } {
  const trimmed = specifier.trim();
  const matches = isAbsolutePath(trimmed)
    ? registry.filter((repo) => repo.pathKey === normalizedPath(trimmed))
    : registry.filter((repo) => repo.name.toLowerCase() === trimmed.toLowerCase());

  if (matches.length === 0) return { reason: 'invalid' };
  if (matches.length > 1) return { reason: 'ambiguous' };
  return { repo: matches[0] };
}

function startupResolutionError(reason: 'invalid' | 'ambiguous'): Error {
  return new Error(
    reason === 'ambiguous'
      ? 'MCP repository configuration contains an ambiguous repository selection.'
      : 'MCP repository configuration contains an invalid repository selection.',
  );
}

function unavailableRepositoryError(): Error {
  return new Error('Repository is not available through this MCP server.');
}

function isEmptyQueryRepository(repo: unknown): boolean {
  return repo === '' || (Array.isArray(repo) && repo.length === 0);
}

function omitRepository(
  params: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!params) return params;
  const { repo: _repo, ...rest } = params;
  return rest;
}

function emptyAuthorizedQueryResult(): Record<string, unknown> {
  return {
    repos: [],
    processes: [],
    process_symbols: [],
    definitions: [],
    per_repo: [],
    partial: false,
    warnings: [{ code: 'no_authorized_repos' }],
  };
}

export class McpRepositoryPolicy {
  readonly restricted: boolean;
  readonly configured: boolean;

  private readonly registry: readonly ResolvedRepository[];
  private readonly allowed: readonly ResolvedRepository[];
  private readonly allowedPathKeys: ReadonlySet<string>;
  private readonly defaultRepo?: ResolvedRepository;
  private readonly uniqueAllowedContextNames: ReadonlySet<string>;

  static unrestricted(): McpRepositoryPolicy {
    return new McpRepositoryPolicy([], undefined, undefined);
  }

  constructor(
    registry: readonly ResolvedRepository[],
    allowed: readonly ResolvedRepository[] | undefined,
    defaultRepo: ResolvedRepository | undefined,
  ) {
    this.registry = registry;
    this.restricted = allowed !== undefined;
    this.configured = this.restricted || defaultRepo !== undefined;
    this.allowed = allowed ?? registry;
    this.allowedPathKeys = new Set(this.allowed.map((repo) => repo.pathKey));
    this.defaultRepo = defaultRepo;

    const registryNameCounts = new Map<string, number>();
    for (const repo of registry) {
      const name = repo.name.toLowerCase();
      registryNameCounts.set(name, (registryNameCounts.get(name) ?? 0) + 1);
    }
    this.uniqueAllowedContextNames = new Set(
      this.allowed
        .map((repo) => repo.name.toLowerCase())
        .filter((name) => registryNameCounts.get(name) === 1),
    );
  }

  forRequestScope(headers: McpRequestScopeHeaders): McpRepositoryPolicy {
    const scope = validateRequestScope(headers);
    if (!scope) return this;

    const environments = scope.env ?? scope.allowedEnvironments;
    const requestedNames = new Set<string>();
    if (scope.projects) {
      for (const project of scope.projects) {
        for (const environment of environments) {
          requestedNames.add(repositoryNameForEnvironment(project, environment));
        }
      }
    } else {
      for (const repo of this.registry) {
        if (
          environments.some((environment) =>
            repositoryMatchesEnvironment(repo.name, environment, scope.allowedEnvironments),
          )
        ) {
          requestedNames.add(repo.name.toLowerCase());
        }
      }
    }

    const registeredNames = new Set(this.registry.map((repo) => repo.name.toLowerCase()));
    if (scope.projects && ![...requestedNames].some((name) => registeredNames.has(name))) {
      throw new Error('MCP projects header contains an unknown project: ' + scope.projects.join(', ') + '.');
    }

    const allowed = this.registry.filter(
      (repo) =>
        requestedNames.has(repo.name.toLowerCase()) && this.allowedPathKeys.has(repo.pathKey),
    );
    if (allowed.length === 0) {
      // Keep the session addressable so query can report an empty authorized
      // scope; every other repo-scoped entry point still fails closed.
      return new McpRepositoryPolicy(this.registry, [], undefined);
    }

    const defaultRepo = this.defaultRepo && allowed.some((repo) => repo.pathKey === this.defaultRepo?.pathKey)
      ? this.defaultRepo
      : undefined;
    return new McpRepositoryPolicy(this.registry, allowed, defaultRepo);
  }

  private resolveRuntimeRepo(specifier: string): ResolvedRepository {
    const result = resolveSpecifier(specifier, this.registry);
    if (!result.repo || (this.restricted && !this.allowedPathKeys.has(result.repo.pathKey))) {
      throw unavailableRepositoryError();
    }
    return result.repo;
  }

  private repoForArgs(args: Record<string, unknown> | undefined): ResolvedRepository | undefined {
    const explicit = args?.repo;
    if (explicit === undefined && this.restricted && this.allowed.length === 0) {
      throw new Error(NO_SCOPE_REPOSITORIES_MESSAGE);
    }
    if (explicit !== undefined) {
      if (typeof explicit !== 'string') throw unavailableRepositoryError();
      if (explicit.trim().startsWith('@')) {
        if (this.restricted) {
          throw new Error('Group routing is unavailable when an MCP repository allowlist is set.');
        }
        return undefined;
      }
      return this.resolveRuntimeRepo(explicit);
    }

    if (this.defaultRepo) return this.defaultRepo;
    if (this.restricted && this.allowed.length === 1) return this.allowed[0];
    if (this.restricted && this.allowed.length > 1) {
      throw new Error('Specify an explicit repo because multiple repositories are allowed.');
    }
    return undefined;
  }

  private normalizeToolArgs(
    args: Record<string, unknown> | undefined,
  ): Record<string, unknown> | undefined {
    if (!this.configured) return args;
    if (!this.restricted && args?.repo !== undefined) return args;
    if (Array.isArray(args?.repo)) {
      // Authorize every entry before the raw backend can start any member search.
      const repos = parseQueryRepositories(args.repo).map(
        (repo) => this.resolveRuntimeRepo(repo).path,
      );
      return { ...args, repo: repos };
    }
    const selected = this.repoForArgs(args);
    if (!selected) return args;
    return { ...(args ?? {}), repo: selected.path };
  }

  private listingVisibility(requested?: (path: string) => boolean) {
    if (!this.restricted) return requested;
    return (repoPath: string) =>
      this.allowedPathKeys.has(normalizedPath(repoPath)) && (requested?.(repoPath) ?? true);
  }

  async toolSchemaRepoRequirements(backend: LocalBackend): Promise<{
    readOnlyRequiresRepo: boolean;
    mutatingRequiresRepo: boolean;
  }> {
    if (this.defaultRepo) {
      return { readOnlyRequiresRepo: false, mutatingRequiresRepo: false };
    }

    // Runtime selection is based on the configured allowlist, not on which
    // entries happen to remain visible in a later registry refresh. Keep the
    // advertised schema aligned with repoForArgs() when that listing shrinks.
    if (this.restricted) {
      const requiresRepo = this.allowed.length > 1;
      return {
        readOnlyRequiresRepo: requiresRepo,
        mutatingRequiresRepo: requiresRepo,
      };
    }

    // Schema introspection only needs the validated registry count.
    // The 0–1 arm stays a cheap countRepos() (no refreshRepos / kuzu cleanup).
    const repoCount = await backend.countRepos();
    if (repoCount <= 1) {
      return { readOnlyRequiresRepo: false, mutatingRequiresRepo: false };
    }
    try {
      // countRepos() does not refresh the backend; this cwd probe must.
      await backend.selectToolRepository(undefined, undefined, {
        allowCwdDefault: true,
        refreshRegistry: true,
      });
    } catch {
      return { readOnlyRequiresRepo: true, mutatingRequiresRepo: true };
    }
    // The probe just refreshed. If that snapshot is now a singleton, match the
    // <=1 arm rather than advertising a split mutating-only schema.
    if (backend.cachedRepoCount() <= 1) {
      return { readOnlyRequiresRepo: false, mutatingRequiresRepo: false };
    }
    return { readOnlyRequiresRepo: false, mutatingRequiresRepo: true };
  }

  private filterCrossRepoPayload(result: unknown): unknown {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    const record = result as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, 'cross_repo')) return result;

    const allowedNames = new Set(this.allowed.map((repo) => repo.name.toLowerCase()));
    const allowedPaths = new Set(
      this.allowed.flatMap((repo) => [repo.path, repo.path.toLowerCase()]),
    );
    const isAllowedRepo = (value: unknown): boolean => {
      if (typeof value !== 'string' || !value.trim()) return true;
      const lower = value.toLowerCase();
      if (allowedNames.has(lower)) return true;
      return allowedPaths.has(value) || allowedPaths.has(lower);
    };
    const repoIdentityKeys = [
      'repoId',
      'providerRepoId',
      'consumerRepoId',
      'targetRepoId',
      'repo',
      'repoPath',
    ];
    const filterValue = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value.map(filterValue).filter((item) => item !== null);
      }
      if (!value || typeof value !== 'object') return value;
      const obj = value as Record<string, unknown>;
      for (const key of repoIdentityKeys) {
        const identity = obj[key];
        if (typeof identity === 'string' && identity.trim() && !isAllowedRepo(identity)) {
          return null;
        }
      }
      const next: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(obj)) {
        if (key === 'matched_repos' && Array.isArray(field)) {
          next[key] = field.filter((item) => typeof item === 'string' && isAllowedRepo(item));
        } else if (Array.isArray(field)) {
          next[key] = field.map(filterValue).filter((item) => item !== null);
        } else if (field && typeof field === 'object') {
          const filtered = filterValue(field);
          if (filtered !== null) next[key] = filtered;
        } else {
          next[key] = field;
        }
      }
      return next;
    };

    const filteredCrossRepo = filterValue(record.cross_repo);
    const next: Record<string, unknown> = { ...record };
    if (filteredCrossRepo && typeof filteredCrossRepo === 'object') {
      const crossRepo = filteredCrossRepo as Record<string, unknown>;
      if (Array.isArray(crossRepo.providers)) {
        const providers = crossRepo.providers;
        const repoIds = new Set(
          providers
            .map((provider) =>
              provider && typeof provider === 'object'
                ? (provider as Record<string, unknown>).repoId
                : undefined,
            )
            .filter((repoId): repoId is string => typeof repoId === 'string' && repoId.length > 0),
        );
        const ambiguous = repoIds.size > 1;
        crossRepo.ambiguous = ambiguous;
        if (!ambiguous) crossRepo.candidates = [];
      }
      next.cross_repo = crossRepo;
    } else {
      next.cross_repo = filteredCrossRepo;
    }
    if (Array.isArray(record.matched_repos)) {
      next.matched_repos = record.matched_repos.filter(
        (item) => typeof item === 'string' && isAllowedRepo(item),
      );
    }
    return next;
  }

  private async callTool(
    backend: LocalBackend,
    method: string,
    params: Record<string, unknown> | undefined,
    ...context: [McpToolCallContext?]
  ): Promise<unknown> {
    // `""` and `[]` are adapter-materialized omissions for query, not explicit
    // repository selections. Normalize them before any array or authorization
    // handling; `null` and whitespace-only values stay invalid.
    const normalizedParams =
      method === 'query' && isEmptyQueryRepository(params?.repo)
        ? omitRepository(params)
        : params;
    if (
      this.restricted &&
      method === 'query' &&
      (normalizedParams?.repo === null ||
        (typeof normalizedParams?.repo === 'string' && normalizedParams.repo.trim() === ''))
    ) {
      // Policy layer owns restricted-mode validation; keep the same message as
      // the backend so null/blank rejections never surface as "unavailable".
      throw new Error(INVALID_QUERY_REPOSITORY_MESSAGE);
    }
    if (Array.isArray(normalizedParams?.repo) && method !== 'query' && method !== 'search') {
      throw new Error('Repository arrays are supported only by query (and legacy search).');
    }
    if (!this.configured) return backend.callTool(method, normalizedParams, ...context);
    if (method === 'list_repos') {
      if (normalizedParams?.isAll !== undefined && typeof normalizedParams.isAll !== 'boolean') {
        throw new Error('list_repos: "isAll" must be a boolean.');
      }
      return backend.listReposPage(
        normalizedParams,
        normalizedParams?.isAll === true ? undefined : this.listingVisibility(),
      );
    }
    if (this.restricted && method.startsWith('group_')) {
      throw new Error('Group tools are unavailable when an MCP repository allowlist is set.');
    }
    if (
      method === 'query' &&
      this.restricted &&
      normalizedParams?.repo === undefined
    ) {
      if (this.allowed.length === 0) return emptyAuthorizedQueryResult();
      if (this.allowed.length > 1) {
        // 个性化：省略 repo 时按授权范围聚合；内部聚合不受客户端 1–10 上限约束。
        const result = await backend.callTool(
          method,
          { ...(normalizedParams ?? {}), repo: this.allowed.map((repo) => repo.path) },
          { ...(context[0] ?? {}), internalRepositoryFanout: true },
        );
        return this.filterCrossRepoPayload(result);
      }
    }
    const result = await backend.callTool(
      method,
      this.normalizeToolArgs(normalizedParams),
      ...context,
    );
    return this.filterCrossRepoPayload(result);
  }

  private async resolveRepo(
    backend: LocalBackend,
    repo?: string,
    branch?: string,
  ): Promise<Awaited<ReturnType<LocalBackend['resolveRepo']>>> {
    if (!this.configured) return backend.resolveRepo(repo, branch);
    if (!this.restricted) return backend.resolveRepo(repo ?? this.defaultRepo?.path, branch);
    const selected = this.repoForArgs(repo === undefined ? undefined : { repo });
    return backend.resolveRepo(selected?.path, branch);
  }

  private async selectToolRepository(
    backend: LocalBackend,
    repo?: string,
    branch?: string,
    options?: Parameters<LocalBackend['selectToolRepository']>[2],
  ): Promise<Awaited<ReturnType<LocalBackend['selectToolRepository']>>> {
    if (!this.configured) return backend.selectToolRepository(repo, branch, options);
    if (!this.restricted) {
      return backend.selectToolRepository(repo ?? this.defaultRepo?.path, branch, options);
    }
    const selected = this.repoForArgs(repo === undefined ? undefined : { repo });
    // Restricted policies never allow cwd to select outside the configured
    // set; once policy supplies an explicit path, the public resolver is enough.
    return backend.resolveRepo(selected?.path, branch);
  }

  assertResourceUri(uri: string): void {
    if (!this.restricted) return;
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      // resources.ts parses with the same URL call, so anything that fails
      // here fails there too today. Keep obviously group- or repo-shaped
      // malformed inputs fail-closed anyway in case the parsers ever drift.
      if (/^gitnexus:\/\/group(?:\/|$)/iu.test(uri)) {
        throw new Error('Group resources are unavailable when an MCP repository allowlist is set.');
      }
      const repoShaped = /^gitnexus:\/\/repo\/([^/]+)/iu.exec(uri);
      if (repoShaped) this.resolveRuntimeRepo(decodeURIComponent(repoShaped[1]));
      return;
    }
    // gitnexus: is a non-special URL scheme, so the host is opaque and NOT
    // lowercased by the parser — compare case-insensitively like
    // read-only-policy.ts does.
    if (parsed.protocol.toLowerCase() !== 'gitnexus:') return;
    const hostname = parsed.hostname.toLowerCase();
    if (hostname === 'group') {
      throw new Error('Group resources are unavailable when an MCP repository allowlist is set.');
    }
    if (hostname !== 'repo') return;
    const repoName = parsed.pathname.split('/').filter(Boolean)[0];
    if (!repoName) return;
    this.resolveRuntimeRepo(decodeURIComponent(repoName));
  }

  resourceTemplateAllowed(uriTemplate: string): boolean {
    return !this.restricted || !uriTemplate.startsWith('gitnexus://group/');
  }

  toolAllowed(toolName: string): boolean {
    return !this.restricted || !toolName.startsWith('group_');
  }

  toolForMcp(tool: GitNexusTool): GitNexusTool {
    const defaultRepo =
      this.defaultRepo ??
      (this.restricted && this.allowed.length === 1 ? this.allowed[0] : undefined);
    if (!this.restricted && !defaultRepo) return tool;
    const properties = { ...tool.inputSchema.properties };
    const repo = properties.repo;
    if (repo && typeof repo === 'object') {
      const description = this.restricted
        ? tool.name === 'query'
          ? 'Allowed indexed repository name or path, or a list of allowed repositories. Group-mode values are unavailable.'
          : 'Allowed indexed repository name or path. Group-mode values are unavailable.'
        : repo.description;
      properties.repo = {
        ...repo,
        description: defaultRepo
          ? `${description} Default repository: ${JSON.stringify(defaultRepo.name)}.`
          : description,
        ...(defaultRepo ? { default: defaultRepo.path } : {}),
      };
    }
    if (this.restricted) {
      delete properties.subgroup;
      delete properties.crossDepth;
    }
    const description = this.restricted
      ? scrubGroupDescription(tool.description)
      : tool.description;
    return { ...tool, description, inputSchema: { ...tool.inputSchema, properties } };
  }

  scopeBackend(backend: LocalBackend): LocalBackend {
    const policy = this;
    return new Proxy(backend, {
      get(target, property, receiver) {
        if (property === 'callTool') {
          return (
            method: string,
            params: Record<string, unknown> | undefined,
            ...context: [McpToolCallContext?]
          ) => policy.callTool(target, method, params, ...context);
        }
        if (property === 'listRepos') {
          return (visible?: (path: string) => boolean) =>
            target.listRepos(policy.listingVisibility(visible));
        }
        if (property === 'listReposPage') {
          return (
            params?: Parameters<LocalBackend['listReposPage']>[0],
            visible?: (path: string) => boolean,
          ) => target.listReposPage(params, policy.listingVisibility(visible));
        }
        if (property === 'resolveRepo') {
          return (repo?: string, branch?: string) => policy.resolveRepo(target, repo, branch);
        }
        if (property === 'selectToolRepository') {
          return (
            repo?: string,
            branch?: string,
            options?: Parameters<LocalBackend['selectToolRepository']>[2],
          ) => policy.selectToolRepository(target, repo, branch, options);
        }
        if (property === 'getContext' && policy.restricted) {
          return (repoId?: string) => {
            if (!repoId || !policy.uniqueAllowedContextNames.has(repoId.toLowerCase())) return null;
            return target.getContext(repoId);
          };
        }
        if (
          policy.restricted &&
          (property === 'readGroupContractsResource' || property === 'readGroupStatusResource')
        ) {
          return async () => {
            throw new Error(
              'Group resources are unavailable when an MCP repository allowlist is set.',
            );
          };
        }
        // Repo-scoped resource reads must not depend on assertResourceUri
        // running first — enforce the allowlist on the query surface too.
        if (policy.restricted && (property === 'queryClusters' || property === 'queryProcesses')) {
          return (repoName?: string, limit?: number) => {
            const selected = policy.repoForArgs(
              repoName === undefined ? undefined : { repo: repoName },
            );
            return property === 'queryClusters'
              ? target.queryClusters(selected?.path ?? repoName, limit)
              : target.queryProcesses(selected?.path ?? repoName, limit);
          };
        }
        if (
          policy.restricted &&
          (property === 'queryClusterDetail' || property === 'queryProcessDetail')
        ) {
          return (name: string, repoName?: string) => {
            const selected = policy.repoForArgs(
              repoName === undefined ? undefined : { repo: repoName },
            );
            return property === 'queryClusterDetail'
              ? target.queryClusterDetail(name, selected?.path ?? repoName)
              : target.queryProcessDetail(name, selected?.path ?? repoName);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
}

export function mcpRepositoryPolicyConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = parseRepositoryPolicy(env);
  return raw.allowed !== undefined || raw.defaultRepo !== undefined;
}

export async function createMcpRepositoryPolicy(
  backend: LocalBackend,
  env: NodeJS.ProcessEnv = process.env,
): Promise<McpRepositoryPolicy> {
  const raw = parseRepositoryPolicy(env);
  const registry = (await backend.listRepos()).map((repo) => ({
    name: repo.name,
    path: repo.path,
    pathKey: normalizedPath(repo.path),
  }));

  let allowed: ResolvedRepository[] | undefined;
  if (raw.allowed) {
    const byPath = new Map<string, ResolvedRepository>();
    for (const specifier of raw.allowed) {
      const result = resolveSpecifier(specifier, registry);
      if (!result.repo) throw startupResolutionError(result.reason ?? 'invalid');
      byPath.set(result.repo.pathKey, result.repo);
    }
    allowed = [...byPath.values()];
  }

  let defaultRepo: ResolvedRepository | undefined;
  if (raw.defaultRepo) {
    const result = resolveSpecifier(raw.defaultRepo, registry);
    if (!result.repo) throw startupResolutionError(result.reason ?? 'invalid');
    defaultRepo = result.repo;
  }

  const defaultPathKey = defaultRepo?.pathKey;
  if (defaultPathKey && allowed && !allowed.some((repo) => repo.pathKey === defaultPathKey)) {
    throw new Error('The MCP default repository is not in the configured allowlist.');
  }

  return new McpRepositoryPolicy(registry, allowed, defaultRepo);
}
