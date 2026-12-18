import { FTS_INDEXES } from '../search/fts-schema.js';
import { escapeNeo4jFulltextQuery } from './fulltext-query.js';
import { executeReadCypher } from './read-adapter.js';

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
