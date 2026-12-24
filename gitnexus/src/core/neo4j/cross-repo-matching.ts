import { createHash } from 'node:crypto';
import { DEFAULT_NOISY_HTTP_PATHS } from '../group/matching.js';

export type CrossRepoMatchType =
  | 'service_exact'
  | 'host_mapping'
  | 'gateway_mapping'
  | 'path_unique';

export interface CrossRepoCallEvidence {
  repoId: string;
  nodeId: string;
  nodeKind: 'symbol' | 'file';
  name: string;
  filePath: string;
  method: string;
  path: string;
  rawPath?: string;
  serviceName?: string;
  host?: string;
  environments: string[];
  sourceLine?: number;
  confidence: number;
  framework?: string;
  extractionStrategy?: string;
}

export interface CrossRepoProviderRoute {
  repoId: string;
  routeId: string;
  method: string;
  path: string;
  rawPath?: string;
  serviceName?: string;
  serviceKey?: string;
  environment?: string;
  repoKey?: string;
  filePath: string;
  handlerSymbolId?: string;
  handlerName?: string;
  handlerKind?: string;
  handlerFilePath?: string;
  handlerStartLine?: number;
}

export interface CrossRepoMatchCandidate {
  provider: CrossRepoProviderRoute;
  matchType: CrossRepoMatchType;
  confidence: number;
  reason: 'matched' | 'ambiguous' | 'ambiguous_environment' | 'environment_conflict';
}

export interface CrossRepoMatchResult {
  match: CrossRepoMatchCandidate | null;
  candidates: CrossRepoMatchCandidate[];
  reason?: string;
  evidenceKeys: string[];
}

const ENVIRONMENT_ALIASES: Record<string, string> = {
  dev: 'dev',
  develop: 'dev',
  development: 'dev',
  test: 'test',
  testing: 'test',
  qa: 'qa',
  uat: 'uat',
  stage: 'staging',
  staging: 'staging',
  pre: 'pre',
  preprod: 'pre',
  prod: 'prod',
  production: 'prod',
  gray: 'gray',
  grey: 'gray',
  canary: 'gray',
};

const NOISY_PATH_SUFFIXES = [
  '/health',
  '/healthz',
  '/ping',
  '/ready',
  '/readiness',
  '/liveness',
  '/actuator/health',
];

const CONFIDENCE_BY_MATCH_TYPE: Record<CrossRepoMatchType, number> = {
  service_exact: 0.95,
  host_mapping: 0.85,
  gateway_mapping: 0.85,
  path_unique: 0.75,
};

const MATCH_TIER: Record<CrossRepoMatchType, number> = {
  service_exact: 4,
  host_mapping: 3,
  gateway_mapping: 3,
  path_unique: 2,
};

const HOST_KEY_IGNORED_TOKENS = new Set([
  'api',
  'www',
  'gateway',
  'gw',
  'internal',
  'svc',
  'com',
  'cn',
  'net',
  'io',
  'org',
  'local',
]);

function identifierTokens(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

export function extractEnvironments(raw?: string): string[] {
  if (!raw) return [];
  const envs = identifierTokens(raw)
    .map((token) => ENVIRONMENT_ALIASES[token])
    .filter((env): env is string => Boolean(env));
  return [...new Set(envs)];
}

export function serviceKeyOf(raw?: string): string {
  if (!raw) return '';
  const tokens = identifierTokens(raw).filter((token) => !ENVIRONMENT_ALIASES[token]);
  return tokens.join('-').toUpperCase();
}

export function canonicalServiceName(raw?: string): string {
  const tokens = identifierTokens(raw ?? '');
  return tokens.join('-').toUpperCase();
}

export function normalizeMethod(method?: string): string {
  return String(method ?? '').trim().toUpperCase() || 'GET';
}

function methodsCompatible(consumerMethod: string, providerMethod?: string): boolean {
  const consumer = normalizeMethod(consumerMethod);
  const provider = String(providerMethod ?? '').trim().toUpperCase();
  if (consumer === '*' || provider === '*' || provider === '') return true;
  return consumer === provider;
}

export function isNoisyHttpPath(rawPath: string): boolean {
  let pathName = String(rawPath ?? '')
    .trim()
    .split('?')[0]
    .toLowerCase()
    .replace(/\/+$/, '');
  if (!pathName) return false;
  if (!pathName.startsWith('/')) pathName = `/${pathName}`;
  if ((DEFAULT_NOISY_HTTP_PATHS as readonly string[]).includes(pathName)) return true;
  if (NOISY_PATH_SUFFIXES.some((suffix) => pathName === suffix || pathName.endsWith(suffix))) {
    return true;
  }
  const segments = pathName.split('/').filter(Boolean);
  return segments.length > 0 && segments.every((segment) => segment === '{param}');
}

export function extractHttpHost(rawPath?: string): string | undefined {
  if (!rawPath || !/^https?:\/\//i.test(rawPath.trim())) return undefined;
  if (/[${}]/.test(rawPath)) return undefined;
  try {
    const hostname = new URL(rawPath.trim()).hostname.toLowerCase();
    return hostname || undefined;
  } catch {
    return undefined;
  }
}

export function gatewayParts(
  normalizedPath: string,
): { key: string; suffix: string } | null {
  const segments = normalizedPath.split('/').filter(Boolean);
  if (segments.length < 2) return null;
  const [first, ...rest] = segments;
  if (!first || first === '{param}') return null;
  return {
    key: serviceKeyOf(first),
    suffix: `/${rest.join('/')}`,
  };
}

export function crossRepoPathToken(normalizedPath: string): string {
  const digest = createHash('sha1').update(normalizedPath).digest('hex').slice(0, 16);
  return `p${digest}`;
}

export function crossRepoEvidenceKeys(normalizedPath: string): string[] {
  const keys = [crossRepoPathToken(normalizedPath)];
  const gateway = gatewayParts(normalizedPath);
  if (gateway) keys.push(crossRepoPathToken(gateway.suffix));
  return [...new Set(keys)];
}

function hostMatchesService(
  host: string | undefined,
  providerKeys: ReadonlySet<string>,
): boolean {
  if (!host) return false;
  const hostTokens = identifierTokens(host).filter(
    (token) => !ENVIRONMENT_ALIASES[token] && !HOST_KEY_IGNORED_TOKENS.has(token),
  );
  if (hostTokens.length === 0) return false;
  const hostKey = hostTokens.join('-').toUpperCase();
  for (const key of providerKeys) {
    if (!key) continue;
    if (hostKey === key) return true;
    const keyTokens = key.split('-');
    for (let i = 0; i + keyTokens.length <= hostTokens.length; i++) {
      const joined = hostTokens
        .slice(i, i + keyTokens.length)
        .join('-')
        .toUpperCase();
      if (joined === key) return true;
    }
  }
  return false;
}

function providerIdentity(provider: CrossRepoProviderRoute): {
  serviceKeys: Set<string>;
  environments: string[];
} {
  const serviceKey =
    provider.serviceKey ||
    serviceKeyOf(provider.serviceName) ||
    serviceKeyOf(provider.repoId);
  const repoKey = provider.repoKey || serviceKeyOf(provider.repoId);
  const serviceKeys = new Set([serviceKey, repoKey].filter(Boolean));
  const envs = provider.environment
    ? [provider.environment]
    : extractEnvironments(provider.serviceName).length > 0
      ? extractEnvironments(provider.serviceName)
      : extractEnvironments(provider.repoId);
  return { serviceKeys, environments: envs };
}

function evidenceEnvironments(evidence: CrossRepoCallEvidence): string[] {
  if (evidence.environments.length > 0) return evidence.environments;
  const fromService = extractEnvironments(evidence.serviceName);
  if (fromService.length > 0) return fromService;
  const fromHost = extractEnvironments(evidence.host);
  if (fromHost.length > 0) return fromHost;
  return extractEnvironments(evidence.repoId);
}

function environmentsCompatible(
  consumerEnvs: string[],
  providerEnvs: string[],
): 'compatible' | 'unknown' | 'conflict' {
  if (consumerEnvs.length === 0 || providerEnvs.length === 0) return 'unknown';
  return consumerEnvs.some((env) => providerEnvs.includes(env)) ? 'compatible' : 'conflict';
}

interface CandidateEvaluation {
  provider: CrossRepoProviderRoute;
  matchType: CrossRepoMatchType;
  environment: 'compatible' | 'unknown' | 'conflict';
}

function evaluateProvider(
  evidence: CrossRepoCallEvidence,
  provider: CrossRepoProviderRoute,
  consumerEnvs: string[],
  evidenceServiceKey: string,
): CandidateEvaluation | null {
  if (provider.repoId === evidence.repoId) return null;
  if (!methodsCompatible(evidence.method, provider.method)) return null;
  const identity = providerIdentity(provider);
  const env = environmentsCompatible(consumerEnvs, identity.environments);

  const directPath = provider.path === evidence.path;
  const gateway = gatewayParts(evidence.path);
  const gatewayMatch =
    !directPath &&
    gateway !== null &&
    gateway.suffix === provider.path &&
    identity.serviceKeys.has(gateway.key);

  const hasServiceIdentity = Boolean(evidence.serviceName && evidenceServiceKey);
  const hasHostIdentity = Boolean(evidence.host);
  const serviceMatched =
    hasServiceIdentity && identity.serviceKeys.has(evidenceServiceKey);
  const hostMatched = hasHostIdentity && hostMatchesService(evidence.host, identity.serviceKeys);

  let matchType: CrossRepoMatchType | null = null;
  if (directPath) {
    if (serviceMatched) matchType = 'service_exact';
    else if (hostMatched) matchType = 'host_mapping';
    else if (!hasServiceIdentity && !hasHostIdentity) matchType = 'path_unique';
  }
  if (!matchType && gatewayMatch) {
    if (hasServiceIdentity && !serviceMatched) return null;
    matchType = 'gateway_mapping';
  }
  if (!matchType) return null;
  if (env === 'conflict') return null;
  return { provider, matchType, environment: env };
}

export function matchCrossRepoEvidence(
  evidence: CrossRepoCallEvidence,
  providers: readonly CrossRepoProviderRoute[],
): CrossRepoMatchResult {
  const evidenceKeys = crossRepoEvidenceKeys(evidence.path);
  if (isNoisyHttpPath(evidence.path)) {
    return { match: null, candidates: [], reason: 'noisy_path', evidenceKeys };
  }
  const consumerEnvs = evidenceEnvironments(evidence);
  const evidenceServiceKey = serviceKeyOf(evidence.serviceName);

  const evaluations: CandidateEvaluation[] = [];
  const seen = new Set<string>();
  for (const provider of providers) {
    const evaluation = evaluateProvider(
      evidence,
      provider,
      consumerEnvs,
      evidenceServiceKey,
    );
    if (!evaluation) continue;
    const identity = `${provider.repoId}|${provider.routeId}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    evaluations.push(evaluation);
  }
  if (evaluations.length === 0) {
    return { match: null, candidates: [], reason: 'no_match', evidenceKeys };
  }

  const bestTier = Math.max(...evaluations.map((e) => MATCH_TIER[e.matchType]));
  const top = evaluations.filter((e) => MATCH_TIER[e.matchType] === bestTier);
  const hasUnknownEnvironment = top.some((e) => e.environment === 'unknown');
  const toCandidate = (
    evaluation: CandidateEvaluation,
    reason: CrossRepoMatchCandidate['reason'],
  ): CrossRepoMatchCandidate => ({
    provider: evaluation.provider,
    matchType: evaluation.matchType,
    confidence: CONFIDENCE_BY_MATCH_TYPE[evaluation.matchType],
    reason,
  });

  if (top.length === 1) {
    const winner = top[0]!;
    if (winner.environment === 'unknown') {
      const allEvaluated = evaluations.map((e) => toCandidate(e, 'matched'));
      return {
        match: toCandidate(winner, 'matched'),
        candidates: allEvaluated,
        evidenceKeys,
      };
    }
    return {
      match: toCandidate(winner, 'matched'),
      candidates: [toCandidate(winner, 'matched')],
      evidenceKeys,
    };
  }

  const ambiguityReason = hasUnknownEnvironment
    ? 'ambiguous_environment'
    : 'ambiguous';
  return {
    match: null,
    candidates: top.map((e) => toCandidate(e, ambiguityReason)),
    reason: ambiguityReason,
    evidenceKeys,
  };
}

export function crossRepoProviderEnvironment(provider: CrossRepoProviderRoute): string[] {
  return providerIdentity(provider).environments;
}
