/**
 * 组关联查询来源适配：按后端选择本地组产物或 Neo4j 组关联读取。
 * 与 cross-impact/cross-trace 通过延迟动态 import 解耦，避免静态循环依赖。
 */
import { isNeo4jBackendEnabled } from '../neo4j/config.js';
import type { BridgeHandle, BridgeMeta, ContractRegistry } from './types.js';

export type GroupAssociationSource =
  | { kind: 'local'; handle: BridgeHandle; meta: BridgeMeta }
  | { kind: 'neo4j'; groupName: string; meta: BridgeMeta };

export type OpenGroupAssociationResult = GroupAssociationSource | { error: string };

export type GroupRegistryReadResult =
  | { ok: true; registry: ContractRegistry; skippedCorrupt: number; suppressionUnreadable: boolean }
  | { ok: false; error: string };

/** 未同步错误与 group-association-store 保持同一文案，供无该导出的测试替身兜底。 */
export const noGroupAssociationError = (groupName: string): string =>
  `No Neo4j group association for group "${groupName}". Run group_sync first.`;

const sanitizeNeo4jErrorMessage = (err: unknown): string => {
  let message = err instanceof Error ? err.message : String(err);
  const configuredPassword = process.env.GITNEXUS_NEO4J_PASSWORD;
  if (configuredPassword) {
    message = message.split(configuredPassword).join('[redacted]');
  }
  message = message.replace(/((?:bolt|neo4j)(?:\+s)?:\/\/)[^/\s@]+@/gi, '$1[redacted]@');
  message = message.replace(/\bAuthorization\s*[:=]\s*[^\r\n,;]+/gi, 'Authorization: [redacted]');
  message = message.replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [redacted]');
  message = message.replace(
    /\b(password|passwd|pwd|token|secret|api[_-]?key|access[_-]?token)\b\s*[:=]\s*["']?[^"'\s,;]+/gi,
    '$1=[redacted]',
  );
  const sanitized = message.trim();
  return sanitized || 'unknown Neo4j error';
};

const associationReadError = (groupName: string, err: unknown): string => {
  const message = sanitizeNeo4jErrorMessage(err);
  if (message.includes(`"${groupName}"`)) return message;
  return `Failed to read Neo4j group association for group "${groupName}": ${message}`;
};

type AssociationStoreModule = typeof import('../neo4j/group-association-store.js');

const unsyncedError = (store: AssociationStoreModule, groupName: string): string => {
  const factory = store.NO_GROUP_ASSOCIATION_ERROR;
  return typeof factory === 'function' ? factory(groupName) : noGroupAssociationError(groupName);
};

/**
 * 打开组关联来源：本地模式沿用 ensureBridgeReady；Neo4j 模式只读组关联元数据，
 * 不触碰本地 bridge.lbug/meta.json。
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

  let meta: BridgeMeta | null;
  try {
    meta = await store.groupAssociationMeta(groupName);
  } catch (err) {
    return { error: associationReadError(groupName, err) };
  }
  if (meta === null) {
    return { error: unsyncedError(store, groupName) };
  }
  return { kind: 'neo4j', groupName, meta };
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
      return { ok: false, error: unsyncedError(store, groupName) };
    }
    return { ok: true, registry, skippedCorrupt: 0, suppressionUnreadable: false };
  } catch (err) {
    return { ok: false, error: associationReadError(groupName, err) };
  }
}
