import neo4j from 'neo4j-driver';
import { withNeo4jSession } from './driver.js';
import { executeReadCypher } from './read-adapter.js';
import { sanitizeNeo4jError, sanitizeNeo4jErrorMessage } from './error-sanitizer.js';
import {
  GROUP_ASSOCIATION_CONSTRAINTS,
  GROUP_ASSOCIATION_INDEXES,
  NO_GROUP_ASSOCIATION_ERROR,
} from './group-association-schema.js';
import {
  contractNodeId,
  createContractLookupIndex,
  findContractNode,
  indexContract,
  type ContractLookupIndex,
} from '../group/bridge-db.js';
import { BRIDGE_SCHEMA_VERSION } from '../group/bridge-schema.js';
import { compareCodeUnits } from '../../lib/utils.js';
import type {
  BridgeMeta,
  ContractRegistry,
  ContractRole,
  ContractType,
  CrossLink,
  CrossLinkEndpoint,
  MatchType,
  RepoSnapshot,
  ServiceNode,
  StoredContract,
  SymbolRef,
} from '../group/types.js';

export {
  GROUP_ASSOCIATION_CONSTRAINTS,
  GROUP_ASSOCIATION_INDEXES,
  NO_GROUP_ASSOCIATION_ERROR,
};

/** 单次 UNWIND 写入批大小，避免超大组一次提交过多参数。 */
export const GROUP_ASSOCIATION_WRITE_BATCH_SIZE = 500;
/** Neo4j 组关联写入事务超时时间（毫秒）。 */
export const GROUP_ASSOCIATION_WRITE_TIMEOUT_MS = 600_000;

const GROUP_ASSOCIATION_LABELS = ['Group', 'RepoSnapshot', 'Service', 'Contract'] as const;

const SCHEMA_ERROR_PREFIX = 'Failed to ensure Neo4j group association schema';
const READ_ERROR_PREFIX = 'Failed to read Neo4j group association';
const WRITE_ERROR_PREFIX = 'Failed to write Neo4j group association';
const QUERY_ERROR_PREFIX = 'Failed to query Neo4j group association';

const GROUP_NAME_REQUIRED_ERROR = 'groupName must be a non-empty string.';
const REGISTRY_REQUIRED_ERROR = 'registry must be an object.';
const DIRECTION_ERROR = 'direction must be upstream or downstream.';
const LOCAL_REPO_REQUIRED_ERROR = 'localRepo must be a non-empty string.';
const UIDS_REQUIRED_ERROR = 'uids must be an array of strings.';
const FROM_REPO_REQUIRED_ERROR = 'fromRepo must be a non-empty string.';
const LIMIT_REQUIRED_ERROR = 'limit must be a positive integer.';

const DELETE_GROUP_SCOPED_CYPHER = `
MATCH (n)
WHERE n.groupName = $groupName
  AND (${GROUP_ASSOCIATION_LABELS.map((label) => `n:${label}`).join(' OR ')})
DETACH DELETE n
`.trim();

const CREATE_GROUP_CYPHER = `
CREATE (g:Group {
  groupName: $groupName,
  version: $version,
  generatedAt: $generatedAt,
  missingRepos: $missingRepos,
  hasUnreadableRepos: $hasUnreadableRepos,
  unreadableRepos: $unreadableRepos,
  hasSuppressedMatchStages: $hasSuppressedMatchStages,
  suppressedMatchStages: $suppressedMatchStages
})
`.trim();

const CREATE_REPO_SNAPSHOTS_CYPHER = `
UNWIND $snapshots AS row
MATCH (g:Group {groupName: $groupName})
CREATE (s:RepoSnapshot {
  groupName: $groupName,
  repoPath: row.repoPath,
  indexedAt: row.indexedAt,
  lastCommit: row.lastCommit,
  ordinal: row.ordinal
})
CREATE (g)-[:HAS_SNAPSHOT]->(s)
`.trim();

const CREATE_SERVICES_CYPHER = `
UNWIND $services AS row
MATCH (g:Group {groupName: $groupName})
CREATE (s:Service {
  groupName: $groupName,
  id: row.id,
  ordinal: row.ordinal,
  serviceName: row.serviceName,
  displayName: row.displayName,
  repo: row.repo
})
SET s.service = row.service
SET s.source = row.source
CREATE (g)-[:HAS_SERVICE]->(s)
`.trim();

const CREATE_CONTRACTS_CYPHER = `
UNWIND $contracts AS row
MATCH (g:Group {groupName: $groupName})
CREATE (c:Contract {
  groupName: $groupName,
  id: row.id,
  ordinal: row.ordinal,
  contractId: row.contractId,
  type: row.type,
  role: row.role,
  repo: row.repo,
  symbolUid: row.symbolUid,
  filePath: row.filePath,
  symbolName: row.symbolName,
  symbolRefJson: row.symbolRefJson,
  confidence: row.confidence,
  metaJson: row.metaJson
})
SET c.service = row.service
CREATE (g)-[:HAS_CONTRACT]->(c)
`.trim();

const CREATE_CONTRACT_LINKS_CYPHER = `
UNWIND $links AS row
MATCH (consumer:Contract {groupName: $groupName, id: row.fromId})
MATCH (provider:Contract {groupName: $groupName, id: row.toId})
CREATE (consumer)-[l:ContractLink {
  matchType: row.matchType,
  confidence: row.confidence,
  contractId: row.contractId,
  fromRepo: row.fromRepo,
  toRepo: row.toRepo,
  serviceName: row.serviceName,
  type: row.type,
  ordinal: row.ordinal
}]->(provider)
FOREACH (_ IN CASE WHEN row.degraded = true THEN [1] ELSE [] END | SET l.degraded = true)
`.trim();

const GROUP_META_RETURN = `g.version AS version,
       g.generatedAt AS generatedAt,
       g.missingRepos AS missingRepos,
       g.hasUnreadableRepos AS hasUnreadableRepos,
       g.unreadableRepos AS unreadableRepos,
       g.hasSuppressedMatchStages AS hasSuppressedMatchStages,
       g.suppressedMatchStages AS suppressedMatchStages`;

const READ_GROUP_CYPHER = `
MATCH (g:Group {groupName: $groupName})
RETURN ${GROUP_META_RETURN}
`.trim();

const READ_GROUP_ASSOCIATION_CYPHER = `
MATCH (g:Group {groupName: $groupName})
OPTIONAL MATCH (g)-[:HAS_SNAPSHOT]->(s:RepoSnapshot)
WITH g, collect(CASE WHEN s IS NULL THEN null ELSE {
  repoPath: s.repoPath,
  indexedAt: s.indexedAt,
  lastCommit: s.lastCommit,
  ordinal: s.ordinal
} END) AS snapshotRows
OPTIONAL MATCH (g)-[:HAS_SERVICE]->(svc:Service)
WITH g, snapshotRows, collect(CASE WHEN svc IS NULL THEN null ELSE {
  serviceName: svc.serviceName,
  displayName: svc.displayName,
  repo: svc.repo,
  service: svc.service,
  source: svc.source,
  ordinal: svc.ordinal
} END) AS serviceRows
OPTIONAL MATCH (g)-[:HAS_CONTRACT]->(c:Contract)
WITH g, snapshotRows, serviceRows, collect(CASE WHEN c IS NULL THEN null ELSE {
  id: c.id,
  ordinal: c.ordinal,
  contractId: c.contractId,
  type: c.type,
  role: c.role,
  repo: c.repo,
  service: c.service,
  symbolUid: c.symbolUid,
  filePath: c.filePath,
  symbolName: c.symbolName,
  symbolRefJson: c.symbolRefJson,
  confidence: c.confidence,
  metaJson: c.metaJson
} END) AS contractRows
OPTIONAL MATCH (g)-[:HAS_CONTRACT]->(consumer:Contract)-[l:ContractLink]->(provider:Contract)
WHERE consumer.groupName = $groupName
  AND provider.groupName = $groupName
WITH g, snapshotRows, serviceRows, contractRows, collect(CASE WHEN l IS NULL THEN null ELSE {
  fromRepo: consumer.repo,
  fromService: consumer.service,
  fromSymbolUid: consumer.symbolUid,
  fromFilePath: consumer.filePath,
  fromSymbolName: consumer.symbolName,
  fromSymbolRefJson: consumer.symbolRefJson,
  toRepo: provider.repo,
  toService: provider.service,
  toSymbolUid: provider.symbolUid,
  toFilePath: provider.filePath,
  toSymbolName: provider.symbolName,
  toSymbolRefJson: provider.symbolRefJson,
  matchType: l.matchType,
  confidence: l.confidence,
  contractId: l.contractId,
  linkFromRepo: l.fromRepo,
  linkToRepo: l.toRepo,
  serviceName: l.serviceName,
  type: l.type,
  ordinal: l.ordinal,
  degraded: l.degraded
} END) AS linkRows
RETURN ${GROUP_META_RETURN},
       snapshotRows,
       serviceRows,
       contractRows,
       linkRows
`.trim();

const READ_GROUP_SNAPSHOT_CYPHER = `
MATCH (g:Group {groupName: $groupName})
OPTIONAL MATCH (g)-[:HAS_CONTRACT]->(consumer:Contract)-[l:ContractLink]->(provider:Contract)
WHERE consumer.groupName = $groupName
  AND provider.groupName = $groupName
WITH g, collect(CASE WHEN l IS NULL THEN null ELSE {
  consumerRepo: consumer.repo,
  consumerRole: consumer.role,
  consumerSymbolUid: consumer.symbolUid,
  consumerFilePath: consumer.filePath,
  consumerType: consumer.type,
  providerRepo: provider.repo,
  providerRole: provider.role,
  providerSymbolUid: provider.symbolUid,
  providerFilePath: provider.filePath,
  providerSymbolName: provider.symbolName,
  providerType: provider.type,
  matchType: l.matchType,
  confidence: l.confidence,
  contractId: l.contractId,
  serviceName: l.serviceName
} END) AS snapshotLinks
RETURN ${GROUP_META_RETURN},
       snapshotLinks
`.trim();

const NEIGHBOR_UPSTREAM_CYPHER = `
MATCH (consumer:Contract)-[l:ContractLink]->(provider:Contract)
WHERE consumer.groupName = $groupName
  AND provider.groupName = $groupName
  AND provider.repo = $localRepo
  AND provider.symbolUid IN $uids
  AND provider.role = 'provider'
RETURN consumer.repo AS neighborRepo,
       consumer.symbolUid AS neighborUid,
       consumer.filePath AS neighborFilePath,
       l.matchType AS matchType,
       l.confidence AS confidence,
       l.contractId AS contractId,
       consumer.type AS contractType,
       l.serviceName AS serviceName
ORDER BY l.confidence DESC, neighborRepo, neighborUid, contractId
`.trim();

const NEIGHBOR_DOWNSTREAM_CYPHER = `
MATCH (consumer:Contract)-[l:ContractLink]->(provider:Contract)
WHERE consumer.groupName = $groupName
  AND provider.groupName = $groupName
  AND consumer.repo = $localRepo
  AND consumer.symbolUid IN $uids
  AND consumer.role = 'consumer'
RETURN provider.repo AS neighborRepo,
       provider.symbolUid AS neighborUid,
       provider.filePath AS neighborFilePath,
       l.matchType AS matchType,
       l.confidence AS confidence,
       l.contractId AS contractId,
       provider.type AS contractType,
       l.serviceName AS serviceName
ORDER BY l.confidence DESC, neighborRepo, neighborUid, contractId
`.trim();

const CROSSINGS_FROM_CYPHER = `
MATCH (consumer:Contract)-[l:ContractLink]->(provider:Contract)
WHERE consumer.groupName = $groupName
  AND provider.groupName = $groupName
  AND consumer.repo = $fromRepo
  AND consumer.role = 'consumer'
  AND provider.role = 'provider'
RETURN consumer.symbolUid AS consumerUid,
       provider.symbolUid AS providerUid,
       consumer.filePath AS consumerFile,
       provider.filePath AS providerFile,
       provider.repo AS providerRepo,
       provider.symbolName AS providerName,
       l.matchType AS matchType,
       l.confidence AS confidence,
       l.contractId AS contractId,
       consumer.type AS contractType,
       l.serviceName AS serviceName
ORDER BY l.confidence DESC, contractId, consumerUid, providerUid
LIMIT $limit
`.trim();

/** 查询组关联邻居行的过滤条件。 */
export interface AssociationNeighborQuery {
  localRepo: string;
  uids: string[];
  direction: 'upstream' | 'downstream';
}

/** 组关联邻居查询返回行，列形状与本地跨仓桥接查询一致。 */
export interface AssociationNeighborRow {
  neighborRepo: string;
  neighborUid: string;
  neighborFilePath?: string;
  matchType: string;
  confidence: number;
  contractId: string;
  contractType: string;
  serviceName?: string;
}

/** 组关联起点跨仓链接行，列形状与本地跨仓追踪查询一致。 */
export interface AssociationCrossingRow {
  consumerUid: string;
  providerUid: string;
  consumerFile: string;
  providerFile: string;
  providerRepo?: string;
  providerName?: string;
  matchType: string;
  confidence: number;
  contractId: string;
  contractType: string;
  serviceName?: string;
}

const wrapAssociationError = (
  prefix: string,
  groupName: string | null,
  err: unknown,
): Error => {
  const target = groupName === null ? '' : ` for group "${groupName}"`;
  return new Error(
    `${prefix}${target}: ${sanitizeNeo4jErrorMessage(err)}`,
    { cause: sanitizeNeo4jError(err) },
  );
};

const assertGroupName = (groupName: string): void => {
  if (typeof groupName !== 'string' || groupName.trim() === '') {
    throw new Error(GROUP_NAME_REQUIRED_ERROR);
  }
};

function assertNonEmptyString(value: unknown, message: string): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(message);
  }
}

const assertRegistryShape = (registry: ContractRegistry): void => {
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
    throw new Error(REGISTRY_REQUIRED_ERROR);
  }
  if (
    registry.repoSnapshots !== undefined &&
    (registry.repoSnapshots === null ||
      typeof registry.repoSnapshots !== 'object' ||
      Array.isArray(registry.repoSnapshots))
  ) {
    throw new Error('registry.repoSnapshots must be an object.');
  }
  if (registry.services !== undefined && !Array.isArray(registry.services)) {
    throw new Error('registry.services must be an array.');
  }
  if (registry.contracts !== undefined && !Array.isArray(registry.contracts)) {
    throw new Error('registry.contracts must be an array.');
  }
  if (registry.crossLinks !== undefined && !Array.isArray(registry.crossLinks)) {
    throw new Error('registry.crossLinks must be an array.');
  }
};

const asNumber = (value: unknown): number => {
  if (typeof value === 'number') return value;
  if (value && typeof (value as { toNumber?: unknown }).toNumber === 'function') {
    return (value as { toNumber: () => number }).toNumber();
  }
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

const toStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

const optionalString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  return value.length > 0 ? value : undefined;
};

const sortByOrdinal = (rows: Record<string, any>[]): Record<string, any>[] => {
  if (!rows.every((row) => row.ordinal !== undefined && row.ordinal !== null)) {
    return rows;
  }
  return rows
    .map((row, index) => ({ row, index, ordinal: asNumber(row.ordinal) }))
    .sort((a, b) => a.ordinal - b.ordinal || a.index - b.index)
    .map((entry) => entry.row);
};

const parseSymbolRef = (
  jsonOrObject: unknown,
  fallbackFilePath: unknown,
  fallbackName: unknown,
): SymbolRef => {
  let raw: unknown = jsonOrObject;
  if (typeof jsonOrObject === 'string' && jsonOrObject.length > 0) {
    try {
      raw = JSON.parse(jsonOrObject);
    } catch {
      raw = undefined;
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    return {
      filePath:
        typeof record.filePath === 'string'
          ? record.filePath
          : String(fallbackFilePath ?? ''),
      name: typeof record.name === 'string' ? record.name : String(fallbackName ?? ''),
    };
  }
  return {
    filePath: String(fallbackFilePath ?? ''),
    name: String(fallbackName ?? ''),
  };
};

const parseJsonObject = (jsonOrObject: unknown): Record<string, unknown> => {
  let raw: unknown = jsonOrObject;
  if (typeof jsonOrObject === 'string') {
    try {
      raw = JSON.parse(jsonOrObject);
    } catch {
      return {};
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
};

const chunk = <T>(items: T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
};

type ReadQueryRunner = (
  cypher: string,
  params?: Record<string, unknown>,
) => Promise<Array<Record<string, any>>>;

/**
 * 组关联读取快照：打开时用单条 Cypher 一次性读取组元数据与全部跨仓链接，
 * 后续查询在内存投影上执行，不持有会话/事务，也不受打开后提交影响。
 */
export interface GroupAssociationReadSnapshot {
  meta: BridgeMeta;
  queryNeighbors(params: AssociationNeighborQuery): Promise<AssociationNeighborRow[]>;
  queryCrossings(fromRepo: string, limit: number): Promise<AssociationCrossingRow[]>;
  close(): Promise<void>;
}

const runAutoCommitRead: ReadQueryRunner = async (cypher, params = {}) =>
  await executeReadCypher(cypher, params);

const readGroupRowWith = async (
  run: ReadQueryRunner,
  groupName: string,
): Promise<Record<string, any> | null> => {
  const rows = await run(READ_GROUP_CYPHER, { groupName });
  return rows && rows.length > 0 ? rows[0] : null;
};

const asObjectRows = (value: unknown): Array<Record<string, any>> =>
  Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, any> =>
          Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
      )
    : [];

const optionalRecordedArray = (
  row: Record<string, any>,
  flagKey: string,
  arrayKey: string,
): string[] | undefined =>
  row[flagKey] === true ? toStringArray(row[arrayKey]) : undefined;

const buildMetaFromGroupRow = (row: Record<string, any>): BridgeMeta => {
  const unreadableRepos = optionalRecordedArray(
    row,
    'hasUnreadableRepos',
    'unreadableRepos',
  );
  const suppressedMatchStages = optionalRecordedArray(
    row,
    'hasSuppressedMatchStages',
    'suppressedMatchStages',
  );
  return {
    version: BRIDGE_SCHEMA_VERSION,
    generatedAt: typeof row.generatedAt === 'string' ? row.generatedAt : '',
    missingRepos: toStringArray(row.missingRepos),
    pairedWithDatabase: true,
    repoListsUnreadable: false,
    ...(unreadableRepos !== undefined ? { unreadableRepos } : {}),
    ...(suppressedMatchStages !== undefined
      ? { suppressedMatchStages: suppressedMatchStages as MatchType[] }
      : {}),
  };
};

const readEndpoint = (
  row: Record<string, any>,
  side: 'from' | 'to',
  fallbackRepoKey: string,
): CrossLinkEndpoint => {
  const alt = side === 'from' ? 'consumer' : 'provider';
  const repoRaw =
    row[`${side}Repo`] ?? row[`${alt}Repo`] ?? row[fallbackRepoKey];
  const service = optionalString(row[`${side}Service`] ?? row[`${alt}Service`]);
  const symbolUidRaw =
    row[`${side}SymbolUid`] ?? row[`${alt}SymbolUid`] ?? '';
  const symbolRefJson =
    row[`${side}SymbolRefJson`] ??
    row[`${side}SymbolRef`] ??
    row[`${alt}SymbolRefJson`] ??
    row[`${alt}SymbolRef`];
  const fallbackFilePath = row[`${side}FilePath`] ?? row[`${alt}FilePath`];
  const fallbackName =
    row[`${side}SymbolName`] ?? row[`${alt}SymbolName`] ?? row[`${alt}Name`];
  const symbolRef = parseSymbolRef(symbolRefJson, fallbackFilePath, fallbackName);
  return {
    repo: String(repoRaw ?? ''),
    ...(service ? { service } : {}),
    symbolUid: String(symbolUidRaw),
    symbolRef,
  };
};

/** 确保组关联所需的约束和索引存在（幂等）。 */
export const ensureGroupAssociationSchema = async (): Promise<void> => {
  const statements = [...GROUP_ASSOCIATION_CONSTRAINTS, ...GROUP_ASSOCIATION_INDEXES];
  try {
    await withNeo4jSession(async (session) => {
      await session.executeWrite(
        async (tx) => {
          for (const statement of statements) {
            await tx.run(statement);
          }
        },
        { timeout: GROUP_ASSOCIATION_WRITE_TIMEOUT_MS },
      );
    });
  } catch (err) {
    throw wrapAssociationError(SCHEMA_ERROR_PREFIX, null, err);
  }
};

/** 在单个写事务内原子替换某组的全部关联快照，其他组不受影响。 */
export const replaceGroupAssociation = async (
  groupName: string,
  registry: ContractRegistry,
): Promise<void> => {
  assertGroupName(groupName);
  assertRegistryShape(registry);

  const snapshotRows = Object.entries(registry.repoSnapshots ?? {}).map(
    ([repoPath, snapshot], ordinal) => ({
      repoPath,
      indexedAt: String(snapshot?.indexedAt ?? ''),
      lastCommit: String(snapshot?.lastCommit ?? ''),
      ordinal,
    }),
  );

  const serviceRows = (registry.services ?? []).map((service, ordinal) => ({
    id: service.serviceName,
    ordinal,
    serviceName: service.serviceName,
    displayName: service.displayName,
    repo: service.repo,
    ...(typeof service.service === 'string' && service.service.length > 0
      ? { service: service.service }
      : {}),
    ...(typeof service.source === 'string' && service.source.length > 0
      ? { source: service.source }
      : {}),
  }));

  const lookupIndex: ContractLookupIndex = createContractLookupIndex();
  const contractRows: Array<Record<string, unknown>> = [];
  const seenContractIds = new Set<string>();
  for (const contract of registry.contracts ?? []) {
    const filePath = contract.symbolRef?.filePath ?? '';
    const id = contractNodeId(contract.repo, contract.contractId, contract.role, filePath);
    if (seenContractIds.has(id)) continue;
    seenContractIds.add(id);
    contractRows.push({
      id,
      ordinal: contractRows.length,
      contractId: contract.contractId,
      type: contract.type,
      role: contract.role,
      repo: contract.repo,
      ...(typeof contract.service === 'string' && contract.service.length > 0
        ? { service: contract.service }
        : {}),
      symbolUid: contract.symbolUid,
      filePath,
      symbolName: contract.symbolName,
      symbolRefJson: JSON.stringify(contract.symbolRef),
      confidence: contract.confidence,
      metaJson: JSON.stringify(contract.meta ?? {}),
    });
    indexContract(lookupIndex, contract, id);
  }

  const linkRows: Array<Record<string, unknown>> = [];
  for (const link of registry.crossLinks ?? []) {
    const fromId = findContractNode(
      lookupIndex,
      link.from.repo,
      'consumer',
      link.from.symbolUid,
      link.from.symbolRef?.filePath ?? '',
      link.from.symbolRef?.name ?? '',
    );
    const toId = findContractNode(
      lookupIndex,
      link.to.repo,
      'provider',
      link.to.symbolUid,
      link.to.symbolRef?.filePath ?? '',
      link.to.symbolRef?.name ?? '',
    );
    if (!fromId || !toId) continue;
    linkRows.push({
      fromId,
      toId,
      matchType: link.matchType,
      confidence: link.confidence,
      contractId: link.contractId,
      fromRepo: link.from.repo,
      toRepo: link.to.repo,
      serviceName: link.serviceName ?? '',
      type: link.type,
      ordinal: linkRows.length,
      ...(link.degraded === true ? { degraded: true } : {}),
    });
  }

  const groupParams = {
    groupName,
    version: asNumber(registry.version),
    generatedAt: typeof registry.generatedAt === 'string' ? registry.generatedAt : '',
    missingRepos: toStringArray(registry.missingRepos),
    hasUnreadableRepos: registry.unreadableRepos !== undefined,
    unreadableRepos: toStringArray(registry.unreadableRepos),
    hasSuppressedMatchStages: registry.suppressedMatchStages !== undefined,
    suppressedMatchStages: toStringArray(registry.suppressedMatchStages),
  };

  try {
    await withNeo4jSession(async (session) => {
      await session.executeWrite(
        async (tx) => {
          await tx.run(DELETE_GROUP_SCOPED_CYPHER, { groupName });
          await tx.run(CREATE_GROUP_CYPHER, groupParams);
          for (const batch of chunk(snapshotRows, GROUP_ASSOCIATION_WRITE_BATCH_SIZE)) {
            await tx.run(CREATE_REPO_SNAPSHOTS_CYPHER, { groupName, snapshots: batch });
          }
          for (const batch of chunk(serviceRows, GROUP_ASSOCIATION_WRITE_BATCH_SIZE)) {
            await tx.run(CREATE_SERVICES_CYPHER, { groupName, services: batch });
          }
          for (const batch of chunk(contractRows, GROUP_ASSOCIATION_WRITE_BATCH_SIZE)) {
            await tx.run(CREATE_CONTRACTS_CYPHER, { groupName, contracts: batch });
          }
          for (const batch of chunk(linkRows, GROUP_ASSOCIATION_WRITE_BATCH_SIZE)) {
            await tx.run(CREATE_CONTRACT_LINKS_CYPHER, { groupName, links: batch });
          }
        },
        { timeout: GROUP_ASSOCIATION_WRITE_TIMEOUT_MS },
      );
    });
  } catch (err) {
    throw wrapAssociationError(WRITE_ERROR_PREFIX, groupName, err);
  }
};

const buildRegistryFromRows = (
  groupRow: Record<string, any>,
  snapshotRows: Array<Record<string, any>>,
  serviceRows: Array<Record<string, any>>,
  contractRows: Array<Record<string, any>>,
  linkRows: Array<Record<string, any>>,
): ContractRegistry => {
  const repoSnapshots: Record<string, RepoSnapshot> = {};
  for (const row of snapshotRows) {
    const repoPath = String(row.repoPath ?? '');
    if (!repoPath) continue;
    repoSnapshots[repoPath] = {
      indexedAt: String(row.indexedAt ?? ''),
      lastCommit: String(row.lastCommit ?? ''),
    };
  }

  const services: ServiceNode[] = [];
  for (const row of serviceRows) {
    const serviceName = String(row.serviceName ?? '');
    if (!serviceName) continue;
    const displayName =
      typeof row.displayName === 'string' && row.displayName.length > 0
        ? row.displayName
        : serviceName;
    const repo = String(row.repo ?? '');
    const service = optionalString(row.service);
    const source = optionalString(row.source);
    services.push({
      serviceName,
      displayName,
      repo,
      ...(service ? { service } : {}),
      ...(source ? { source: source as ServiceNode['source'] } : {}),
    });
  }

  const contracts: StoredContract[] = [];
  for (const row of contractRows) {
    const symbolName = String(row.symbolName ?? '');
    const symbolRef = parseSymbolRef(
      row.symbolRefJson ?? row.symbolRef,
      row.filePath,
      symbolName,
    );
    const service = optionalString(row.service);
    contracts.push({
      contractId: String(row.contractId ?? ''),
      type: String(row.type ?? 'custom') as ContractType,
      role: String(row.role ?? 'provider') as ContractRole,
      repo: String(row.repo ?? ''),
      ...(service ? { service } : {}),
      symbolUid: String(row.symbolUid ?? ''),
      symbolRef,
      symbolName,
      confidence: asNumber(row.confidence),
      meta: parseJsonObject(row.metaJson ?? row.meta),
    });
  }

  const crossLinks: CrossLink[] = [];
  for (const row of linkRows) {
    const from = readEndpoint(row, 'from', 'linkFromRepo');
    const to = readEndpoint(row, 'to', 'linkToRepo');
    const rawServiceName = row.serviceName ?? row.linkServiceName;
    const serviceName =
      rawServiceName === undefined || rawServiceName === null ? '' : String(rawServiceName);
    const degraded = row.degraded === true;
    crossLinks.push({
      from,
      to,
      type: String(
        row.type ?? row.linkType ?? row.consumerType ?? row.contractType ?? 'custom',
      ) as ContractType,
      contractId: String(row.contractId ?? row.linkContractId ?? ''),
      matchType: String(row.matchType ?? row.linkMatchType ?? 'exact') as MatchType,
      confidence: asNumber(row.confidence ?? row.linkConfidence),
      ...(serviceName ? { serviceName } : {}),
      ...(degraded ? { degraded: true } : {}),
    });
  }

  const unreadableRepos = optionalRecordedArray(
    groupRow,
    'hasUnreadableRepos',
    'unreadableRepos',
  );
  const suppressedMatchStages = optionalRecordedArray(
    groupRow,
    'hasSuppressedMatchStages',
    'suppressedMatchStages',
  );

  return {
    version: asNumber(groupRow.version),
    generatedAt: typeof groupRow.generatedAt === 'string' ? groupRow.generatedAt : '',
    repoSnapshots,
    missingRepos: toStringArray(groupRow.missingRepos),
    ...(unreadableRepos !== undefined ? { unreadableRepos } : {}),
    ...(suppressedMatchStages !== undefined
      ? { suppressedMatchStages: suppressedMatchStages as MatchType[] }
      : {}),
    ...(services.length > 0 ? { services } : {}),
    contracts,
    crossLinks,
  };
};

const readRegistryFromSingleQuery = async (
  groupName: string,
): Promise<ContractRegistry | null> => {
  const rows = await runAutoCommitRead(READ_GROUP_ASSOCIATION_CYPHER, { groupName });
  if (!rows || rows.length === 0) return null;
  const groupRow = rows[0];
  return buildRegistryFromRows(
    groupRow,
    sortByOrdinal(asObjectRows(groupRow.snapshotRows)),
    sortByOrdinal(asObjectRows(groupRow.serviceRows)),
    sortByOrdinal(asObjectRows(groupRow.contractRows)),
    sortByOrdinal(asObjectRows(groupRow.linkRows)),
  );
};

interface GroupSnapshotLink {
  consumerRepo: string;
  consumerRole: string;
  consumerSymbolUid: string;
  consumerFilePath: string;
  consumerType: string;
  providerRepo: string;
  providerRole: string;
  providerSymbolUid: string;
  providerFilePath: string;
  providerSymbolName: string;
  providerType: string;
  matchType: string;
  confidence: number;
  contractId: string;
  serviceName?: string;
}

const toSnapshotLinks = (value: unknown): GroupSnapshotLink[] =>
  asObjectRows(value).map((row) => ({
    consumerRepo: String(row.consumerRepo ?? ''),
    consumerRole: String(row.consumerRole ?? ''),
    consumerSymbolUid: String(row.consumerSymbolUid ?? ''),
    consumerFilePath: String(row.consumerFilePath ?? ''),
    consumerType: String(row.consumerType ?? 'custom'),
    providerRepo: String(row.providerRepo ?? ''),
    providerRole: String(row.providerRole ?? ''),
    providerSymbolUid: String(row.providerSymbolUid ?? ''),
    providerFilePath: String(row.providerFilePath ?? ''),
    providerSymbolName: String(row.providerSymbolName ?? ''),
    providerType: String(row.providerType ?? 'custom'),
    matchType: String(row.matchType ?? 'exact'),
    confidence: asNumber(row.confidence),
    contractId: String(row.contractId ?? ''),
    serviceName: typeof row.serviceName === 'string' ? row.serviceName : undefined,
  }));

const queryNeighborsFromLinks = (
  links: GroupSnapshotLink[],
  params: AssociationNeighborQuery,
): AssociationNeighborRow[] => {
  if (params.uids.length === 0) return [];
  const uidSet = new Set(params.uids);
  const rows: AssociationNeighborRow[] = [];
  for (const link of links) {
    if (params.direction === 'upstream') {
      if (link.providerRole !== 'provider') continue;
      if (link.providerRepo !== params.localRepo) continue;
      if (!uidSet.has(link.providerSymbolUid)) continue;
      rows.push({
        neighborRepo: link.consumerRepo,
        neighborUid: link.consumerSymbolUid,
        neighborFilePath: link.consumerFilePath,
        matchType: link.matchType,
        confidence: link.confidence,
        contractId: link.contractId,
        contractType: link.consumerType,
        ...(link.serviceName !== undefined ? { serviceName: link.serviceName } : {}),
      });
    } else {
      if (link.consumerRole !== 'consumer') continue;
      if (link.consumerRepo !== params.localRepo) continue;
      if (!uidSet.has(link.consumerSymbolUid)) continue;
      rows.push({
        neighborRepo: link.providerRepo,
        neighborUid: link.providerSymbolUid,
        neighborFilePath: link.providerFilePath,
        matchType: link.matchType,
        confidence: link.confidence,
        contractId: link.contractId,
        contractType: link.providerType,
        ...(link.serviceName !== undefined ? { serviceName: link.serviceName } : {}),
      });
    }
  }
  return rows.sort(
    (a, b) =>
      b.confidence - a.confidence ||
      compareCodeUnits(a.neighborRepo, b.neighborRepo) ||
      compareCodeUnits(a.neighborUid, b.neighborUid) ||
      compareCodeUnits(a.contractId, b.contractId),
  );
};

const queryCrossingsFromLinks = (
  links: GroupSnapshotLink[],
  fromRepo: string,
  limit: number,
): AssociationCrossingRow[] => {
  const rows: AssociationCrossingRow[] = [];
  for (const link of links) {
    if (link.consumerRole !== 'consumer' || link.providerRole !== 'provider') continue;
    if (link.consumerRepo !== fromRepo) continue;
    rows.push({
      consumerUid: link.consumerSymbolUid,
      providerUid: link.providerSymbolUid,
      consumerFile: link.consumerFilePath,
      providerFile: link.providerFilePath,
      providerRepo: link.providerRepo,
      providerName: link.providerSymbolName,
      matchType: link.matchType,
      confidence: link.confidence,
      contractId: link.contractId,
      contractType: link.consumerType,
      ...(link.serviceName !== undefined ? { serviceName: link.serviceName } : {}),
    });
  }
  rows.sort(
    (a, b) =>
      b.confidence - a.confidence ||
      compareCodeUnits(a.contractId, b.contractId) ||
      compareCodeUnits(a.consumerUid, b.consumerUid) ||
      compareCodeUnits(a.providerUid, b.providerUid),
  );
  return rows.slice(0, limit);
};

const assertNeighborQueryParams = (params: AssociationNeighborQuery): void => {
  if (!params || typeof params !== 'object') {
    throw new Error('params must be an object.');
  }
  assertNonEmptyString(params.localRepo, LOCAL_REPO_REQUIRED_ERROR);
  if (
    !Array.isArray(params.uids) ||
    params.uids.some((uid) => typeof uid !== 'string' || uid.trim() === '')
  ) {
    throw new Error(UIDS_REQUIRED_ERROR);
  }
  if (params.direction !== 'upstream' && params.direction !== 'downstream') {
    throw new Error(DIRECTION_ERROR);
  }
};

const queryNeighborRowsWithRunner = async (
  run: ReadQueryRunner,
  groupName: string,
  params: AssociationNeighborQuery,
): Promise<AssociationNeighborRow[]> => {
  if (params.uids.length === 0) return [];
  const cypher =
    params.direction === 'upstream' ? NEIGHBOR_UPSTREAM_CYPHER : NEIGHBOR_DOWNSTREAM_CYPHER;
  try {
    const rows = await run(cypher, {
      groupName,
      localRepo: params.localRepo,
      uids: params.uids,
    });
    return rows as unknown as AssociationNeighborRow[];
  } catch (err) {
    throw wrapAssociationError(QUERY_ERROR_PREFIX, groupName, err);
  }
};

const assertCrossingsParams = (fromRepo: string, limit: number): void => {
  assertNonEmptyString(fromRepo, FROM_REPO_REQUIRED_ERROR);
  if (
    typeof limit !== 'number' ||
    !Number.isFinite(limit) ||
    !Number.isInteger(limit) ||
    limit < 1
  ) {
    throw new Error(LIMIT_REQUIRED_ERROR);
  }
};

const queryCrossingsWithRunner = async (
  run: ReadQueryRunner,
  groupName: string,
  fromRepo: string,
  limit: number,
): Promise<AssociationCrossingRow[]> => {
  try {
    const rows = await run(CROSSINGS_FROM_CYPHER, {
      groupName,
      fromRepo,
      limit: neo4j.int(limit),
    });
    return rows as unknown as AssociationCrossingRow[];
  } catch (err) {
    throw wrapAssociationError(QUERY_ERROR_PREFIX, groupName, err);
  }
};

/** 读取某组完整关联快照；组未同步时返回 null。 */
export const readGroupAssociation = async (
  groupName: string,
): Promise<ContractRegistry | null> => {
  assertGroupName(groupName);
  try {
    // 单条 Cypher 在 READ COMMITTED 下提供语句级一致视图，避免元数据与明细混读。
    return await readRegistryFromSingleQuery(groupName);
  } catch (err) {
    throw wrapAssociationError(READ_ERROR_PREFIX, groupName, err);
  }
};

/**
 * 打开组关联读取快照：单条 Cypher 一次性读取组元数据与全部跨仓链接，
 * 后续查询在内存投影上执行；不持有会话/事务，close 为幂等空操作。
 */
export const openGroupAssociationSnapshot = async (
  groupName: string,
): Promise<GroupAssociationReadSnapshot | null> => {
  assertGroupName(groupName);
  try {
    const rows = await runAutoCommitRead(READ_GROUP_SNAPSHOT_CYPHER, { groupName });
    if (!rows || rows.length === 0) return null;
    const groupRow = rows[0];
    const links = toSnapshotLinks(groupRow.snapshotLinks);
    return {
      meta: buildMetaFromGroupRow(groupRow),
      queryNeighbors: async (params) => {
        assertNeighborQueryParams(params);
        return queryNeighborsFromLinks(links, params);
      },
      queryCrossings: async (fromRepo, limit) => {
        assertCrossingsParams(fromRepo, limit);
        return queryCrossingsFromLinks(links, fromRepo, limit);
      },
      close: async (): Promise<void> => undefined,
    };
  } catch (err) {
    throw wrapAssociationError(READ_ERROR_PREFIX, groupName, err);
  }
};

/** 读取某组关联完整性元数据；组未同步时返回 null。 */
export const groupAssociationMeta = async (
  groupName: string,
): Promise<BridgeMeta | null> => {
  assertGroupName(groupName);
  try {
    const groupRow = await readGroupRowWith(runAutoCommitRead, groupName);
    if (!groupRow) return null;
    return buildMetaFromGroupRow(groupRow);
  } catch (err) {
    throw wrapAssociationError(READ_ERROR_PREFIX, groupName, err);
  }
};

/** 按组、方向与符号 UID 查询跨仓邻居行。 */
export const queryAssociationNeighborRows = async (
  groupName: string,
  params: AssociationNeighborQuery,
): Promise<AssociationNeighborRow[]> => {
  assertGroupName(groupName);
  assertNeighborQueryParams(params);
  return await queryNeighborRowsWithRunner(runAutoCommitRead, groupName, params);
};

/** 按组与来源仓库查询起点跨仓链接行，按置信度/契约 ID/UID 排序并受 limit 限制。 */
export const queryAssociationCrossingsFrom = async (
  groupName: string,
  fromRepo: string,
  limit: number,
): Promise<AssociationCrossingRow[]> => {
  assertGroupName(groupName);
  assertCrossingsParams(fromRepo, limit);
  return await queryCrossingsWithRunner(runAutoCommitRead, groupName, fromRepo, limit);
};
