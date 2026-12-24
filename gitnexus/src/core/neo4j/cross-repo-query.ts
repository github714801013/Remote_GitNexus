import neo4j from 'neo4j-driver';
import { executeReadCypher } from './read-adapter.js';
import { normalizeHttpPath } from '../group/extractors/http-route-extractor.js';
import { SYMBOL_NAME_INDEX_LABELS } from './schema.js';
import {
  getCrossRepoAssociationStatus,
  getCrossRepoAssociationSummary,
  type CrossRepoAssociationSummaryStatus,
  type CrossRepoRepoStatus,
} from './cross-repo-coordinator.js';
import {
  canonicalServiceName,
  extractEnvironments,
  gatewayParts,
  isNoisyHttpPath,
  matchCrossRepoEvidence,
  normalizeMethod,
  serviceKeyOf,
  type CrossRepoCallEvidence,
  type CrossRepoProviderRoute,
} from './cross-repo-matching.js';

export interface CrossRepoApiQuery {
  raw: string;
  method: string | null;
  path: string | null;
  serviceName: string | null;
  serviceKey: string | null;
  environments: string[];
}

export interface CrossRepoProviderView {
  repoId: string;
  routeId: string;
  method: string;
  path: string;
  rawPath: string;
  serviceName: string;
  environment: string;
  filePath: string;
  handlerSymbolId?: string;
  handlerName?: string;
  handlerKind?: string;
  handlerFilePath?: string;
  handlerStartLine?: number;
}

export interface CrossRepoCallerView {
  repoId: string;
  nodeId: string;
  name: string;
  kind: string;
  filePath: string;
  startLine?: number;
  method: string;
  matchType: string;
  confidence: number;
  sourceLine: number;
  updatedAt: string;
  consumerPath?: string;
  consumerRawPath?: string;
  consumerServiceName?: string;
  consumerHost?: string;
  targetRepoId: string;
  targetRouteId: string;
  targetMethod: string;
  targetPath: string;
  targetRawPath: string;
  targetServiceName: string;
}

export interface CrossRepoCandidateView extends CrossRepoProviderView {
  matchType: string;
  confidence: number;
  reason: string;
  consumerMethod?: string;
  consumerPath?: string;
  consumerServiceName?: string;
}

export interface CrossRepoApiResult {
  processes: never[];
  process_symbols: never[];
  definitions: never[];
  matches: never[];
  matched_repos: string[];
  timing: { total_ms: number };
  cross_repo: {
    query: {
      method: string | null;
      path: string | null;
      serviceName: string | null;
      environments: string[];
    };
    providers: CrossRepoProviderView[];
    callers: CrossRepoCallerView[];
    candidates: CrossRepoCandidateView[];
    ambiguous: boolean;
    associationStatus: CrossRepoAssociationSummaryStatus;
  };
  associationStatus: CrossRepoAssociationSummaryStatus;
}

export interface CrossRepoHop {
  incoming: CrossRepoCallerView[];
  outgoing: CrossRepoProviderView[];
  candidates: CrossRepoCandidateView[];
}

const PROVIDER_LIMIT_DEFAULT = 50;
const PROVIDER_LIMIT_MAX = 200;
const CALLER_LIMIT = 200;
const CONTEXT_LIMIT = 100;
const HTTP_METHOD_PATTERN = '(GET|POST|PUT|DELETE|PATCH|OPTIONS|HEAD)';

function asString(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function asNumber(value: unknown): number | undefined {
  if (value == null) return undefined;
  const num =
    typeof value === 'number'
      ? value
      : typeof (value as { toNumber?: unknown })?.toNumber === 'function'
        ? (value as { toNumber: () => number }).toNumber()
        : Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function clampLimit(limit: unknown, fallback: number): number {
  const num = asNumber(limit);
  if (num === undefined) return fallback;
  return Math.max(1, Math.min(PROVIDER_LIMIT_MAX, Math.trunc(num)));
}

export function parseCrossRepoApiQuery(rawQuery: string): CrossRepoApiQuery | null {
  const raw = String(rawQuery ?? '').trim();
  if (!raw) return null;

  let method: string | null = null;
  let path: string | null = null;
  let serviceName: string | null = null;

  const serviceWithColon = new RegExp(
    `^(?:service|服务)\\s*[:：]\\s*([^\\s]+)(?:\\s+(?:${HTTP_METHOD_PATTERN}\\s+)?(/\\S*))?$`,
    'i',
  ).exec(raw);
  const serviceWithSpace = new RegExp(
    `^(?:service|服务)\\s+([^\\s/]+)(?:\\s+(?:${HTTP_METHOD_PATTERN}\\s+)?(/\\S*))?$`,
    'i',
  ).exec(raw);
  // 空格形式避免把自然语言（如 service layer / service discovery）当作服务名：
  // 仅当同时给出路径，或 token 明显是服务标识（连接符/数字/驼峰）时命中。
  const spaceToken = serviceWithSpace?.[1] ?? '';
  const spaceExplicitEnough =
    Boolean(serviceWithSpace?.[2] || serviceWithSpace?.[3]) ||
    /[-_.\d]/.test(spaceToken) ||
    /^[a-z]+[A-Z]/.test(spaceToken);
  const serviceMatch = serviceWithColon ?? (spaceExplicitEnough ? serviceWithSpace : null);
  if (serviceMatch) {
    serviceName = serviceMatch[1]!;
    if (serviceMatch[2]) method = serviceMatch[2].toUpperCase();
    if (serviceMatch[3]) path = normalizeHttpPath(serviceMatch[3]);
  } else {
    const methodAndPath = new RegExp(`^${HTTP_METHOD_PATTERN}\\s+(/\\S*)$`, 'i').exec(raw);
    if (methodAndPath) {
      method = methodAndPath[1]!.toUpperCase();
      path = normalizeHttpPath(methodAndPath[2]!);
    } else if (/^\/\S*$/.test(raw)) {
      path = normalizeHttpPath(raw);
    } else {
      return null;
    }
  }

  if (serviceName) {
    const serviceKey = serviceKeyOf(serviceName) || canonicalServiceName(serviceName);
    return {
      raw,
      method,
      path,
      serviceName,
      serviceKey,
      environments: extractEnvironments(serviceName),
    };
  }
  return { raw, method, path, serviceName: null, serviceKey: null, environments: [] };
}

function rowToProviderView(row: Record<string, any>): CrossRepoProviderView {
  const rawPath = asString(row.rawPath);
  const path = asString(row.path) || (rawPath ? normalizeHttpPath(rawPath) : '');
  const startLine = asNumber(row.handlerStartLine);
  return {
    repoId: asString(row.repoId),
    routeId: asString(row.routeId),
    method: asString(row.method).trim().toUpperCase() || '*',
    path,
    rawPath,
    serviceName: asString(row.serviceName),
    environment: asString(row.environment),
    filePath: asString(row.filePath),
    ...(asString(row.handlerSymbolId) ? { handlerSymbolId: asString(row.handlerSymbolId) } : {}),
    ...(asString(row.handlerName) ? { handlerName: asString(row.handlerName) } : {}),
    ...(asString(row.handlerKind) ? { handlerKind: asString(row.handlerKind) } : {}),
    ...(asString(row.handlerFilePath)
      ? { handlerFilePath: asString(row.handlerFilePath) }
      : {}),
    ...(startLine !== undefined ? { handlerStartLine: startLine } : {}),
  };
}

function rowToProviderRoute(row: Record<string, any>): CrossRepoProviderRoute {
  const rawPath = asString(row.rawPath);
  const path = asString(row.path) || (rawPath ? normalizeHttpPath(rawPath) : '');
  const startLine = asNumber(row.handlerStartLine);
  const serviceName = asString(row.serviceName) || undefined;
  return {
    repoId: asString(row.repoId),
    routeId: asString(row.routeId),
    method: asString(row.method).trim().toUpperCase() || '*',
    path,
    rawPath: rawPath || undefined,
    serviceName,
    serviceKey: serviceKeyOf(serviceName) || serviceKeyOf(asString(row.repoId)),
    environment: asString(row.environment) || undefined,
    repoKey: serviceKeyOf(asString(row.repoId)),
    filePath: asString(row.filePath),
    handlerSymbolId: asString(row.handlerSymbolId) || undefined,
    handlerName: asString(row.handlerName) || undefined,
    handlerKind: asString(row.handlerKind) || undefined,
    handlerFilePath: asString(row.handlerFilePath) || undefined,
    handlerStartLine: startLine,
  };
}

interface ProviderQueryOptions {
  serviceNames?: string[];
  path?: string;
  paths?: string[];
  method?: string | null;
  environments?: string[];
  limit?: number;
}

async function queryProviderRows(
  options: ProviderQueryOptions,
): Promise<Record<string, any>[]> {
  const conditions: string[] = [];
  const params: Record<string, unknown> = {
    limit: neo4j.int(clampLimit(options.limit, PROVIDER_LIMIT_DEFAULT)),
  };
  if (options.serviceNames && options.serviceNames.length > 0) {
    conditions.push('r.serviceName IN $serviceNames');
    params.serviceNames = options.serviceNames;
  }
  if (options.path !== undefined) {
    conditions.push('r.normalizedPath = $path');
    params.path = options.path;
  }
  if (options.paths && options.paths.length > 0) {
    conditions.push('r.normalizedPath IN $paths');
    params.paths = options.paths;
  }
  if (options.method) {
    conditions.push(
      '(r.method = $method OR r.method IS NULL OR r.method = "" OR r.method = "*")',
    );
    params.method = options.method;
  }
  if (options.environments && options.environments.length > 0) {
    conditions.push(
      '(r.environment IS NULL OR r.environment = "" OR r.environment IN $environments)',
    );
    params.environments = options.environments;
  }
  if (conditions.length === 0) return [];
  const rows = await executeReadCypher(
    `
MATCH (r:Route)
WHERE ${conditions.join(' AND ')}
OPTIONAL MATCH (h:CodeNode {repoId: r.repoId})-[:HANDLES_ROUTE]->(r)
WHERE r.handlerSymbolId IS NOT NULL AND h.id = r.handlerSymbolId
RETURN r.repoId AS repoId,
       r.id AS routeId,
       r.name AS rawPath,
       r.normalizedPath AS path,
       r.method AS method,
       r.serviceName AS serviceName,
       r.environment AS environment,
       r.filePath AS filePath,
       h.id AS handlerSymbolId,
       h.name AS handlerName,
       head([l IN labels(h) WHERE l <> 'CodeNode']) AS handlerKind,
       h.filePath AS handlerFilePath,
       h.startLine AS handlerStartLine
ORDER BY r.repoId ASC, r.id ASC
LIMIT $limit
    `.trim(),
    params,
  );
  const seen = new Set<string>();
  const out: Record<string, any>[] = [];
  for (const row of rows) {
    const view = rowToProviderView(row);
    if (!view.repoId || !view.routeId || !view.path) continue;
    const key = `${view.repoId}|${view.routeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function rowToCallerView(row: Record<string, any>): CrossRepoCallerView {
  const startLine = asNumber(row.startLine);
  const confidence = asNumber(row.confidence) ?? 0;
  const sourceLine = asNumber(row.sourceLine) ?? 0;
  return {
    repoId: asString(row.repoId),
    nodeId: asString(row.nodeId),
    name: asString(row.name),
    kind: asString(row.kind),
    filePath: asString(row.filePath),
    ...(startLine !== undefined ? { startLine } : {}),
    method: asString(row.method),
    matchType: asString(row.matchType),
    confidence,
    sourceLine,
    updatedAt: asString(row.updatedAt),
    ...(asString(row.consumerPath) ? { consumerPath: asString(row.consumerPath) } : {}),
    ...(asString(row.consumerRawPath)
      ? { consumerRawPath: asString(row.consumerRawPath) }
      : {}),
    ...(asString(row.consumerServiceName)
      ? { consumerServiceName: asString(row.consumerServiceName) }
      : {}),
    ...(asString(row.consumerHost) ? { consumerHost: asString(row.consumerHost) } : {}),
    targetRepoId: asString(row.targetRepoId),
    targetRouteId: asString(row.targetRouteId),
    targetMethod: asString(row.targetMethod),
    targetPath: asString(row.targetPath),
    targetRawPath: asString(row.targetRawPath),
    targetServiceName: asString(row.targetServiceName),
  };
}

async function queryCallersForProviders(
  providers: CrossRepoProviderView[],
): Promise<CrossRepoCallerView[]> {
  if (providers.length === 0) return [];
  const targets = providers.map((provider) => ({
    repoId: provider.repoId,
    routeId: provider.routeId,
  }));
  const rows = await executeReadCypher(
    `
UNWIND $targets AS target
MATCH (caller:CodeNode)-[r:CROSS_REPO_CALL]->(route:Route {repoId: target.repoId, id: target.routeId})
RETURN caller.repoId AS repoId,
       caller.id AS nodeId,
       caller.name AS name,
       head([l IN labels(caller) WHERE l <> 'CodeNode']) AS kind,
       caller.filePath AS filePath,
       caller.startLine AS startLine,
       r.method AS method,
       r.matchType AS matchType,
       r.confidence AS confidence,
       r.sourceLine AS sourceLine,
       r.updatedAt AS updatedAt,
       r.consumerPath AS consumerPath,
       r.consumerRawPath AS consumerRawPath,
       r.consumerServiceName AS consumerServiceName,
       r.consumerHost AS consumerHost,
       target.repoId AS targetRepoId,
       route.id AS targetRouteId,
       route.method AS targetMethod,
       route.normalizedPath AS targetPath,
       route.name AS targetRawPath,
       route.serviceName AS targetServiceName
ORDER BY r.confidence DESC, r.updatedAt DESC
LIMIT $limit
    `.trim(),
    { targets, limit: neo4j.int(CALLER_LIMIT) },
  );
  return rows.map(rowToCallerView);
}

export async function queryCrossRepoApi(
  query: CrossRepoApiQuery,
  options: { limit?: number } = {},
): Promise<CrossRepoApiResult> {
  const startedAt = performance.now();
  const serviceNames = query.serviceKey
    ? [...new Set([query.serviceKey, canonicalServiceName(query.serviceName)])]
    : undefined;
  const providerRows = await queryProviderRows({
    serviceNames,
    ...(query.path !== null ? { path: query.path } : {}),
    method: query.method,
    environments: query.environments,
    limit: clampLimit(options.limit, PROVIDER_LIMIT_DEFAULT),
  });
  const providers = providerRows.map(rowToProviderView);
  const callers = await queryCallersForProviders(providers);
  const distinctRepos = new Set(providers.map((provider) => provider.repoId));
  const ambiguous = distinctRepos.size > 1;
  const candidates: CrossRepoCandidateView[] = ambiguous
    ? providers.map((provider) => ({
        ...provider,
        matchType: query.serviceName ? 'service_exact' : 'path_unique',
        confidence: query.serviceName ? 0.95 : 0.75,
        reason: 'ambiguous',
      }))
    : [];
  const associationStatus = getCrossRepoAssociationSummary();
  const matchedRepos = [
    ...new Set([...providers.map((p) => p.repoId), ...callers.map((c) => c.repoId)]),
  ].sort();
  return {
    processes: [],
    process_symbols: [],
    definitions: [],
    matches: [],
    matched_repos: matchedRepos,
    timing: { total_ms: Math.round(performance.now() - startedAt) },
    cross_repo: {
      query: {
        method: query.method,
        path: query.path,
        serviceName: query.serviceName,
        environments: query.environments,
      },
      providers,
      callers,
      candidates,
      ambiguous,
      associationStatus,
    },
    associationStatus,
  };
}

function buildEvidenceFromNodeCalls(
  repoId: string,
  nodeId: string,
  callsRaw: unknown,
): CrossRepoCallEvidence[] {
  let calls: unknown[] = [];
  if (Array.isArray(callsRaw)) calls = callsRaw;
  else if (typeof callsRaw === 'string' && callsRaw.trim()) {
    try {
      const parsed = JSON.parse(callsRaw);
      if (Array.isArray(parsed)) calls = parsed;
    } catch {
      calls = [];
    }
  }
  const out: CrossRepoCallEvidence[] = [];
  for (const raw of calls) {
    if (!raw || typeof raw !== 'object') continue;
    const call = raw as Record<string, unknown>;
    const path = asString(call.path);
    if (!path || isNoisyHttpPath(path)) continue;
    const serviceName = asString(call.serviceName) || undefined;
    const host = asString(call.host) || undefined;
    const sourceLine = asNumber(call.sourceLine);
    const storedEnvs = Array.isArray(call.environments)
      ? call.environments.filter((env): env is string => typeof env === 'string')
      : [];
    const envs =
      storedEnvs.length > 0
        ? storedEnvs
        : extractEnvironments(serviceName).length > 0
          ? extractEnvironments(serviceName)
          : extractEnvironments(host).length > 0
            ? extractEnvironments(host)
            : extractEnvironments(repoId);
    out.push({
      repoId,
      nodeId,
      nodeKind: call.nodeKind === 'file' ? 'file' : 'symbol',
      name: asString(call.name) || 'fetch',
      filePath: asString(call.filePath),
      method: normalizeMethod(asString(call.method)),
      path,
      ...(asString(call.rawPath) ? { rawPath: asString(call.rawPath) } : {}),
      ...(serviceName ? { serviceName } : {}),
      ...(host ? { host } : {}),
      environments: envs,
      ...(sourceLine !== undefined ? { sourceLine } : {}),
      confidence: asNumber(call.confidence) ?? 0.85,
      ...(asString(call.framework) ? { framework: asString(call.framework) } : {}),
      ...(asString(call.extractionStrategy)
        ? { extractionStrategy: asString(call.extractionStrategy) }
        : {}),
    });
  }
  return out;
}

async function readCandidatesForCalls(
  evidence: CrossRepoCallEvidence[],
): Promise<CrossRepoCandidateView[]> {
  if (evidence.length === 0) return [];
  const paths = new Set<string>();
  for (const item of evidence) {
    paths.add(item.path);
    const gateway = gatewayParts(item.path);
    if (gateway) paths.add(gateway.suffix);
  }
  const providerRows = await queryProviderRows({
    paths: [...paths],
    limit: PROVIDER_LIMIT_MAX,
  });
  const routeRows = providerRows.map(rowToProviderRoute);
  const providerViews = new Map<string, CrossRepoProviderView>();
  for (const row of providerRows) {
    const view = rowToProviderView(row);
    providerViews.set(`${view.repoId}|${view.routeId}`, view);
  }
  const candidates: CrossRepoCandidateView[] = [];
  for (const item of evidence) {
    const result = matchCrossRepoEvidence(item, routeRows);
    if (result.match || result.candidates.length <= 1) continue;
    for (const candidate of result.candidates) {
      const view = providerViews.get(
        `${candidate.provider.repoId}|${candidate.provider.routeId}`,
      );
      if (!view) continue;
      candidates.push({
        ...view,
        matchType: candidate.matchType,
        confidence: candidate.confidence,
        reason: candidate.reason,
        consumerMethod: item.method,
        consumerPath: item.path,
        consumerServiceName: item.serviceName ?? '',
      });
    }
  }
  return candidates;
}

async function readIncomingCrossRepo(
  repoId: string,
  symId: string,
): Promise<CrossRepoCallerView[]> {
  const rows = await executeReadCypher(
    `
MATCH (h:CodeNode {repoId: $repoId, id: $symId})
OPTIONAL MATCH (h)-[:HANDLES_ROUTE]->(handledRoute:Route {repoId: $repoId})
OPTIONAL MATCH (entryProc:Process {repoId: $repoId, entryPointId: $symId})
OPTIONAL MATCH (entryRoute:Route {repoId: $repoId})-[:ENTRY_POINT_OF]->(entryProc)
OPTIONAL MATCH (legacyRoute:Route {repoId: $repoId})-[:ENTRY_POINT_OF]->(h)
WITH [$symId] + [x IN collect(DISTINCT handledRoute) + collect(DISTINCT entryRoute) + collect(DISTINCT legacyRoute)
                 WHERE x IS NOT NULL | x.id] AS routeIds
UNWIND routeIds AS rid
MATCH (route:Route {repoId: $repoId, id: rid})
WITH DISTINCT route
MATCH (caller:CodeNode)-[r:CROSS_REPO_CALL]->(route)
RETURN caller.repoId AS repoId,
       caller.id AS nodeId,
       caller.name AS name,
       head([l IN labels(caller) WHERE l <> 'CodeNode']) AS kind,
       caller.filePath AS filePath,
       caller.startLine AS startLine,
       r.method AS method,
       r.matchType AS matchType,
       r.confidence AS confidence,
       r.sourceLine AS sourceLine,
       r.updatedAt AS updatedAt,
       r.consumerPath AS consumerPath,
       r.consumerRawPath AS consumerRawPath,
       r.consumerServiceName AS consumerServiceName,
       r.consumerHost AS consumerHost,
       route.repoId AS targetRepoId,
       route.id AS targetRouteId,
       route.method AS targetMethod,
       route.normalizedPath AS targetPath,
       route.name AS targetRawPath,
       route.serviceName AS targetServiceName
ORDER BY r.confidence DESC, r.updatedAt DESC
LIMIT $limit
    `.trim(),
    { repoId, symId, limit: neo4j.int(CONTEXT_LIMIT) },
  );
  return rows.map(rowToCallerView);
}

async function readOutgoingCrossRepo(
  repoId: string,
  symId: string,
): Promise<{
  edges: CrossRepoProviderView[];
  evidence: CrossRepoCallEvidence[];
}> {
  const rows = await executeReadCypher(
    `
MATCH (caller:CodeNode {repoId: $repoId, id: $symId})
OPTIONAL MATCH (caller)-[r:CROSS_REPO_CALL]->(route:Route)
OPTIONAL MATCH (handler:CodeNode {repoId: route.repoId})-[:HANDLES_ROUTE]->(route)
WHERE route IS NOT NULL AND route.handlerSymbolId IS NOT NULL AND handler.id = route.handlerSymbolId
RETURN route.repoId AS repoId,
       route.id AS routeId,
       route.method AS method,
       route.normalizedPath AS path,
       route.name AS rawPath,
       route.serviceName AS serviceName,
       route.environment AS environment,
       route.filePath AS filePath,
       route.handlerSymbolId AS handlerSymbolId,
       handler.name AS handlerName,
       head([l IN labels(handler) WHERE l <> 'CodeNode']) AS handlerKind,
       handler.filePath AS handlerFilePath,
       handler.startLine AS handlerStartLine,
       r.matchType AS matchType,
       r.confidence AS confidence,
       r.sourceLine AS sourceLine,
       r.updatedAt AS updatedAt,
       caller.crossRepoHttpCalls AS calls
ORDER BY r.confidence DESC, r.updatedAt DESC
LIMIT $limit
    `.trim(),
    { repoId, symId, limit: neo4j.int(CONTEXT_LIMIT) },
  );
  const edges: CrossRepoProviderView[] = [];
  const seen = new Set<string>();
  let callsRaw: unknown;
  for (const row of rows) {
    if (callsRaw === undefined && row.calls != null) callsRaw = row.calls;
    if (!asString(row.repoId)) continue;
    const view = rowToProviderView(row);
    const key = `${view.repoId}|${view.routeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push(view);
  }
  return { edges, evidence: buildEvidenceFromNodeCalls(repoId, symId, callsRaw) };
}

export async function readCrossRepoContext(
  repoId: string,
  symId: string,
): Promise<{
  incoming: CrossRepoCallerView[];
  outgoing: CrossRepoProviderView[];
  candidates: CrossRepoCandidateView[];
  associationStatus: CrossRepoRepoStatus;
}> {
  const [incoming, outgoing] = await Promise.all([
    readIncomingCrossRepo(repoId, symId),
    readOutgoingCrossRepo(repoId, symId),
  ]);
  let candidates: CrossRepoCandidateView[] = [];
  try {
    candidates = await readCandidatesForCalls(outgoing.evidence);
  } catch {
    candidates = [];
  }
  return {
    incoming,
    outgoing: outgoing.edges,
    candidates,
    associationStatus: getCrossRepoAssociationStatus(repoId),
  };
}

async function resolveImpactNodeId(
  repoId: string,
  target: string,
  options: { filePath?: string; kind?: string },
): Promise<string | null> {
  if (!target) return null;
  const normalizedFile = options.filePath
    ? options.filePath.trim().replace(/\\/g, '/').toLowerCase()
    : null;
  const kind = options.kind?.trim() || null;
  const params = { repoId, target, filePath: normalizedFile, kind };
  // 先按唯一约束精确命中 UID，避免每次 impact 扫描整个仓库的 CodeNode。
  const idRows = await executeReadCypher(
    `
MATCH (n:CodeNode {repoId: $repoId, id: $target})
WHERE ($filePath IS NULL OR replace(toLower(coalesce(n.filePath, '')), '\\\\', '/') CONTAINS $filePath)
  AND ($kind IS NULL OR $kind IN labels(n))
RETURN n.id AS id
LIMIT 1
    `.trim(),
    params,
  );
  const exactId = idRows[0]?.id;
  if (typeof exactId === 'string' && exactId) return exactId;

  const labels = kind
    ? SYMBOL_NAME_INDEX_LABELS.includes(kind as (typeof SYMBOL_NAME_INDEX_LABELS)[number])
      ? [kind]
      : []
    : [...SYMBOL_NAME_INDEX_LABELS];
  if (labels.length === 0) return null;
  const branches = labels
    .map(
      (label) => `MATCH (n:\`${label}\` {repoId: $repoId, name: $target})
WHERE ($filePath IS NULL OR replace(toLower(coalesce(n.filePath, '')), '\\\\', '/') CONTAINS $filePath)
RETURN n.id AS id, size(coalesce(n.filePath, '')) AS pathLen`,
    )
    .join('\n  UNION ALL\n  ');
  const nameRows = await executeReadCypher(
    `
CALL {
  ${branches}
}
RETURN id, pathLen
ORDER BY pathLen ASC, id ASC
LIMIT 1
    `.trim(),
    params,
  );
  const id = nameRows[0]?.id;
  return typeof id === 'string' && id ? id : null;
}

export async function readCrossRepoImpact(
  repoId: string,
  target: string,
  options: { filePath?: string; kind?: string } = {},
): Promise<{
  upstream: CrossRepoCallerView[];
  downstream: CrossRepoProviderView[];
  candidates: CrossRepoCandidateView[];
  associationStatus: CrossRepoRepoStatus;
}> {
  const status = getCrossRepoAssociationStatus(repoId);
  const symId = await resolveImpactNodeId(repoId, target, options);
  if (!symId) {
    return { upstream: [], downstream: [], candidates: [], associationStatus: status };
  }
  const [incoming, outgoing] = await Promise.all([
    readIncomingCrossRepo(repoId, symId),
    readOutgoingCrossRepo(repoId, symId),
  ]);
  let candidates: CrossRepoCandidateView[] = [];
  try {
    candidates = await readCandidatesForCalls(outgoing.evidence);
  } catch {
    candidates = [];
  }
  return {
    upstream: incoming,
    downstream: outgoing.edges,
    candidates,
    associationStatus: status,
  };
}

export async function readCrossRepoTrace(
  repoId: string,
  fromId: string,
  toId: string,
): Promise<{
  from: {
    outgoing: CrossRepoProviderView[];
    candidates: CrossRepoCandidateView[];
  };
  to: {
    incoming: CrossRepoCallerView[];
  };
  associationStatus: CrossRepoRepoStatus;
}> {
  const [incoming, outgoing] = await Promise.all([
    readIncomingCrossRepo(repoId, toId),
    readOutgoingCrossRepo(repoId, fromId),
  ]);
  let candidates: CrossRepoCandidateView[] = [];
  try {
    candidates = await readCandidatesForCalls(outgoing.evidence);
  } catch {
    candidates = [];
  }
  return {
    from: { outgoing: outgoing.edges, candidates },
    to: { incoming },
    associationStatus: getCrossRepoAssociationStatus(repoId),
  };
}
