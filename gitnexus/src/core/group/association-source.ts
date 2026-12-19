/**
 * 组关联查询来源适配：按后端选择本地组产物或 Neo4j 组关联读取。
 * 与 cross-impact/cross-trace 通过延迟动态 import 解耦，避免静态循环依赖。
 */
import { isNeo4jBackendEnabled } from '../neo4j/config.js';
import { NO_GROUP_ASSOCIATION_ERROR } from '../neo4j/group-association-schema.js';
import { sanitizeNeo4jError, sanitizeNeo4jErrorMessage } from '../neo4j/error-sanitizer.js';
import type { GroupAssociationReadSnapshot } from '../neo4j/group-association-store.js';
import type { BridgeHandle, BridgeMeta, ContractRegistry } from './types.js';

/** 组关联查询来源：本地桥接图或打开时预加载到内存的 Neo4j 组关联快照。 */
export type GroupAssociationSource =
  | { kind: 'local'; handle: BridgeHandle; meta: BridgeMeta }
  | {
      kind: 'neo4j';
      groupName: string;
      meta: BridgeMeta;
      snapshot: GroupAssociationReadSnapshot;
    };

/** 打开组关联来源的结果；失败时返回错误文案。 */
export type OpenGroupAssociationResult = GroupAssociationSource | { error: string };

/** 与本地 CY_NEIGHBORS_* 同列形状的邻居行。 */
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

/** 与本地 CY_CROSSINGS_FROM 同列形状的起点跨仓链接行。 */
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

/** 组契约登记读取结果；Neo4j 模式与本地 loadContractRegistryResilient 结构兼容。 */
export type GroupRegistryReadResult =
  | { ok: true; registry: ContractRegistry; skippedCorrupt: number; suppressionUnreadable: boolean }
  | { ok: false; error: string };

/** 未同步错误与 group-association-store 保持同一文案。 */
export const noGroupAssociationError = NO_GROUP_ASSOCIATION_ERROR;

const associationError = (prefix: string, groupName: string, err: unknown): string => {
  const message = sanitizeNeo4jErrorMessage(err);
  if (message.includes(`"${groupName}"`)) return message;
  return `${prefix} for group "${groupName}": ${message}`;
};

const associationReadError = (groupName: string, err: unknown): string =>
  associationError('Failed to read Neo4j group association', groupName, err);

const associationQueryError = (groupName: string, err: unknown): string =>
  associationError('Failed to query Neo4j group association', groupName, err);

type AssociationStoreModule = typeof import('../neo4j/group-association-store.js');

const unsyncedError = (groupName: string): string =>
  NO_GROUP_ASSOCIATION_ERROR(groupName);

/**
 * 打开组关联来源：本地模式沿用 ensureBridgeReady；Neo4j 模式以单条 Cypher
 * 预加载内存快照，不触碰本地 bridge.lbug/meta.json。
 */
export async function openGroupAssociation(
  groupName: string,
  groupDir: string,
): Promise<OpenGroupAssociationResult> {
  if (!isNeo4jBackendEnabled()) {
    const { ensureBridgeReady } = await import('./cross-impact.js');
    const local = await ensureBridgeReady(groupDir);
    if ('error' in local) return { error: local.error };
    return { kind: 'local', handle: local.handle, meta: local.meta };
  }

  let store: AssociationStoreModule;
  try {
    store = await import('../neo4j/group-association-store.js');
  } catch (err) {
    return { error: associationReadError(groupName, err) };
  }

  let snapshot: GroupAssociationReadSnapshot | null;
  try {
    snapshot = await store.openGroupAssociationSnapshot(groupName);
  } catch (err) {
    return { error: associationReadError(groupName, err) };
  }
  if (snapshot === null) {
    return { error: unsyncedError(groupName) };
  }
  return { kind: 'neo4j', groupName, meta: snapshot.meta, snapshot };
}

/**
 * 读取组契约登记：Neo4j 模式返回与 loadContractRegistryResilient 兼容的结构；
 * 本地模式返回 null，由调用方沿用本地读取。
 */
export async function loadGroupRegistryForRead(
  groupName: string,
): Promise<GroupRegistryReadResult | null> {
  if (!isNeo4jBackendEnabled()) return null;

  let store: AssociationStoreModule;
  try {
    store = await import('../neo4j/group-association-store.js');
  } catch (err) {
    return { ok: false, error: associationReadError(groupName, err) };
  }

  try {
    const registry = await store.readGroupAssociation(groupName);
    if (registry === null) {
      return { ok: false, error: unsyncedError(groupName) };
    }
    return { ok: true, registry, skippedCorrupt: 0, suppressionUnreadable: false };
  } catch (err) {
    return { ok: false, error: associationReadError(groupName, err) };
  }
}

const queryNeo4jAssociation = async <T>(
  groupName: string,
  run: () => Promise<T>,
): Promise<T> => {
  try {
    return await run();
  } catch (err) {
    throw new Error(associationQueryError(groupName, err), { cause: sanitizeNeo4jError(err) });
  }
};

/** 按来源查询邻居行：本地沿用现有 bridge Cypher，Neo4j 模式读组关联。 */
export async function queryAssociationNeighbors(
  source: GroupAssociationSource,
  params: { localRepo: string; uids: string[]; direction: 'upstream' | 'downstream' },
): Promise<AssociationNeighborRow[]> {
  if (params.uids.length === 0) return [];
  if (source.kind === 'local') {
    const { CY_NEIGHBORS_UPSTREAM, CY_NEIGHBORS_DOWNSTREAM } = await import('./cross-impact.js');
    const { queryBridge } = await import('./bridge-db.js');
    const cypher =
      params.direction === 'upstream' ? CY_NEIGHBORS_UPSTREAM : CY_NEIGHBORS_DOWNSTREAM;
    const rows = await queryBridge<Record<string, unknown>>(source.handle, cypher, {
      localRepo: params.localRepo,
      uids: params.uids,
    });
    return rows as unknown as AssociationNeighborRow[];
  }
  return await queryNeo4jAssociation(source.groupName, () =>
    source.snapshot.queryNeighbors(params),
  ) as AssociationNeighborRow[];
}

/** 按来源查询起点跨仓链接行；本地 CY_CROSSINGS_FROM 已内含 LIMIT 51。 */
export async function queryAssociationCrossingsFrom(
  source: GroupAssociationSource,
  fromRepo: string,
  limit: number,
): Promise<AssociationCrossingRow[]> {
  if (source.kind === 'local') {
    const { CY_CROSSINGS_FROM } = await import('./cross-trace.js');
    const { queryBridge } = await import('./bridge-db.js');
    const rows = await queryBridge<Record<string, unknown>>(source.handle, CY_CROSSINGS_FROM, {
      fromRepo,
    });
    return rows as unknown as AssociationCrossingRow[];
  }
  return await queryNeo4jAssociation(source.groupName, () =>
    source.snapshot.queryCrossings(fromRepo, limit),
  ) as AssociationCrossingRow[];
}

/** 关闭组关联来源：本地释放 bridge 句柄；Neo4j 内存快照无持有资源，close 为空操作。 */
export async function closeGroupAssociation(source: GroupAssociationSource): Promise<void> {
  if (source.kind === 'local') {
    const { closeBridgeDb } = await import('./bridge-db.js');
    await closeBridgeDb(source.handle);
    return;
  }
  await source.snapshot.close();
}
