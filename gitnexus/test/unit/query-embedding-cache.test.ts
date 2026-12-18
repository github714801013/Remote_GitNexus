import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QUERY_EMBEDDING_CACHE_MAX_ENTRIES,
  QUERY_EMBEDDING_CACHE_TTL_MS,
  QueryEmbeddingCache,
  buildQueryEmbeddingCacheKey,
  cachedEmbedQuery,
  queryEmbeddingCache,
  resolveQueryEmbeddingConfigKey,
  type QueryEmbeddingConfigKey,
} from '../../src/core/search/query-embedding-cache.js';

const EMBEDDING_ENV_KEYS = [
  'GITNEXUS_EMBEDDING_URL',
  'GITNEXUS_EMBEDDING_MODEL',
  'GITNEXUS_EMBEDDING_DIMS',
  'GITNEXUS_EMBEDDING_MODEL_ID',
  'GITNEXUS_EMBEDDING_REQUEST_DIMS',
] as const;

const FIXED_CONFIG: QueryEmbeddingConfigKey = {
  provider: 'local',
  model: 'test-model',
  dimensions: 4,
};

const makeEmbed = (factory: (query: string) => number[] = (query) => [query.length, 0.5]) =>
  vi.fn(async (query: string) => factory(query));

describe('query embedding cache', () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of EMBEDDING_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    queryEmbeddingCache.clear();
  });

  afterEach(() => {
    queryEmbeddingCache.clear();
    for (const key of EMBEDDING_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('uses default maxEntries=256 and ttl=5 minutes', () => {
    expect(QUERY_EMBEDDING_CACHE_MAX_ENTRIES).toBe(256);
    expect(QUERY_EMBEDDING_CACHE_TTL_MS).toBe(5 * 60 * 1000);
  });

  it('cache hit reuses the vector without calling embedQuery again', async () => {
    const embed = makeEmbed(() => [0.1, 0.2]);
    const resolveConfig = () => FIXED_CONFIG;

    const first = await cachedEmbedQuery('find handler', embed, resolveConfig);
    const second = await cachedEmbedQuery('find handler', embed, resolveConfig);

    expect(first).toEqual([0.1, 0.2]);
    expect(second).toEqual([0.1, 0.2]);
    expect(embed).toHaveBeenCalledTimes(1);
  });

  it('isolates keys by raw query text without trimming or case folding', async () => {
    const embed = makeEmbed((query) => [query.length]);
    const resolveConfig = () => FIXED_CONFIG;

    await cachedEmbedQuery('Find Handler', embed, resolveConfig);
    await cachedEmbedQuery('find handler', embed, resolveConfig);
    await cachedEmbedQuery('Find Handler ', embed, resolveConfig);

    expect(embed).toHaveBeenCalledTimes(3);
  });

  it('isolates keys by provider, model, and dimension identity', async () => {
    const embed = makeEmbed(() => [0.1]);
    const base = { provider: 'http:aaa', model: 'model-a', dimensions: 4 };
    const variants: QueryEmbeddingConfigKey[] = [
      base,
      { ...base, provider: 'http:bbb' },
      { ...base, model: 'model-b' },
      { ...base, dimensions: 8 },
    ];

    for (const config of variants) {
      await cachedEmbedQuery('same query', embed, () => config);
    }

    expect(embed).toHaveBeenCalledTimes(4);
    expect(new Set(variants.map((config) => buildQueryEmbeddingCacheKey('same query', config))).size).toBe(
      4,
    );
  });

  it('resolves HTTP address, model, and dimensions from the existing embedding config', async () => {
    process.env.GITNEXUS_EMBEDDING_URL = 'http://embed-a.local/v1';
    process.env.GITNEXUS_EMBEDDING_MODEL = 'model-a';
    process.env.GITNEXUS_EMBEDDING_DIMS = '4';

    const embed = makeEmbed(() => [0.1, 0.2, 0.3, 0.4]);
    await cachedEmbedQuery('query', embed);

    const firstConfig = resolveQueryEmbeddingConfigKey();
    expect(firstConfig).toEqual({
      provider: expect.stringMatching(/^http:[a-f0-9]{64}$/),
      model: 'model-a',
      dimensions: 4,
    });
    expect(embed).toHaveBeenCalledTimes(1);

    process.env.GITNEXUS_EMBEDDING_URL = 'http://embed-b.local/v1';
    await cachedEmbedQuery('query', embed);
    expect(resolveQueryEmbeddingConfigKey().provider).not.toBe(firstConfig.provider);
    expect(embed).toHaveBeenCalledTimes(2);

    process.env.GITNEXUS_EMBEDDING_MODEL = 'model-b';
    await cachedEmbedQuery('query', embed);
    expect(embed).toHaveBeenCalledTimes(3);

    process.env.GITNEXUS_EMBEDDING_DIMS = '2';
    await cachedEmbedQuery('query', embed);
    expect(embed).toHaveBeenCalledTimes(4);

    await cachedEmbedQuery('query', embed);
    expect(embed).toHaveBeenCalledTimes(4);
  });

  it('does not cache exceptions and retries the next request', async () => {
    const embed = vi
      .fn()
      .mockRejectedValueOnce(new Error('embedding endpoint failed'))
      .mockResolvedValueOnce([0.7, 0.8]);
    const resolveConfig = () => FIXED_CONFIG;

    await expect(cachedEmbedQuery('query', embed, resolveConfig)).rejects.toThrow(
      'embedding endpoint failed',
    );
    await expect(cachedEmbedQuery('query', embed, resolveConfig)).resolves.toEqual([0.7, 0.8]);
    await expect(cachedEmbedQuery('query', embed, resolveConfig)).resolves.toEqual([0.7, 0.8]);

    expect(embed).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used entry beyond 256 entries', async () => {
    const embed = makeEmbed((query) => [query.length]);
    const resolveConfig = () => FIXED_CONFIG;

    for (let i = 0; i < 256; i++) {
      await cachedEmbedQuery(`query-${i}`, embed, resolveConfig);
    }
    expect(embed).toHaveBeenCalledTimes(256);

    embed.mockClear();
    await cachedEmbedQuery('query-0', embed, resolveConfig);
    expect(embed).not.toHaveBeenCalled();

    await cachedEmbedQuery('query-256', embed, resolveConfig);
    expect(embed).toHaveBeenCalledTimes(1);

    await cachedEmbedQuery('query-0', embed, resolveConfig);
    expect(embed).toHaveBeenCalledTimes(1);

    await cachedEmbedQuery('query-1', embed, resolveConfig);
    expect(embed).toHaveBeenCalledTimes(2);
    expect(embed.mock.calls.map(([query]) => query)).toEqual(['query-256', 'query-1']);
  });

  it('expires entries after the default 5 minute ttl', async () => {
    let now = 1_000_000;
    const cache = new QueryEmbeddingCache({ now: () => now });
    const load = vi.fn().mockResolvedValueOnce([0.1]).mockResolvedValueOnce([0.2]);

    await expect(cache.getOrLoad('key', load)).resolves.toEqual([0.1]);

    now += QUERY_EMBEDDING_CACHE_TTL_MS - 1;
    await expect(cache.getOrLoad('key', load)).resolves.toEqual([0.1]);
    expect(load).toHaveBeenCalledTimes(1);

    now += 1;
    await expect(cache.getOrLoad('key', load)).resolves.toEqual([0.2]);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('returns a copy so callers cannot mutate cached vectors', async () => {
    const embed = makeEmbed(() => [1, 2]);
    const resolveConfig = () => FIXED_CONFIG;

    const first = await cachedEmbedQuery('query', embed, resolveConfig);
    first.push(999);
    const second = await cachedEmbedQuery('query', embed, resolveConfig);

    expect(second).toEqual([1, 2]);
    expect(embed).toHaveBeenCalledTimes(1);
  });
});
