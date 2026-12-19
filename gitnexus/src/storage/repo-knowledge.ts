import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getGlobalDir } from './global-dir.js';
import { acquireFileLock } from './file-lock.js';
import { writeFileAtomic } from './fs-atomic.js';

const MAX_CONTENT_BYTES = 1024 * 1024;
const MAX_UNITS = 256;
const MAX_FILES = 64;
const KEY_PATTERN =
  /^(glossary|graph\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}|verification\/verify-[A-Za-z0-9][A-Za-z0-9._-]{0,95})$/;
const HOST_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const WINDOWS_RESERVED_SEGMENT_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const WINDOWS_INVALID_SEGMENT_CHAR_PATTERN = /[<>:"|?*]/;

export interface RepoKnowledgeItem {
  key: string;
  version: number;
  sha256: string;
}

export interface RepoKnowledgeManifest {
  repository: string;
  items: RepoKnowledgeItem[];
}

export interface RepoKnowledgeUnit extends RepoKnowledgeItem {
  repository: string;
  content: string;
}

interface StoredUnit extends RepoKnowledgeItem {
  content: string;
}

export interface RepoKnowledgeWriteInput {
  key: string;
  content: string;
  expectedVersion: number;
  confirmedSha256: string;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} 必须是非空字符串。`);
  }
  return value;
}

/**
 * 将远端地址规范化为跨 SSH/HTTPS、分支无关的仓库共享身份 `host/namespace/repo`。
 * 沿用 auto-sync 的主机与路径分段规则，但不限制主机白名单（知识不涉及网络克隆）。
 */
export function repoKnowledgeIdentity(remoteUrl: string | undefined): string {
  const trimmed = remoteUrl?.trim();
  if (!trimmed) throw new Error('仓库没有可用的 origin 远端地址，无法确定共享身份。');
  if (/[\s?#]/.test(trimmed)) throw new Error('origin 远端地址包含不支持的空格、查询串或片段。');

  let host: string;
  let repoPath: string;
  const scp = /^(?:[^@\s/:]+@)([^:\s/]+):([^\s]+)$/.exec(trimmed);
  if (scp) {
    host = scp[1].toLowerCase().replace(/\.$/, '');
    repoPath = scp[2];
  } else {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('origin 远端地址必须是受支持的 HTTPS/SSH 仓库地址。');
    }
    if (!['https:', 'http:', 'ssh:'].includes(parsed.protocol)) {
      throw new Error('origin 远端地址必须是受支持的 HTTPS/SSH 仓库地址。');
    }
    if (parsed.search || parsed.hash) {
      throw new Error('origin 远端地址包含不支持的查询串或片段。');
    }
    host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!HOST_PATTERN.test(host)) {
      throw new Error('origin 远端地址的主机名不合法。');
    }
    if (parsed.port) {
      if (!/^\d+$/.test(parsed.port)) throw new Error('origin 远端地址端口不合法。');
      host = `${host}:${parsed.port}`;
    }
    repoPath = parsed.pathname;
  }

  const hostOnly = host.split(':')[0];
  if (!HOST_PATTERN.test(hostOnly)) throw new Error('origin 远端地址的主机名不合法。');
  let normalizedPath = repoPath.replace(/\/+$/, '');
  if (normalizedPath.startsWith('/')) normalizedPath = normalizedPath.slice(1);
  if (normalizedPath.toLowerCase().endsWith('.git')) {
    normalizedPath = normalizedPath.slice(0, -4);
  }
  const parts = normalizedPath.split('/');
  if (parts.length < 2) {
    throw new Error('origin 远端地址必须包含命名空间与仓库名。');
  }
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || !SEGMENT_PATTERN.test(part)) {
      throw new Error('origin 远端地址路径不合法。');
    }
  }
  const name = parts[parts.length - 1];
  if (name === 'unknown' || name.startsWith('-')) {
    throw new Error('origin 远端地址的仓库名不合法。');
  }
  return `${host}/${parts.join('/')}`;
}

function validateRelativePath(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new Error(`${label} 路径不合法。`);
  }
  if (
    value.startsWith('/') ||
    value.includes('\\') ||
    value.includes('\0') ||
    /^[a-zA-Z]:/.test(value) ||
    /[\u0000-\u001f]/.test(value)
  ) {
    throw new Error(`${label} 路径必须是相对 POSIX 路径。`);
  }
  const parts = value.split('/');
  if (
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        WINDOWS_INVALID_SEGMENT_CHAR_PATTERN.test(part) ||
        part.endsWith('.') ||
        part.endsWith(' ') ||
        WINDOWS_RESERVED_SEGMENT_PATTERN.test(part),
    )
  ) {
    throw new Error(`${label} 路径包含越界或 Windows 不兼容分段。`);
  }
  return value;
}

function validateMarkdownPath(value: unknown, label: string): string {
  const relative = validateRelativePath(value, label, 200);
  if (!relative.endsWith('.md')) throw new Error(`${label} 只接受 Markdown 文档。`);
  return relative;
}

function markdownLinkTargets(markdown: string): string[] {
  const targets: string[] = [];
  const pattern = /\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of markdown.matchAll(pattern)) targets.push(match[1]);
  return targets;
}

function isExternalLink(target: string): boolean {
  return /^(?:https?:\/\/|mailto:|#)/i.test(target);
}

function validateGlossary(files: Record<string, string>): void {
  const keys = Object.keys(files);
  for (const key of keys) validateMarkdownPath(key, '词表');
  const mapped = files['GLOSSARY-MAP.md'];
  if (mapped !== undefined) {
    const referenced = new Set<string>();
    for (const target of markdownLinkTargets(mapped)) {
      if (isExternalLink(target)) continue;
      const relative = target.replace(/^\.\//, '');
      const doc = validateMarkdownPath(relative, '词表映射');
      if (files[doc] === undefined) throw new Error(`词表映射引用的文档缺失：${doc}`);
      referenced.add(doc);
    }
    for (const key of keys) {
      if (key !== 'GLOSSARY-MAP.md' && !referenced.has(key)) {
        throw new Error(`词表包含映射未引用的文档：${key}`);
      }
    }
    return;
  }
  if (files['GLOSSARY.md'] === undefined) {
    throw new Error('术语词表必须包含 GLOSSARY.md 或 GLOSSARY-MAP.md。');
  }
  if (keys.length !== 1) throw new Error('单上下文术语词表只允许 GLOSSARY.md。');
}

function validateVerification(files: Record<string, string>): void {
  if (files['SKILL.md'] === undefined || files['features/README.md'] === undefined) {
    throw new Error('验证图谱必须同时包含 SKILL.md 与 features/README.md。');
  }
  const featureFiles = new Set<string>();
  for (const key of Object.keys(files)) {
    if (key === 'SKILL.md' || key === 'features/README.md') continue;
    const match = /^features\/([A-Za-z0-9._-]+\.md)$/.exec(key);
    if (!match || match[1] === 'README.md' || match[1] === '.' || match[1] === '..') {
      throw new Error(`验证图谱只接受 SKILL.md、features/README.md 与索引引用的功能文档：${key}`);
    }
    validateMarkdownPath(key, '验证功能文档');
    featureFiles.add(key);
  }
  const referenced = new Set<string>();
  for (const target of markdownLinkTargets(files['features/README.md'])) {
    if (isExternalLink(target)) continue;
    const match = /^\.\/([A-Za-z0-9._-]+\.md)$/.exec(target);
    if (!match || match[1] === 'README.md') {
      throw new Error('features/README.md 只接受 ./<id>.md 索引链接。');
    }
    const doc = `features/${match[1]}`;
    if (files[doc] === undefined) throw new Error(`验证索引引用的功能文档缺失：${target}`);
    referenced.add(doc);
  }
  for (const doc of featureFiles) {
    if (!referenced.has(doc)) throw new Error(`验证图谱包含索引未引用的功能文档：${doc}`);
  }
}

function validateGraphContent(graphId: string, graph: unknown): void {
  if (!isRecord(graph)) throw new Error('代码关系图必须是对象。');
  if (graph.id !== graphId) throw new Error('代码关系图 id 必须与键一致。');

  const nodes = graph.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) throw new Error('代码关系图 nodes 不能为空。');
  const nodeIds = new Set<string>();
  for (const node of nodes) {
    if (!isRecord(node)) throw new Error('代码关系图节点必须是对象。');
    const id = nonEmptyString(node.id, '节点 id');
    if (nodeIds.has(id)) throw new Error(`代码关系图节点 id 重复：${id}`);
    nodeIds.add(id);
  }

  const anchors = graph.anchor_node_ids;
  if (!Array.isArray(anchors) || anchors.length === 0) {
    throw new Error('代码关系图 anchor_node_ids 不能为空。');
  }
  for (const anchor of anchors) {
    if (typeof anchor !== 'string' || !nodeIds.has(anchor)) {
      throw new Error(`代码关系图锚点引用不存在：${String(anchor)}`);
    }
  }

  const evidence = graph.evidence;
  if (!Array.isArray(evidence)) throw new Error('代码关系图 evidence 必须是数组。');
  const evidenceIds = new Set<string>();
  for (const item of evidence) {
    if (!isRecord(item)) throw new Error('代码关系图证据必须是对象。');
    const id = nonEmptyString(item.id, '证据 id');
    if (evidenceIds.has(id)) throw new Error(`代码关系图证据 id 重复：${id}`);
    nonEmptyString(item.source, '证据 source');
    nonEmptyString(item.summary, '证据 summary');
    evidenceIds.add(id);
  }

  const evidenceRefs = (value: unknown, label: string): void => {
    if (!Array.isArray(value) || value.length === 0) {
      throw new Error(`${label} 必须引用至少一条证据。`);
    }
    for (const ref of value) {
      if (typeof ref !== 'string' || !evidenceIds.has(ref)) {
        throw new Error(`${label} 引用的证据不存在：${String(ref)}`);
      }
    }
  };

  const edges = graph.edges;
  if (!Array.isArray(edges)) throw new Error('代码关系图 edges 必须是数组。');
  const edgeIds = new Set<string>();
  for (const edge of edges) {
    if (!isRecord(edge)) throw new Error('代码关系图边必须是对象。');
    const id = nonEmptyString(edge.id, '边 id');
    if (edgeIds.has(id)) throw new Error(`代码关系图边 id 重复：${id}`);
    for (const endpoint of [edge.source_node_id, edge.target_node_id]) {
      if (typeof endpoint !== 'string' || !nodeIds.has(endpoint)) {
        throw new Error(`代码关系图边引用不存在的节点：${String(endpoint)}`);
      }
    }
    if (typeof edge.is_back_edge !== 'boolean') throw new Error('边 is_back_edge 必须是布尔值。');
    evidenceRefs(edge.evidence_ids, `边 ${id}`);
    edgeIds.add(id);
  }

  const coverage = graph.coverage;
  if (!Array.isArray(coverage)) throw new Error('代码关系图 coverage 必须是数组。');
  const coveredEdges = new Set<string>();
  for (const item of coverage) {
    if (!isRecord(item)) throw new Error('代码关系图覆盖项必须是对象。');
    if (!['covered', 'excluded', 'evidence_insufficient'].includes(String(item.status))) {
      throw new Error('代码关系图覆盖状态不合法。');
    }
    if (item.target_type === 'edge') {
      if (typeof item.target_id !== 'string' || !edgeIds.has(item.target_id)) {
        throw new Error(`代码关系图覆盖项引用不存在的边：${String(item.target_id)}`);
      }
      coveredEdges.add(item.target_id);
    } else if (item.target_type === 'node') {
      if (typeof item.target_id !== 'string' || !nodeIds.has(item.target_id)) {
        throw new Error(`代码关系图覆盖项引用不存在的节点：${String(item.target_id)}`);
      }
    } else {
      throw new Error('代码关系图覆盖项 target_type 不合法。');
    }
  }
  for (const edgeId of edgeIds) {
    if (!coveredEdges.has(edgeId)) throw new Error(`代码关系图边未覆盖：${edgeId}`);
  }

  const unresolved = graph.unresolved_relationships;
  if (!Array.isArray(unresolved)) throw new Error('代码关系图 unresolved_relationships 必须是数组。');
  const unresolvedIds = new Set<string>();
  for (const item of unresolved) {
    if (!isRecord(item)) throw new Error('代码关系图未解析项必须是对象。');
    const id = nonEmptyString(item.id, '未解析项 id');
    if (unresolvedIds.has(id)) throw new Error(`代码关系图未解析项 id 重复：${id}`);
    nonEmptyString(item.reason, '未解析项 reason');
    if (typeof item.source_node_id !== 'string' || !nodeIds.has(item.source_node_id)) {
      throw new Error(`代码关系图未解析项引用不存在的节点：${String(item.source_node_id)}`);
    }
    evidenceRefs(item.evidence_ids, `未解析项 ${id}`);
    unresolvedIds.add(id);
  }

  const fingerprints = graph.file_fingerprints;
  if (!Array.isArray(fingerprints)) throw new Error('代码关系图 file_fingerprints 必须是数组。');
  const fingerprintPaths = new Set<string>();
  for (const item of fingerprints) {
    if (!isRecord(item)) throw new Error('代码关系图文件指纹必须是对象。');
    const fingerprintPath = validateRelativePath(item.path, '文件指纹', 300);
    if (fingerprintPaths.has(fingerprintPath)) {
      throw new Error(`代码关系图文件指纹路径重复：${fingerprintPath}`);
    }
    fingerprintPaths.add(fingerprintPath);
    if (typeof item.sha256 !== 'string' || !SHA256_PATTERN.test(item.sha256)) {
      throw new Error('代码关系图文件指纹 sha256 必须是 64 位小写十六进制。');
    }
  }
}

function validateKnowledgeUnit(key: string, content: string): void {
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
    throw new Error('知识单元键只支持 glossary、graph/<id>、verification/verify-<app>。');
  }
  if (typeof content !== 'string') throw new Error('知识内容必须是字符串。');
  if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
    throw new Error('单个知识单元超过大小限制。');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error('知识内容必须是合法 JSON。');
  }
  if (!isRecord(parsed)) throw new Error('知识内容必须是文件路径到文本的对象。');

  if (key === 'glossary') {
    const files: Record<string, string> = {};
    const entries = Object.entries(parsed);
    if (entries.length === 0 || entries.length > MAX_FILES) {
      throw new Error('知识单元文件数量不合法。');
    }
    for (const [file, text] of entries) {
      if (typeof text !== 'string') throw new Error('知识文件内容必须是字符串。');
      files[file] = text;
    }
    validateGlossary(files);
    return;
  }

  if (key.startsWith('graph/')) {
    validateGraphContent(key.slice('graph/'.length), parsed);
    return;
  }

  const files: Record<string, string> = {};
  const entries = Object.entries(parsed);
  if (entries.length === 0 || entries.length > MAX_FILES) {
    throw new Error('知识单元文件数量不合法。');
  }
  for (const [file, text] of entries) {
    if (typeof text !== 'string') throw new Error('知识文件内容必须是字符串。');
    files[file] = text;
  }
  validateVerification(files);
}

function repoDir(identity: string): string {
  return path.join(getGlobalDir(), 'repo-knowledge', sha256Hex(identity));
}

function unitPath(identity: string, key: string): string {
  return path.join(repoDir(identity), `${sha256Hex(key)}.json`);
}

async function readStoredUnit(file: string, expectedKey: string): Promise<StoredUnit | null> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('远端知识存储内容损坏，请联系管理员检查存储。');
  }
  if (
    !isRecord(data) ||
    data.key !== expectedKey ||
    typeof data.version !== 'number' ||
    !Number.isSafeInteger(data.version) ||
    data.version < 1 ||
    typeof data.sha256 !== 'string' ||
    typeof data.content !== 'string' ||
    sha256Hex(data.content) !== data.sha256
  ) {
    throw new Error('远端知识存储校验失败，请重新拉取或联系管理员。');
  }
  return { key: data.key, version: data.version, sha256: data.sha256, content: data.content };
}

export async function readRepoKnowledgeManifest(identity: string): Promise<RepoKnowledgeManifest> {
  const dir = repoDir(identity);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { repository: identity, items: [] };
    }
    throw error;
  }
  const items: RepoKnowledgeItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    const raw = await fs.readFile(path.join(dir, entry.name), 'utf8');
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error('远端知识存储内容损坏，请联系管理员检查存储。');
    }
    if (
      !isRecord(data) ||
      typeof data.key !== 'string' ||
      typeof data.version !== 'number' ||
      typeof data.sha256 !== 'string' ||
      typeof data.content !== 'string' ||
      sha256Hex(data.content) !== data.sha256
    ) {
      throw new Error('远端知识存储校验失败，请重新拉取或联系管理员。');
    }
    items.push({ key: data.key, version: data.version, sha256: data.sha256 });
  }
  items.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { repository: identity, items };
}

export async function readRepoKnowledgeUnit(
  identity: string,
  key: string,
): Promise<RepoKnowledgeUnit> {
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
    throw new Error('知识单元键只支持 glossary、graph/<id>、verification/verify-<app>。');
  }
  const stored = await readStoredUnit(unitPath(identity, key), key);
  if (!stored) throw new Error(`知识单元 ${key} 不存在；请先拉取远端清单。`);
  return { repository: identity, ...stored };
}

export async function writeRepoKnowledgeUnit(
  identity: string,
  input: RepoKnowledgeWriteInput,
): Promise<RepoKnowledgeItem> {
  const { key, content, expectedVersion, confirmedSha256 } = input;
  validateKnowledgeUnit(key, content);
  if (typeof confirmedSha256 !== 'string' || !SHA256_PATTERN.test(confirmedSha256)) {
    throw new Error('confirmed_sha256 必须是 64 位小写十六进制。');
  }
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0
  ) {
    throw new Error('expected_version 必须是非负整数。');
  }
  const contentHash = sha256Hex(content);
  if (confirmedSha256 !== contentHash) {
    throw new Error('内容摘要与 confirmed_sha256 不一致，拒绝写入。');
  }

  const dir = repoDir(identity);
  const lockPath = path.join(dir, '.lock');
  const release = await acquireFileLock(lockPath, { retries: 60, retryDelayMs: 25 });
  try {
    const file = unitPath(identity, key);
    const existing = await readStoredUnit(file, key);
    if (existing && existing.sha256 === contentHash) {
      return { key, version: existing.version, sha256: existing.sha256 };
    }
    const currentVersion = existing?.version ?? 0;
    if (expectedVersion !== currentVersion) {
      throw new Error(
        `知识单元 ${key} 版本冲突：提交基于版本 ${expectedVersion}，远端当前为版本 ${currentVersion}；请重新拉取并合并后再提交。`,
      );
    }
    if (!existing) {
      const manifest = await readRepoKnowledgeManifest(identity);
      if (manifest.items.length >= MAX_UNITS) {
        throw new Error(`单个仓库最多保存 ${MAX_UNITS} 个知识单元。`);
      }
    }
    const next: StoredUnit = {
      key,
      version: currentVersion + 1,
      sha256: contentHash,
      content,
    };
    await fs.mkdir(dir, { recursive: true });
    await writeFileAtomic(file, JSON.stringify(next));
    return { key: next.key, version: next.version, sha256: next.sha256 };
  } finally {
    await release();
  }
}
