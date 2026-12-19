import fs from 'node:fs';
import path from 'node:path';
import type { GroupConfig } from './types.js';
import { GroupNotFoundError, loadGroupConfig } from './config-parser.js';
import { AUTO_GROUP_MATCHING_DEFAULTS } from './matching.js';
import { getGroupDir } from './storage.js';
import { readRegistryStrict } from '../../storage/repo-manager.js';

/** 自动全局组的保留组名；仅在无显式 group.yaml 时自动生成。 */
export const AUTO_GLOBAL_GROUP_NAME = 'global';

// 显式配置文件存在时优先使用，且不再标记为自动组。
function hasExplicitGroupConfig(groupDir: string): boolean {
  return fs.existsSync(path.join(groupDir, 'group.yaml'));
}

/** 判断指定组名是否由全局注册表自动生成。 */
export function isAutoGlobalGroup(name: string, gitnexusDir: string): boolean {
  if (name !== AUTO_GLOBAL_GROUP_NAME) return false;
  return !hasExplicitGroupConfig(getGroupDir(gitnexusDir, name));
}

/**
 * 统一组配置解析入口：显式 group.yaml 始终优先；仅保留组名 global 在缺省时
 * 从全局仓库注册表生成配置。只读，不创建目录或写盘。
 */
export async function resolveGroupConfig(name: string, gitnexusDir: string): Promise<GroupConfig> {
  const groupDir = getGroupDir(gitnexusDir, name);
  try {
    return await loadGroupConfig(groupDir);
  } catch (err) {
    if (!(err instanceof GroupNotFoundError) || name !== AUTO_GLOBAL_GROUP_NAME) throw err;
  }

  const entries = await readRegistryStrict();
  const repos: Record<string, string> = {};
  for (const entry of entries) {
    repos[entry.name] = entry.name;
  }

  return {
    version: 1,
    name: AUTO_GLOBAL_GROUP_NAME,
    description: 'Automatically generated from all registered repositories',
    repos,
    links: [],
    packages: {},
    detect: {
      http: true,
      graphql: false,
      grpc: true,
      thrift: true,
      topics: true,
      includes: false,
      workspace_deps: false,
    },
    matching: {
      exclude_links_paths: [...(AUTO_GROUP_MATCHING_DEFAULTS.exclude_links_paths ?? [])],
      exclude_links_param_only_paths:
        AUTO_GROUP_MATCHING_DEFAULTS.exclude_links_param_only_paths === true,
      min_confidence: 0,
      exclude_services: [],
      exclude_repos: [],
    },
  };
}
