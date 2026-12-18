import { resolveEmbeddingIdentity } from '../embeddings/embedding-identity.js';

export const QUERY_EMBEDDING_CACHE_MAX_ENTRIES = 256;
export const QUERY_EMBEDDING_CACHE_TTL_MS = 5 * 60 * 1000;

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

  async getOrLoad(key: string, load: () => Promise<number[]>): Promise<number[]> {
    const cached = this.get(key);
    if (cached) return cached;
    // load 抛错时直接向上传播，不写入缓存。
    const vector = await load();
    this.set(key, vector);
    return [...vector];
  }
}

export const buildQueryEmbeddingCacheKey = (
  query: string,
  config: QueryEmbeddingConfigKey,
): string => JSON.stringify([query, config.provider, config.model, config.dimensions]);

export const resolveQueryEmbeddingConfigKey = (): QueryEmbeddingConfigKey => {
  const identity = resolveEmbeddingIdentity();
  return {
    provider: identity.provider,
    model: identity.model,
    dimensions: identity.dimensions,
  };
};

export const queryEmbeddingCache = new QueryEmbeddingCache();

export const cachedEmbedQuery = async (
  query: string,
  embed: (query: string) => Promise<number[]>,
  resolveConfig: () => QueryEmbeddingConfigKey = resolveQueryEmbeddingConfigKey,
): Promise<number[]> => {
  const key = buildQueryEmbeddingCacheKey(query, resolveConfig());
  return queryEmbeddingCache.getOrLoad(key, () => embed(query));
};
