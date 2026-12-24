import { NODE_TABLES, REL_TYPES } from 'gitnexus-shared';
import { executeReadCypher } from './read-adapter.js';
import {
  sanitizeNeo4jError,
  sanitizeNeo4jErrorMessage,
} from './error-sanitizer.js';
import type { CypherExecutor } from '../group/contract-extractor.js';

const UNSUPPORTED_QUERY_PREFIX = '不支持的 Neo4j 代码图查询';
const CODE_NODE_LABEL = 'CodeNode';
const NODE_LABELS: ReadonlySet<string> = new Set(NODE_TABLES);
const RELATION_TYPES: ReadonlySet<string> = new Set(REL_TYPES);

interface ParsedFragment {
  text: string;
  next: number;
}

const unsupportedQuery = (reason: string): Error =>
  new Error(`${UNSUPPORTED_QUERY_PREFIX}: ${reason}`);

const isWhitespace = (ch: string | undefined): boolean => ch !== undefined && /\s/.test(ch);
const isIdentifierStart = (ch: string | undefined): boolean =>
  ch !== undefined && /[A-Za-z_]/.test(ch);
const isIdentifierChar = (ch: string | undefined): boolean =>
  ch !== undefined && /[A-Za-z0-9_]/.test(ch);

const skipWhitespace = (text: string, index: number): number => {
  let i = index;
  while (i < text.length && isWhitespace(text[i])) i++;
  return i;
};

const readIdentifier = (text: string, index: number): string | null => {
  if (!isIdentifierStart(text[index])) return null;
  let i = index + 1;
  while (i < text.length && isIdentifierChar(text[i])) i++;
  return text.slice(index, i);
};

const skipQuotedString = (text: string, start: number): number => {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i++;
  }
  throw unsupportedQuery('字符串字面量未闭合');
};

const stripQuotedStrings = (text: string): string => {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === "'" || text[i] === '"') {
      i = skipQuotedString(text, i);
      out += ' ';
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
};

const formatScopedNodePattern = (inner: string): string => {
  const match =
    /^(?:([A-Za-z_][A-Za-z0-9_]*))?(?:\s*:\s*([A-Za-z_][A-Za-z0-9_]*))?(?:\s*(\{[\s\S]*\}))?$/.exec(
      inner.trim(),
    );
  if (!match) throw unsupportedQuery('节点模式无法安全翻译');
  const [, variable, label, props] = match;
  if (label && !NODE_LABELS.has(label)) throw unsupportedQuery('节点标签不在白名单中');
  if (props && /\brepoId\s*:/.test(props)) {
    throw unsupportedQuery('节点模式已包含 repoId 约束');
  }
  const body = props ? props.slice(1, -1).trim() : '';
  const propertyMap = body ? `{${body}, repoId: $repoId}` : '{repoId: $repoId}';
  const head = `${variable ?? ''}${label ? `:${label}` : ''}`;
  return head ? `(${head} ${propertyMap})` : `(${propertyMap})`;
};

const parseNodePattern = (query: string, start: number): ParsedFragment => {
  let i = start + 1;
  let depth = 0;
  while (i < query.length) {
    const ch = query[i];
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(query, i);
      continue;
    }
    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (depth > 0) {
        depth--;
        i++;
        continue;
      }
      return { text: formatScopedNodePattern(query.slice(start + 1, i)), next: i + 1 };
    }
    i++;
  }
  throw unsupportedQuery('节点模式括号未闭合');
};

const translateRelationshipInner = (inner: string): string => {
  const match =
    /^\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*)?:\s*CodeRelation\s*\{\s*type\s*:\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\2\s*\}\s*$/.exec(
      inner,
    );
  if (!match) {
    if (/\bCodeRelation\b/.test(inner)) throw unsupportedQuery('关系模式格式不受支持');
    throw unsupportedQuery('关系模式必须使用 CodeRelation 包装');
  }
  const [, variable, , type] = match;
  if (!RELATION_TYPES.has(type)) throw unsupportedQuery('关系类型不在白名单中');
  return variable ? `[${variable}:${type}]` : `[:${type}]`;
};

const parseRelationshipPattern = (query: string, start: number): ParsedFragment => {
  if (query[start] !== '-') throw unsupportedQuery('仅支持 -[...]-> 形式的关系模式');
  const bracketStart = skipWhitespace(query, start + 1);
  if (query[bracketStart] !== '[') throw unsupportedQuery('关系模式必须包含关系类型');
  let end = bracketStart + 1;
  while (end < query.length) {
    const ch = query[end];
    if (ch === "'" || ch === '"') {
      end = skipQuotedString(query, end);
      continue;
    }
    if (ch === ']') break;
    end++;
  }
  if (end >= query.length) throw unsupportedQuery('关系模式括号未闭合');
  const translated = translateRelationshipInner(query.slice(bracketStart + 1, end));
  const arrowStart = skipWhitespace(query, end + 1);
  if (query.slice(arrowStart, arrowStart + 2) !== '->') {
    throw unsupportedQuery('仅支持 -[...]-> 形式的关系模式');
  }
  return { text: `-${translated}->`, next: arrowStart + 2 };
};

const parsePatternExpression = (query: string, start: number): ParsedFragment => {
  let i = start;
  let out = '';
  while (true) {
    const leading = skipWhitespace(query, i);
    if (query[leading] !== '(') throw unsupportedQuery('MATCH 子句必须使用节点模式');
    out += query.slice(i, leading);
    const node = parseNodePattern(query, leading);
    out += node.text;
    i = node.next;

    while (true) {
      const next = skipWhitespace(query, i);
      const startsRelationship =
        query[next] === '-' || (query[next] === '<' && query[next + 1] === '-');
      if (!startsRelationship) break;
      out += query.slice(i, next);
      const relation = parseRelationshipPattern(query, next);
      out += relation.text;
      i = relation.next;

      const targetStart = skipWhitespace(query, i);
      if (query[targetStart] !== '(') throw unsupportedQuery('关系模式后必须紧跟节点模式');
      out += query.slice(i, targetStart);
      const target = parseNodePattern(query, targetStart);
      out += target.text;
      i = target.next;
    }

    const separator = skipWhitespace(query, i);
    if (query[separator] === ',') {
      out += query.slice(i, separator + 1);
      i = separator + 1;
      continue;
    }
    out += query.slice(i, separator);
    i = separator;
    break;
  }
  return { text: out, next: i };
};

const keywordAt = (text: string, index: number, keyword: string): boolean => {
  if (text.slice(index, index + keyword.length).toUpperCase() !== keyword) return false;
  const prev = text[index - 1];
  const next = text[index + keyword.length];
  return !isIdentifierChar(prev) && !isIdentifierChar(next) && prev !== '.';
};

const scopeAndTranslatePatterns = (query: string): string => {
  let out = '';
  let i = 0;
  let sawMatch = false;
  while (i < query.length) {
    const ch = query[i];
    if (ch === "'" || ch === '"') {
      const end = skipQuotedString(query, i);
      out += query.slice(i, end);
      i = end;
      continue;
    }
    if (keywordAt(query, i, 'MATCH')) {
      sawMatch = true;
      out += query.slice(i, i + 'MATCH'.length);
      i += 'MATCH'.length;
      const pattern = parsePatternExpression(query, i);
      out += pattern.text;
      i = pattern.next;
      continue;
    }
    out += ch;
    i++;
  }
  if (!sawMatch) throw unsupportedQuery('查询必须包含 MATCH 子句');
  return out;
};

const findClosingBracket = (text: string, start: number): number => {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(text, i);
      continue;
    }
    if (ch === '[') throw unsupportedQuery('labels() IN 标签列表不支持嵌套');
    if (ch === ']') return i;
    i++;
  }
  throw unsupportedQuery('labels() IN 标签列表未闭合');
};

const parseLabelList = (text: string): string[] => {
  const parts = text.split(',').map((part) => part.trim());
  if (parts.length === 1 && parts[0] === '') {
    throw unsupportedQuery('labels() IN 标签列表不能为空');
  }
  return parts.map((part) => {
    const match = /^(['"])([A-Za-z_][A-Za-z0-9_]*)\1$/.exec(part);
    if (!match) throw unsupportedQuery('labels() IN 标签列表不合法');
    const label = match[2];
    if (!NODE_LABELS.has(label)) throw unsupportedQuery('节点标签不在白名单中');
    return label;
  });
};

const parseLabelsCall = (query: string, openParen: number): ParsedFragment => {
  let i = skipWhitespace(query, openParen + 1);
  const alias = readIdentifier(query, i);
  if (!alias) throw unsupportedQuery('labels() 参数必须为节点别名');
  i = skipWhitespace(query, i + alias.length);
  if (query[i] !== ')') throw unsupportedQuery('labels() 参数必须为单个节点别名');
  const closeParen = i;

  const afterClose = skipWhitespace(query, closeParen + 1);
  const nextWord = readIdentifier(query, afterClose);
  if (nextWord && nextWord.toUpperCase() === 'IN') {
    const bracket = skipWhitespace(query, afterClose + nextWord.length);
    if (query[bracket] !== '[') {
      throw unsupportedQuery('labels() IN 仅支持字面量标签列表');
    }
    const endBracket = findClosingBracket(query, bracket);
    const labels = parseLabelList(query.slice(bracket + 1, endBracket));
    const list = labels.map((label) => `'${label}'`).join(', ');
    return {
      text: `any(l IN labels(${alias}) WHERE l IN [${list}])`,
      next: endBracket + 1,
    };
  }

  // LadybugDB returns a scalar label string; Neo4j returns labels including CodeNode.
  return {
    text: `head([l IN labels(${alias}) WHERE l <> '${CODE_NODE_LABEL}'])`,
    next: closeParen + 1,
  };
};

const parseOffsetCall = (query: string, openParen: number): ParsedFragment => {
  let i = skipWhitespace(query, openParen + 1);
  const inner = readIdentifier(query, i);
  if (inner?.toLowerCase() !== 'id') {
    throw unsupportedQuery('offset() 仅支持 offset(id(alias)) 形式');
  }
  i = skipWhitespace(query, i + inner.length);
  if (query[i] !== '(') throw unsupportedQuery('offset() 仅支持 offset(id(alias)) 形式');
  i = skipWhitespace(query, i + 1);
  const alias = readIdentifier(query, i);
  if (!alias) throw unsupportedQuery('offset(id(...)) 缺少节点别名');
  i = skipWhitespace(query, i + alias.length);
  if (query[i] !== ')') throw unsupportedQuery('offset(id(...)) 参数不合法');
  i = skipWhitespace(query, i + 1);
  if (query[i] !== ')') throw unsupportedQuery('offset(id(...)) 括号不匹配');
  // offset(id(node)) is LadybugDB's scan offset; startLine is the stable Neo4j ordering field.
  return { text: `coalesce(${alias}.startLine, 0)`, next: i + 1 };
};

const translateDialectExpressions = (query: string): string => {
  let out = '';
  let i = 0;
  while (i < query.length) {
    const ch = query[i];
    if (ch === "'" || ch === '"') {
      const end = skipQuotedString(query, i);
      out += query.slice(i, end);
      i = end;
      continue;
    }
    const prev = query[i - 1];
    const isWordStart =
      isIdentifierStart(ch) && !isIdentifierChar(prev) && prev !== '.';
    if (!isWordStart) {
      out += ch;
      i++;
      continue;
    }
    const word = readIdentifier(query, i) as string;
    const lower = word.toLowerCase();
    const afterWord = skipWhitespace(query, i + word.length);
    if (query[afterWord] !== '(') {
      out += word;
      i += word.length;
      continue;
    }
    if (lower === 'labels') {
      const parsed = parseLabelsCall(query, afterWord);
      out += parsed.text;
      i = parsed.next;
      continue;
    }
    if (lower === 'offset') {
      const parsed = parseOffsetCall(query, afterWord);
      out += parsed.text;
      i = parsed.next;
      continue;
    }
    if (lower === 'id') {
      throw unsupportedQuery('id() 为 LadybugDB 专有函数，仅支持 offset(id(...)) 形式');
    }
    out += word;
    i += word.length;
  }
  return out;
};

const translateQuery = (query: string): string => {
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw unsupportedQuery('查询必须为非空字符串');
  }
  const originalUnquoted = stripQuotedStrings(query);
  if (/\[\s*\(/.test(originalUnquoted)) throw unsupportedQuery('不支持模式推导式');
  if (/\bIN\s+labels\s*\(/i.test(originalUnquoted)) {
    throw unsupportedQuery('不支持以 labels() 作为 IN 右值的写法');
  }

  const scoped = scopeAndTranslatePatterns(query);
  const translated = translateDialectExpressions(scoped);
  const unquoted = stripQuotedStrings(translated);
  if (/\bCodeRelation\b/.test(unquoted)) {
    throw unsupportedQuery('未能安全翻译 CodeRelation 关系模式');
  }
  if (/\boffset\s*\(/i.test(unquoted) || /\bid\s*\(/i.test(unquoted)) {
    throw unsupportedQuery('仍包含未翻译的 LadybugDB 专有函数');
  }
  if (/\b(CREATE|MERGE|SET|DELETE|REMOVE|DROP|LOAD\s+CSV|CALL)\b/i.test(unquoted)) {
    throw unsupportedQuery('仅支持只读 Cypher 查询');
  }
  if (!/\$repoId\b/.test(translated)) {
    throw unsupportedQuery('无法确认全部节点的 repoId 作用域');
  }
  return translated;
};

const mapRows = (rows: unknown): Record<string, unknown>[] => {
  if (!Array.isArray(rows)) throw new Error('Neo4j 代码图查询返回了非法结果');
  return rows.map((record) => {
    if (!record || typeof record !== 'object') {
      throw new Error('Neo4j 代码图查询返回了非法行');
    }
    const candidate = record as { keys?: unknown; get?: unknown };
    if (Array.isArray(candidate.keys) && typeof candidate.get === 'function') {
      const row: Record<string, unknown> = {};
      const get = candidate.get as (key: string) => unknown;
      for (const key of candidate.keys) {
        row[String(key)] = get(String(key));
      }
      return row;
    }
    return record as Record<string, unknown>;
  });
};

/**
 * 创建按仓库隔离的代码图查询执行器：翻译本地 Cypher 方言、强制注入 repoId 参数，
 * 并将查询异常脱敏后抛出。
 */
export const createNeo4jCodeGraphExecutor = (repoId: string): CypherExecutor => {
  if (typeof repoId !== 'string' || repoId.trim().length === 0) {
    throw new Error('Neo4j 代码图执行器需要非空的 repoId');
  }
  return async (query: string, params?: Record<string, unknown>) => {
    const translated = translateQuery(query);
    if (
      params !== undefined &&
      params !== null &&
      (typeof params !== 'object' || Array.isArray(params))
    ) {
      throw new Error('Neo4j 代码图执行器参数必须为对象');
    }
    let rows: unknown;
    try {
      rows = await executeReadCypher(translated, { ...(params ?? {}), repoId });
    } catch (err) {
      throw new Error(
        `Neo4j 代码图查询失败（repo "${repoId}"）: ${sanitizeNeo4jErrorMessage(err)}`,
        { cause: sanitizeNeo4jError(err) },
      );
    }
    return mapRows(rows);
  };
};
