/**
 * 索引描述符与 staleness 分类的纯计算。
 *
 * 同一仓库存在两套元数据：全局 registry 记录一份 `branch/lastCommit/indexedAt`，
 * 实际加载索引目录的 meta 记录另一份。这里统一选择“实际被加载索引”的描述符，
 * 并在双方可比较字段不同时给出 registry 侧对照，避免不同入口报出两个答案。
 */

import type { IndexedRef, StalenessInfo, StalenessStatus } from './staleness-status.js';

/** 索引描述符：staleness 一律描述这份实际被加载的索引。 */
export type IndexDescriptor = IndexedRef;

/** registry 与索引 meta 不一致时输出的对照值（至少包含 registry 侧三元组）。 */
export interface MetadataConflict {
  registryLastCommit: string;
  registryBranch?: string;
  registryIndexedAt: string;
}

export interface IndexDescriptorResolution {
  descriptor: IndexDescriptor;
  metadataConflict?: MetadataConflict;
}

// 分支只有双方都记录时才可比较；缺失分支视为“未记录”，不算冲突。
const sameDescriptor = (left: IndexedRef, right: IndexedRef): boolean =>
  left.lastCommit === right.lastCommit &&
  left.indexedAt === right.indexedAt &&
  (left.branch === undefined ||
    right.branch === undefined ||
    left.branch === right.branch);

/**
 * meta 存在时逐字段以 meta 为准，缺失字段回退 registry；字段不同则返回冲突对照。
 * 旧格式 meta 可能只记录部分字段（甚至只有 stats），整对象替换会把 registry
 * 已知的 lastCommit/indexedAt 覆盖成 undefined。
 */
export const resolveIndexDescriptor = (
  registryRef: IndexedRef,
  metaRef: Partial<IndexedRef> | null | undefined,
): IndexDescriptorResolution => {
  if (!metaRef) return { descriptor: registryRef };
  const descriptor: IndexDescriptor = {
    branch: metaRef.branch ?? registryRef.branch,
    lastCommit: metaRef.lastCommit ?? registryRef.lastCommit,
    indexedAt: metaRef.indexedAt ?? registryRef.indexedAt,
  };
  if (sameDescriptor(registryRef, descriptor)) return { descriptor };
  return {
    descriptor,
    metadataConflict: {
      registryLastCommit: registryRef.lastCommit,
      ...(registryRef.branch ? { registryBranch: registryRef.branch } : {}),
      registryIndexedAt: registryRef.indexedAt,
    },
  };
};

export interface StalenessClassification {
  status: StalenessStatus;
  isStale: boolean;
  commitsBehind: number;
  commitsIndexedOnly?: number;
  branchMismatch?: true;
}

export interface StalenessCounts {
  indexedOnly: number;
  headOnly: number;
  indexBranch?: string;
  headBranch?: string;
}

/**
 * 状态判定顺序：分支不一致 → 双侧计数 → 普通落后 → 仅索引侧领先（回滚）→ 当前。
 * 分支名双方已知且不同才算不一致，读不到 HEAD 分支时保持既有计数语义。
 */
export const classifyStaleness = ({
  indexedOnly,
  headOnly,
  indexBranch,
  headBranch,
}: StalenessCounts): StalenessClassification => {
  const branchMismatch = Boolean(indexBranch && headBranch && indexBranch !== headBranch);
  const commitsIndexedOnly = indexedOnly > 0 ? indexedOnly : undefined;
  if (branchMismatch) {
    return {
      status: 'diverged',
      isStale: true,
      commitsBehind: headOnly,
      ...(commitsIndexedOnly !== undefined ? { commitsIndexedOnly } : {}),
      branchMismatch: true,
    };
  }
  if (indexedOnly > 0 && headOnly > 0) {
    return {
      status: 'diverged',
      isStale: true,
      commitsBehind: headOnly,
      commitsIndexedOnly: indexedOnly,
    };
  }
  if (headOnly > 0) return { status: 'behind', isStale: true, commitsBehind: headOnly };
  if (indexedOnly > 0) {
    return {
      status: 'diverged',
      isStale: true,
      commitsBehind: 0,
      commitsIndexedOnly: indexedOnly,
    };
  }
  return { status: 'current', isStale: false, commitsBehind: 0 };
};

/** 把分类结果并入既有 StalenessInfo，保留调用方已设置的提示与分支字段。 */
export const toStalenessInfo = (
  classification: StalenessClassification,
  extra: Pick<StalenessInfo, 'hint' | 'indexBranch' | 'headBranch'> = {},
): StalenessInfo => ({
  isStale: classification.isStale,
  commitsBehind: classification.commitsBehind,
  status: classification.status,
  ...(classification.commitsIndexedOnly !== undefined
    ? { commitsIndexedOnly: classification.commitsIndexedOnly }
    : {}),
  ...(classification.branchMismatch ? { branchMismatch: true as const } : {}),
  ...(extra.hint ? { hint: extra.hint } : {}),
  ...(extra.indexBranch ? { indexBranch: extra.indexBranch } : {}),
  ...(extra.headBranch ? { headBranch: extra.headBranch } : {}),
});
