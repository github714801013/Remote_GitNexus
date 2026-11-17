/**
 * registry 读取边界仍为旧行回填仓库本地默认路径，但默认路径可能与真实索引落点不一致。
 * 这里只做只读对账并返回结构化告警，不持久化改写 registry。
 */

import type { RepoMeta } from './repo-meta.js';
import { defaultStoragePath, sameStoragePath } from './storage-resolver.js';

export interface RegistryStorageConflict {
  repo: string;
  defaultStoragePath: string;
  actualStoragePath: string;
  source: 'meta';
}

interface RegistryStorageRow {
  name: string;
  path: string;
  storagePath: string;
}

/**
 * 逐条读取默认路径下的 meta：meta 记录的 storagePath 与默认路径不同即视为冲突。
 * meta 不可读或未记录 storagePath 时无法证明冲突，保持静默。
 */
export const findRegistryStorageConflicts = async (
  entries: readonly RegistryStorageRow[],
  loadMeta: (dir: string) => Promise<RepoMeta | null>,
): Promise<RegistryStorageConflict[]> => {
  const conflicts: RegistryStorageConflict[] = [];
  for (const entry of entries) {
    const meta = await loadMeta(entry.storagePath).catch(() => null);
    const actual = meta?.storagePath;
    if (!actual || sameStoragePath(actual, entry.storagePath)) continue;
    conflicts.push({
      repo: entry.name,
      defaultStoragePath: defaultStoragePath(entry.path),
      actualStoragePath: actual,
      source: 'meta',
    });
  }
  return conflicts;
};
