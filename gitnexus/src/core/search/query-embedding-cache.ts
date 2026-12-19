import { resolveEmbeddingIdentity } from '../embeddings/embedding-identity.js';

/** 查询向量缓存默认容量（按 LRU 淘汰）。 */
export const QUERY_EMBEDDING_CACHE_MAX_ENTRIES = 256;
/** 查询向量缓存默认有效期（5 分钟）。 */
export const QUERY_EMBEDDING_CACHE_TTL_MS = 5 * 60 * 1000;

/** 嵌入配置身份：任一维度变化都应隔离缓存。 */
export interface QueryEmbeddingConfigKey {
  provider: string;
  model: string;
  dimensions: number;
}

export interface QueryEmbeddingCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

interface QueryEmbeddingCacheEntry {
  vector: number[];
  expiresAt: number;
}

/** 带 TTL 与 LRU 上限的查询向量内存缓存；对外返回副本防止调用方篡改。 */
export class QueryEmbeddingCache {
  private readonly entries = new Map<string, QueryEmbeddingCacheEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: QueryEmbeddingCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? QUERY_EMBEDDING_CACHE_MAX_ENTRIES;
    this.ttlMs = options.ttlMs ?? QUERY_EMBEDDING_CACHE_TTL_MS;
    // 每次调用读取当前 Date.now，兼容假定时器。
    this.now = options.now ?? (() => Date.now());
  }

  /** 命中时刷新 LRU 顺序并返回向量副本；过期条目惰性删除。 */
  get(key: string): number[] | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    // Map 保持插入顺序：命中后移到末尾即最近使用。
    this.entries.delete(key);
    this.entries.set(key, entry);
    return [...entry.vector];
  }

  /** 写入或覆盖条目，超出 maxEntries 时淘汰最久未使用的键。 */
  set(key: string, vector: number[]): void {
    this.entries.delete(key);
    this.entries.set(key, {
      vector: [...vector],
      expiresAt: this.now() + this.ttlMs,
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  /** 读取缓存；未命中时执行加载并写回，load 失败向上传播且不缓存。 */
  async getOrLoad(key: string, load: () => Promise<number[]>): Promise<number[]> {
    const cached = this.get(key);
    if (cached) return cached;
    // load 抛错时直接向上传播，不写入缓存。
    const vector = await load();
    this.set(key, vector);
    return [...vector];
  }
}

/** 构造缓存键：原始查询文本与嵌入提供方/模型/维度共同决定身份。 */
export const buildQueryEmbeddingCacheKey = (
  query: string,
  config: QueryEmbeddingConfigKey,
): string => JSON.stringify([query, config.provider, config.model, config.dimensions]);

/** 复用现有嵌入配置解析，确保缓存键与向量维度一致。 */
export const resolveQueryEmbeddingConfigKey = (): QueryEmbeddingConfigKey => {
  const identity = resolveEmbeddingIdentity();
  return {
    provider: identity.provider,
    model: identity.model,
    dimensions: identity.dimensions,
  };
};

/** 进程级查询向量缓存单例。 */
export const queryEmbeddingCache = new QueryEmbeddingCache();

/** 按当前嵌入配置缓存查询向量；相同查询与配置命中时不再调用嵌入端点。 */
export const cachedEmbedQuery = async (
  query: string,
  embed: (query: string) => Promise<number[]>,
  resolveConfig: () => QueryEmbeddingConfigKey = resolveQueryEmbeddingConfigKey,
): Promise<number[]> => {
  const key = buildQueryEmbeddingCacheKey(query, resolveConfig());
  return queryEmbeddingCache.getOrLoad(key, () => embed(query));
};
