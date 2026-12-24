import neo4j from 'neo4j-driver';
import { logger } from '../logger.js';
import { normalizeServiceName } from '../group/service-discovery.js';
import {
  HttpRouteExtractor,
  normalizeConsumerPath,
  normalizeHttpPath,
  normalizeRepoRelPath,
} from '../group/extractors/http-route-extractor.js';
import type { ExtractedContract, RepoHandle } from '../group/types.js';
import { createNeo4jCodeGraphExecutor } from './code-graph-executor.js';
import { executeReadCypher } from './read-adapter.js';
import { withNeo4jSession } from './driver.js';
import {
  crossRepoEvidenceKeys,
  crossRepoPathToken,
  extractEnvironments,
  extractHttpHost,
  gatewayParts,
  isNoisyHttpPath,
  matchCrossRepoEvidence,
  normalizeMethod,
  serviceKeyOf,
  type CrossRepoCallEvidence,
  type CrossRepoMatchCandidate,
  type CrossRepoProviderRoute,
} from './cross-repo-matching.js';

export interface CrossRepoAssociationInput {
  repoId: string;
  repoPath: string;
}

export interface CrossRepoAssociationSummary {
  repoId: string;
  providerRoutes: number;
  callers: number;
  edges: number;
  candidates: number;
  updatedAt: string;
}

interface RouteRow {
  routeId: string;
  rawPath: string;
  method: string;
  filePath: string;
  normalizedPath: string;
}

interface ProviderRow {
  repoId?: unknown;
  routeId?: unknown;
  rawPath?: unknown;
  path?: unknown;
  method?: unknown;
  serviceName?: unknown;
  environment?: unknown;
  filePath?: unknown;
  handlerSymbolId?: unknown;
  handlerName?: unknown;
  handlerKind?: unknown;
  handlerFilePath?: unknown;
  handlerStartLine?: unknown;
}

interface CallerRow {
  repoId?: unknown;
  nodeId?: unknown;
  name?: unknown;
  filePath?: unknown;
  calls?: unknown;
}

interface EdgeDraft {
  fromRepoId: string;
  fromId: string;
  toRepoId: string;
  toId: string;
  props: Record<string, unknown>;
}

interface NodeEvidenceGroup {
  nodeId: string;
  calls: Record<string, unknown>[];
  keys: Set<string>;
}

const PROVIDER_BATCH_SIZE = 200;
const FULLTEXT_LOOKUP_LIMIT = 2000;

function safeJsonArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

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

function resolveEvidenceEnvironments(
  repoId: string,
  serviceName?: string,
  host?: string,
): string[] {
  const serviceEnvs = extractEnvironments(serviceName);
  if (serviceEnvs.length > 0) return serviceEnvs;
  const hostEnvs = extractEnvironments(host);
  if (hostEnvs.length > 0) return hostEnvs;
  return extractEnvironments(repoId);
}

function routeRowKey(method: string, path: string): string {
  return `${normalizeMethod(method)}|${path}`;
}

async function readCurrentRouteRows(repoId: string): Promise<RouteRow[]> {
  const rows = await executeReadCypher(
    `
MATCH (r:Route {repoId: $repoId})
RETURN r.id AS routeId,
       r.name AS rawPath,
       r.method AS method,
       r.filePath AS filePath,
       r.normalizedPath AS normalizedPath
ORDER BY r.id ASC
    `.trim(),
    { repoId },
  );
  return rows.map((row) => {
    const rawPath = asString(row.rawPath);
    return {
      routeId: asString(row.routeId),
      rawPath,
      method: asString(row.method).trim().toUpperCase(),
      filePath: normalizeRepoRelPath(asString(row.filePath)),
      normalizedPath: asString(row.normalizedPath) || normalizeHttpPath(rawPath),
    };
  });
}

function buildProviderRoutes(
  repoId: string,
  contracts: ExtractedContract[],
  routeRows: RouteRow[],
): CrossRepoProviderRoute[] {
  const byId = new Map(routeRows.map((row) => [row.routeId, row]));
  const byKey = new Map<string, RouteRow[]>();
  for (const row of routeRows) {
    const key = routeRowKey(row.method || '*', row.normalizedPath);
    const list = byKey.get(key) ?? [];
    list.push(row);
    byKey.set(key, list);
  }
  const out: CrossRepoProviderRoute[] = [];
  const seen = new Set<string>();
  for (const contract of contracts) {
    if (contract.role !== 'provider') continue;
    const meta = contract.meta ?? {};
    const path = normalizeHttpPath(asString(meta.path ?? meta.rawPath));
    if (isNoisyHttpPath(path)) continue;
    const contractMethod = normalizeMethod(asString(meta.method));
    const rawPath = asString(meta.rawPath);
    let route = asString(meta.routeId) ? byId.get(asString(meta.routeId)) : undefined;
    if (!route) {
      const candidates = [
        ...(byKey.get(routeRowKey(contractMethod, path)) ?? []),
        ...(byKey.get(routeRowKey('*', path)) ?? []),
      ];
      route =
        candidates.find(
          (row) =>
            (!rawPath || row.rawPath === rawPath) &&
            (!row.filePath || row.filePath === normalizeRepoRelPath(contract.symbolRef.filePath)),
        ) ?? candidates[0];
    }
    if (!route || seen.has(route.routeId)) continue;
    seen.add(route.routeId);
    // Route 节点没有 method 时不能按合同默认 GET 固化，否则 POST 等入边重建失败。
    const method = route.method ? normalizeMethod(route.method) : '*';
    const rawServiceName = normalizeServiceName(meta.serviceName);
    const sourceServiceName =
      rawServiceName ?? normalizeServiceName(repoId) ?? serviceKeyOf(repoId);
    const serviceName = serviceKeyOf(sourceServiceName) || sourceServiceName;
    const providerEnvs = extractEnvironments(sourceServiceName);
    const repoEnvs = extractEnvironments(repoId);
    const environment =
      (providerEnvs.length > 0 ? providerEnvs[0] : repoEnvs[0]) ?? '';
    const line = asNumber(meta.line);
    out.push({
      repoId,
      routeId: route.routeId,
      method,
      path,
      rawPath: rawPath || route.rawPath,
      serviceName,
      serviceKey: serviceName,
      environment,
      repoKey: serviceKeyOf(repoId),
      filePath: route.filePath || normalizeRepoRelPath(contract.symbolRef.filePath),
      handlerSymbolId: contract.symbolUid || undefined,
      handlerName: contract.symbolName || undefined,
      handlerKind: undefined,
      handlerFilePath: normalizeRepoRelPath(contract.symbolRef.filePath) || undefined,
      handlerStartLine: line,
    });
  }
  return out;
}

function buildEvidence(
  repoId: string,
  contracts: ExtractedContract[],
): CrossRepoCallEvidence[] {
  const out: CrossRepoCallEvidence[] = [];
  const seen = new Set<string>();
  for (const contract of contracts) {
    if (contract.role !== 'consumer') continue;
    const meta = contract.meta ?? {};
    const rawPath = asString(meta.rawPath ?? meta.path);
    const path =
      asString(meta.path) || normalizeConsumerPath(rawPath) || normalizeHttpPath(rawPath);
    if (!path || isNoisyHttpPath(path)) continue;
    const method = normalizeMethod(asString(meta.method));
    const serviceName = normalizeServiceName(meta.serviceName);
    const host = extractHttpHost(rawPath);
    const filePath = normalizeRepoRelPath(contract.symbolRef.filePath);
    const nodeId = contract.symbolUid || `File:${filePath}`;
    const sourceLine = asNumber(meta.line);
    const evidence: CrossRepoCallEvidence = {
      repoId,
      nodeId,
      nodeKind: contract.symbolUid ? 'symbol' : 'file',
      name: contract.symbolName || contract.symbolRef.name || 'fetch',
      filePath,
      method,
      path,
      ...(rawPath ? { rawPath } : {}),
      ...(serviceName ? { serviceName } : {}),
      ...(host ? { host } : {}),
      environments: resolveEvidenceEnvironments(repoId, serviceName, host),
      ...(sourceLine !== undefined ? { sourceLine } : {}),
      confidence: Number.isFinite(contract.confidence) ? contract.confidence : 0.9,
      ...(typeof meta.framework === 'string' ? { framework: meta.framework } : {}),
      ...(typeof meta.extractionStrategy === 'string'
        ? { extractionStrategy: meta.extractionStrategy }
        : {}),
    };
    const key = [
      evidence.nodeId,
      evidence.method,
      evidence.path,
      evidence.serviceName ?? '',
      evidence.host ?? '',
    ].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(evidence);
  }
  return out;
}

function toProviderRoute(row: ProviderRow): CrossRepoProviderRoute | null {
  const repoId = asString(row.repoId);
  const routeId = asString(row.routeId);
  const path = asString(row.path) || normalizeHttpPath(asString(row.rawPath));
  if (!repoId || !routeId || !path) return null;
  const normalizedService = normalizeServiceName(asString(row.serviceName)) ?? undefined;
  const serviceName = normalizedService
    ? serviceKeyOf(normalizedService) || normalizedService
    : undefined;
  const environment = asString(row.environment) || undefined;
  const startLine = asNumber(row.handlerStartLine);
  return {
    repoId,
    routeId,
    method: asString(row.method).trim().toUpperCase() || '*',
    path,
    rawPath: asString(row.rawPath) || undefined,
    serviceName,
    serviceKey: serviceName || serviceKeyOf(repoId),
    environment,
    repoKey: serviceKeyOf(repoId),
    filePath: normalizeRepoRelPath(asString(row.filePath)),
    handlerSymbolId: asString(row.handlerSymbolId) || undefined,
    handlerName: asString(row.handlerName) || undefined,
    handlerKind: asString(row.handlerKind) || undefined,
    handlerFilePath: asString(row.handlerFilePath) || undefined,
    handlerStartLine: startLine,
  };
}

async function loadGlobalProviders(
  excludeRepoId: string,
  paths: Iterable<string>,
): Promise<CrossRepoProviderRoute[]> {
  const uniquePaths = [...new Set([...paths].filter(Boolean))];
  if (uniquePaths.length === 0) return [];
  const out: CrossRepoProviderRoute[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < uniquePaths.length; i += PROVIDER_BATCH_SIZE) {
    const batch = uniquePaths.slice(i, i + PROVIDER_BATCH_SIZE);
    const rows = await executeReadCypher(
      `
MATCH (r:Route)
WHERE r.repoId <> $repoId AND r.normalizedPath IN $paths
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
      `.trim(),
      { repoId: excludeRepoId, paths: batch },
    );
    for (const row of rows) {
      const provider = toProviderRoute(row as ProviderRow);
      if (!provider) continue;
      const key = `${provider.repoId}|${provider.routeId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(provider);
    }
  }
  return out;
}

function parseCallerRows(
  rows: CallerRow[],
  excludeRepoId: string,
  seenNodes: Set<string>,
  sourceKeys: Set<string>,
): CrossRepoCallEvidence[] {
  const out: CrossRepoCallEvidence[] = [];
  for (const row of rows) {
    const callerRepoId = asString(row.repoId);
    const nodeId = asString(row.nodeId);
    if (!callerRepoId || callerRepoId === excludeRepoId) continue;
    const nodeKey = `${callerRepoId}|${nodeId}`;
    if (seenNodes.has(nodeKey)) continue;
    seenNodes.add(nodeKey);
    const fallbackName = asString(row.name);
    const fallbackFilePath = normalizeRepoRelPath(asString(row.filePath));
    let produced = false;
    for (const rawCall of safeJsonArray(row.calls)) {
      if (!rawCall || typeof rawCall !== 'object') continue;
      const call = rawCall as Record<string, unknown>;
      const path = asString(call.path);
      if (!path || isNoisyHttpPath(path)) continue;
      const serviceName = normalizeServiceName(asString(call.serviceName));
      const host = asString(call.host) || undefined;
      const sourceLine = asNumber(call.sourceLine);
      const storedEnvs = Array.isArray(call.environments)
        ? call.environments.filter((env): env is string => typeof env === 'string')
        : [];
      produced = true;
      out.push({
        repoId: callerRepoId,
        nodeId,
        nodeKind: call.nodeKind === 'file' ? 'file' : 'symbol',
        name: asString(call.name) || fallbackName || 'fetch',
        filePath: normalizeRepoRelPath(asString(call.filePath)) || fallbackFilePath,
        method: normalizeMethod(asString(call.method)),
        path,
        ...(asString(call.rawPath) ? { rawPath: asString(call.rawPath) } : {}),
        ...(serviceName ? { serviceName } : {}),
        ...(host ? { host } : {}),
        environments:
          storedEnvs.length > 0
            ? storedEnvs
            : resolveEvidenceEnvironments(callerRepoId, serviceName, host),
        ...(sourceLine !== undefined ? { sourceLine } : {}),
        confidence: asNumber(call.confidence) ?? 0.85,
        ...(asString(call.framework) ? { framework: asString(call.framework) } : {}),
        ...(asString(call.extractionStrategy)
          ? { extractionStrategy: asString(call.extractionStrategy) }
          : {}),
      });
    }
    if (produced) sourceKeys.add(nodeKey);
  }
  return out;
}

const CALLER_LOOKUP_RETURN = `
RETURN DISTINCT node.repoId AS repoId,
       node.id AS nodeId,
       node.name AS name,
       node.filePath AS filePath,
       node.crossRepoHttpCalls AS calls
`.trim();

async function loadInboundCallerEvidence(
  repoId: string,
  providerPaths: string[],
): Promise<{ evidence: CrossRepoCallEvidence[]; sourceKeys: Set<string> }> {
  const tokens = [
    ...new Set(providerPaths.filter((p) => !isNoisyHttpPath(p)).map(crossRepoPathToken)),
  ];
  if (tokens.length === 0) return { evidence: [], sourceKeys: new Set<string>() };
  const seenNodes = new Set<string>();
  const sourceKeys = new Set<string>();
  const existing = (await executeReadCypher(
    `
MATCH (node:CodeNode)-[:CROSS_REPO_CALL]->(:Route {repoId: $repoId})
WHERE node.repoId <> $repoId AND node.crossRepoHttpCalls IS NOT NULL
${CALLER_LOOKUP_RETURN}
    `.trim(),
    { repoId },
  )) as CallerRow[];
  const evidence = parseCallerRows(existing, repoId, seenNodes, sourceKeys);
  // Fulltext recovery is the only way to recover inbound edges already removed
  // by DETACH DELETE during provider index rebuild, so query one token at a
  // time instead of OR-ing all paths into one globally capped query.
  // shortcut: 每个精确路径 token 最多恢复 FULLTEXT_LOOKUP_LIMIT 个调用节点，
  // 超过时需改为分页/增量索引。
  for (const token of tokens) {
    const rows = (await executeReadCypher(
      `
CALL db.index.fulltext.queryNodes('cross_repo_http_calls_fts', $query, {limit: $limit}) YIELD node, score
WHERE node.repoId <> $repoId AND node.crossRepoHttpCalls IS NOT NULL
${CALLER_LOOKUP_RETURN}
LIMIT $limit
      `.trim(),
      {
        repoId,
        query: token,
        limit: neo4j.int(FULLTEXT_LOOKUP_LIMIT),
      },
    )) as CallerRow[];
    evidence.push(...parseCallerRows(rows, repoId, seenNodes, sourceKeys));
  }
  return { evidence, sourceKeys };
}

function cleanProps(props: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(props).filter(([, value]) => value !== undefined && value !== null),
  );
}

function buildEdge(
  evidence: CrossRepoCallEvidence,
  candidate: CrossRepoMatchCandidate,
  updatedAt: string,
): EdgeDraft {
  const provider = candidate.provider;
  return {
    fromRepoId: evidence.repoId,
    fromId: evidence.nodeId,
    toRepoId: provider.repoId,
    toId: provider.routeId,
    props: cleanProps({
      type: 'CROSS_REPO_CALL',
      method: evidence.method,
      path: provider.path,
      serviceName: provider.serviceName || provider.serviceKey || provider.repoKey || '',
      matchType: candidate.matchType,
      confidence: candidate.confidence,
      sourceLine: evidence.sourceLine ?? 0,
      updatedAt,
      consumerRepoId: evidence.repoId,
      consumerNodeId: evidence.nodeId,
      consumerName: evidence.name,
      consumerFilePath: evidence.filePath,
      consumerPath: evidence.path,
      consumerRawPath: evidence.rawPath,
      consumerServiceName: evidence.serviceName,
      consumerHost: evidence.host,
      providerRepoId: provider.repoId,
      providerRouteId: provider.routeId,
      providerRawPath: provider.rawPath,
      providerFilePath: provider.filePath,
      providerHandlerSymbolId: provider.handlerSymbolId,
      environment: provider.environment || evidence.environments[0],
      framework: evidence.framework,
      extractionStrategy: evidence.extractionStrategy,
    }),
  };
}

function addEdge(
  edges: Map<string, EdgeDraft>,
  evidence: CrossRepoCallEvidence,
  candidate: CrossRepoMatchCandidate,
  updatedAt: string,
): void {
  const draft = buildEdge(evidence, candidate, updatedAt);
  const key = [draft.fromRepoId, draft.fromId, draft.toRepoId, draft.toId].join('|');
  const existing = edges.get(key);
  if (!existing || Number(draft.props.confidence) > Number(existing.props.confidence)) {
    edges.set(key, draft);
  }
}

function groupEvidenceByNode(
  evidence: CrossRepoCallEvidence[],
): NodeEvidenceGroup[] {
  const groups = new Map<string, NodeEvidenceGroup>();
  for (const item of evidence) {
    const group = groups.get(item.nodeId) ?? {
      nodeId: item.nodeId,
      calls: [],
      keys: new Set<string>(),
    };
    groups.set(item.nodeId, group);
    for (const key of crossRepoEvidenceKeys(item.path)) group.keys.add(key);
    group.calls.push({
      nodeKind: item.nodeKind,
      name: item.name,
      filePath: item.filePath,
      method: item.method,
      path: item.path,
      rawPath: item.rawPath,
      serviceName: item.serviceName,
      host: item.host,
      environments: item.environments,
      sourceLine: item.sourceLine,
      confidence: item.confidence,
      framework: item.framework,
      extractionStrategy: item.extractionStrategy,
    });
  }
  return [...groups.values()];
}

export async function runCrossRepoAssociation(
  input: CrossRepoAssociationInput,
): Promise<CrossRepoAssociationSummary> {
  const repoId = input.repoId.trim();
  if (!repoId) throw new Error('跨项目关联同步需要非空的 repoId');
  if (!input.repoPath) throw new Error('跨项目关联同步需要仓库路径');
  const updatedAt = new Date().toISOString();

  const handle: RepoHandle = {
    id: repoId,
    path: repoId,
    repoPath: input.repoPath,
    storagePath: '',
  };
  const contracts = await new HttpRouteExtractor().extract(
    createNeo4jCodeGraphExecutor(repoId),
    input.repoPath,
    handle,
  );
  const routeRows = await readCurrentRouteRows(repoId);
  const providerRoutes = buildProviderRoutes(repoId, contracts, routeRows);
  if (routeRows.length > 0 && providerRoutes.length === 0) {
    throw new Error(`跨项目关联同步未能提取到 ${repoId} 的 HTTP 提供方路由，保留旧关联`);
  }
  const evidence = buildEvidence(repoId, contracts);

  const outgoingPaths = new Set<string>();
  for (const item of evidence) {
    outgoingPaths.add(item.path);
    const gateway = gatewayParts(item.path);
    if (gateway) outgoingPaths.add(gateway.suffix);
  }
  const outgoingProviders = await loadGlobalProviders(repoId, outgoingPaths);

  const edges = new Map<string, EdgeDraft>();
  let candidates = 0;
  for (const item of evidence) {
    const result = matchCrossRepoEvidence(item, outgoingProviders);
    if (result.match) {
      addEdge(edges, item, result.match, updatedAt);
    } else if (result.candidates.length > 1) {
      candidates += result.candidates.length;
    }
  }

  const inboundLookup = await loadInboundCallerEvidence(
    repoId,
    providerRoutes.map((route) => route.path),
  );
  const inboundEvidence = inboundLookup.evidence;
  if (inboundEvidence.length > 0) {
    const inboundPaths = new Set<string>(providerRoutes.map((route) => route.path));
    for (const item of inboundEvidence) {
      inboundPaths.add(item.path);
      const gateway = gatewayParts(item.path);
      if (gateway) inboundPaths.add(gateway.suffix);
    }
    const globalInboundProviders = await loadGlobalProviders(repoId, inboundPaths);
    const allProviders = [...providerRoutes, ...globalInboundProviders];
    for (const item of inboundEvidence) {
      const result = matchCrossRepoEvidence(item, allProviders);
      if (result.match && result.match.provider.repoId === repoId) {
        addEdge(edges, item, result.match, updatedAt);
      } else if (!result.match && result.candidates.length > 1) {
        candidates += result.candidates.length;
      }
    }
  }

  const evidenceGroups = groupEvidenceByNode(evidence);
  const routeProps = providerRoutes.map((route) => ({
    routeId: route.routeId,
    normalizedPath: route.path,
    serviceName: route.serviceName || '',
    environment: route.environment || '',
  }));
  const edgeRows = [...edges.values()];

  await withNeo4jSession(async (session) => {
    await session.executeWrite(async (tx) => {
      await tx.run(
        `MATCH (from:CodeNode {repoId: $repoId})-[r:CROSS_REPO_CALL]->(:Route) DELETE r`,
        { repoId },
      );
      const coveredRouteIds = providerRoutes.map((route) => route.routeId);
      const inboundSources = [...inboundLookup.sourceKeys].map((key) => {
        const separator = key.indexOf('|');
        return { repoId: key.slice(0, separator), nodeId: key.slice(separator + 1) };
      });
      if (coveredRouteIds.length > 0 && inboundSources.length > 0) {
        await tx.run(
          `
UNWIND $sources AS source
MATCH (from:CodeNode {repoId: source.repoId, id: source.nodeId})-[r:CROSS_REPO_CALL]->(to:Route {repoId: $repoId})
WHERE to.id IN $coveredRouteIds
DELETE r
          `.trim(),
          { repoId, coveredRouteIds, sources: inboundSources },
        );
      }
      if (routeProps.length > 0) {
        await tx.run(
          `
UNWIND $routes AS route
MATCH (r:Route {repoId: $repoId, id: route.routeId})
SET r.normalizedPath = route.normalizedPath,
    r.serviceName = route.serviceName,
    r.environment = route.environment,
    r.crossRepoUpdatedAt = $updatedAt
          `.trim(),
          { repoId, routes: routeProps, updatedAt },
        );
      }
      await tx.run(
        `
MATCH (n:CodeNode {repoId: $repoId})
WHERE n.crossRepoHttpCalls IS NOT NULL OR n.crossRepoHttpCallKeys IS NOT NULL
REMOVE n.crossRepoHttpCalls, n.crossRepoHttpCallKeys, n.crossRepoHttpCallUpdatedAt
        `.trim(),
        { repoId },
      );
      if (evidenceGroups.length > 0) {
        await tx.run(
          `
UNWIND $nodes AS row
MATCH (n:CodeNode {repoId: $repoId, id: row.nodeId})
SET n.crossRepoHttpCalls = row.callsJson,
    n.crossRepoHttpCallKeys = row.keys,
    n.crossRepoHttpCallUpdatedAt = $updatedAt
          `.trim(),
          {
            repoId,
            updatedAt,
            nodes: evidenceGroups.map((group) => ({
              nodeId: group.nodeId,
              callsJson: JSON.stringify(group.calls),
              keys: [...group.keys],
            })),
          },
        );
      }
      if (edgeRows.length > 0) {
        await tx.run(
          `
UNWIND $edges AS edge
MATCH (from:CodeNode {repoId: edge.fromRepoId, id: edge.fromId})
MATCH (to:Route {repoId: edge.toRepoId, id: edge.toId})
MERGE (from)-[r:CROSS_REPO_CALL]->(to)
SET r = edge.props
          `.trim(),
          { edges: edgeRows },
        );
      }
    });
  });

  logger.debug(
    `[cross-repo-association] ${repoId}: routes=${providerRoutes.length}, callers=${evidence.length}, edges=${edgeRows.length}`,
  );
  return {
    repoId,
    providerRoutes: providerRoutes.length,
    callers: evidence.length,
    edges: edgeRows.length,
    candidates,
    updatedAt,
  };
}
