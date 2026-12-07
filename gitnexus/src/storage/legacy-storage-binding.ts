/**
 * 旧格式索引（meta 缺 storagePath）在外部存储下被判 unowned。
 * 只有证据充分时才把 storagePath 回填进 meta；任何一条不满足都不写文件。
 */

import type { RepoMeta } from './repo-meta.js';
import {
  EXTERNAL_STORAGE_UNBOUND_REASON,
  sameStoragePath,
  type StorageInspection,
} from './storage-resolver.js';

export interface LegacyStorageBindingDeps {
  /** registry 中显式记录的 storagePath；缺字段的旧行返回 undefined。 */
  explicitRegisteredStoragePath: (repoPath: string) => string | undefined;
  loadMeta: (dir: string) => Promise<RepoMeta | null>;
  saveMeta: (dir: string, meta: RepoMeta) => Promise<void>;
}

/**
 * 绑定条件（必须同时满足）：
 * 1. inspection 为 unowned 且原因是“外部存储元数据未绑定”；
 * 2. registry 显式落点规范化后等于 meta 所在目录；
 * 3. 该目录存在可用代码索引；
 * 4. meta 可读且尚无 storagePath。
 *
 * 写入成功返回 true；任一条不满足返回 false 且不触碰任何文件；
 * `saveMeta` 失败向上抛，由调用方按 analyze 启动失败处理。
 */
export const bindLegacyExternalStorage = async (
  inspection: StorageInspection,
  deps: LegacyStorageBindingDeps,
): Promise<boolean> => {
  if (inspection.state !== 'unowned') return false;
  if (inspection.reason !== EXTERNAL_STORAGE_UNBOUND_REASON) return false;
  if (!inspection.hasCodeIndexDB) return false;
  const explicit = deps.explicitRegisteredStoragePath(inspection.repoPath);
  if (!explicit || !sameStoragePath(explicit, inspection.storagePath)) return false;
  const meta = await deps.loadMeta(inspection.storagePath);
  if (!meta || meta.storagePath !== undefined) return false;
  await deps.saveMeta(inspection.storagePath, {
    ...meta,
    storagePath: inspection.storagePath,
  });
  return true;
};
