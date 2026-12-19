import neo4j from 'neo4j-driver';
import { FTS_INDEXES } from '../search/fts-schema.js';
import { withNeo4jSession } from './driver.js';
import type { Neo4jSemanticSearchResult } from './embedding-adapter.js';
import { escapeNeo4jFulltextQuery } from './fulltext-query.js';
import { executeReadCypher } from './read-adapter.js';

/** 批量 BM25 查询行，字段形状与既有逐索引结果保持一致。 */
export interface Neo4jBm25SearchRow {
  id: string;
  name: string;
  type: string;
  filePath: string;
  startLine: number;
  endLine: number;
  score: number;
}

const PER_INDEX_LIMIT_MULTIPLIER = 20;
const MIN_PER_INDEX_LIMIT = 200;

// 单次 UNION ALL 查询合并全部全文索引，避免逐索引串行往返，并让 repoId 过滤先于 result 截断生效。
const BM25_UNION_CYPHER = FTS_INDEXES.map(
  ({ indexName }) => `
CALL db.index.fulltext.queryNodes('${indexName}', $query, {limit: $perIndexLimit})
YIELD node, score
WHERE node.repoId = $repoId
RETURN node.id AS id,
       node.name AS name,
       labels(node)[0] AS type,
       node.filePath AS filePath,
       node.startLine AS startLine,
       node.endLine AS endLine,
       score AS score`,
).join('\nUNION ALL\n');

/**
 * 单次只读查询检索全部全文索引并按 repoId 过滤，按 score 降序截断到 limit。
 * 每索引取 max(limit*20, 200) 条以降低跨仓库过滤造成的候选损失。
 */
export const bm25SearchNeo4j = async (
  repoId: string,
  query: string,
  limit: number,
): Promise<Neo4jBm25SearchRow[]> => {
  const boundedLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
  const perIndexLimit = Math.max(boundedLimit * PER_INDEX_LIMIT_MULTIPLIER, MIN_PER_INDEX_LIMIT);
  const rows = await executeReadCypher(BM25_UNION_CYPHER, {
    repoId,
    query: escapeNeo4jFulltextQuery(query),
    perIndexLimit,
  });
  return rows
    .map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      filePath: row.filePath,
      startLine: row.startLine,
      endLine: row.endLine,
      score: row.score,
    }))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    .slice(0, boundedLimit);
};

// 向量召回窗口：首窗 max(200, limit*20)，命中不足时再逐级扩展到 1000/2500/5000。
const MIN_VECTOR_WINDOW = 200;
const VECTOR_WINDOW_MULTIPLIER = 20;
const EXTRA_VECTOR_WINDOWS = [1000, 2500, 5000] as const;
const MIN_VECTOR_SCORE = 0.1;

const VECTOR_SEARCH_CYPHER = `
CALL db.index.vector.queryNodes('code_embedding_idx', $fetchLimit, $queryVector)
YIELD node, score
WHERE node.repoId = $repoId AND score >= $minScore
MATCH (node)-[:EMBEDS]->(symbol)
RETURN node.repoId AS repoId,
       node.nodeId AS nodeId,
       symbol.name AS name,
       labels(symbol)[0] AS type,
       symbol.filePath AS filePath,
       node.chunkIndex AS chunkIndex,
       node.startLine AS startLine,
       node.endLine AS endLine,
       score
ORDER BY score DESC
LIMIT $limit
`.trim();

const recordGet = (record: any, key: string): any => {
  return typeof record?.get === 'function' ? record.get(key) : record?.[key];
};

const toNumber = (value: any, fallback = 0): number => {
  if (typeof value?.toNumber === 'function') return value.toNumber();
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

// 窗口逐级递增；当 limit*20 超过 1000/2500/5000 时跳过更小窗口，避免回头查询或重复。
const buildVectorWindows = (boundedLimit: number): number[] => {
  const candidates = [
    Math.max(MIN_VECTOR_WINDOW, boundedLimit * VECTOR_WINDOW_MULTIPLIER),
    ...EXTRA_VECTOR_WINDOWS,
  ];
  const windows: number[] = [];
  for (const candidate of candidates) {
    if (windows.length === 0 || candidate > windows[windows.length - 1]) {
      windows.push(candidate);
    }
  }
  return windows;
};

const mapVectorRecord = (record: any): Neo4jSemanticSearchResult => {
  const score = toNumber(recordGet(record, 'score'));
  return {
    repoId: String(recordGet(record, 'repoId') ?? ''),
    nodeId: String(recordGet(record, 'nodeId') ?? ''),
    name: String(recordGet(record, 'name') ?? ''),
    type: String(recordGet(record, 'type') ?? ''),
    filePath: String(recordGet(record, 'filePath') ?? ''),
    chunkIndex: toNumber(recordGet(record, 'chunkIndex')),
    startLine: toNumber(recordGet(record, 'startLine')),
    endLine: toNumber(recordGet(record, 'endLine')),
    score,
    distance: 1 - score,
  };
};

/**
 * 在单个只读 session 内按递增窗口查询向量索引，目标仓库命中达到 limit 即提前停止。
 * 结果保持既有 Neo4jSemanticSearchResult 字段形状与分数阈值约束。
 */
export const semanticSearchNeo4jAdaptive = async (
  repoId: string,
  queryVector: number[],
  limit: number,
): Promise<Neo4jSemanticSearchResult[]> => {
  const boundedLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
  if (boundedLimit <= 0) return [];

  const windows = buildVectorWindows(boundedLimit);
  return await withNeo4jSession(async (session) =>
    session.executeRead(async (tx) => {
      let results: Neo4jSemanticSearchResult[] = [];
      for (const fetchLimit of windows) {
        const result = await tx.run(VECTOR_SEARCH_CYPHER, {
          repoId,
          queryVector,
          fetchLimit: neo4j.int(fetchLimit),
          limit: neo4j.int(boundedLimit),
          minScore: MIN_VECTOR_SCORE,
        });
        results = (result.records ?? [])
          .map(mapVectorRecord)
          .filter((row) => row.repoId === repoId)
          .slice(0, boundedLimit);
        if (results.length >= boundedLimit) break;
      }
      return results;
    }),
  );
};
