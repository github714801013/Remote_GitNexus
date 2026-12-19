/**
 * 静态服务发现（ticket 04）：
 * - 服务名规范化；
 * - 读取 Spring Boot properties/yml/yaml/bootstrap 配置中的 spring.application.name；
 * - 提供方服务名按配置 → 模块边界 → 仓库名解析；
 * - 由契约汇总服务节点摘要。
 *
 * 全程只读取仓库内静态文件，不访问 Consul/Eureka/Nacos 或任何网络端点。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { ServiceBoundary } from './service-boundary-detector.js';
import type {
  ServiceNameSource,
  ServiceNode,
  StoredContract,
} from './types.js';

export type { ServiceNameSource, ServiceNode } from './types.js';

const _require = createRequire(import.meta.url);
const yaml = _require('js-yaml') as {
  JSON_SCHEMA: unknown;
  loadAll: (input: string, options?: unknown) => unknown[];
};

// 同一模块内按配置优先级取值：properties 先于 yml/yaml，application 先于 bootstrap。
const CONFIG_PRIORITY: Readonly<Record<string, number>> = {
  'application.properties': 0,
  'bootstrap.properties': 1,
  'application.yml': 2,
  'bootstrap.yml': 3,
  'application.yaml': 4,
  'bootstrap.yaml': 5,
};

// 跳过依赖、构建产物与 IDE 目录，避免把外部模板配置误当成本仓库服务名。
const EXCLUDED_DIRS = new Set([
  'node_modules',
  'target',
  'build',
  'dist',
  'out',
  '.git',
  '.gradle',
  '.idea',
  '.mvn',
  'vendor',
  '.venv',
  'venv',
  'bin',
  'obj',
]);

// 含占位符、SpEL 或 Maven 过滤标记的值无法静态确定，按未解析处理。
const UNRESOLVED_VALUE = /\$\{|#\{|@[^@\s]+@/;
const SERVICE_NAME_SOURCES: ReadonlySet<string> = new Set([
  'spring.application.name',
  'module',
  'repo',
  'feign',
]);

/** 去除首尾空白，连续空白/下划线/连字符归一为 `-`，转大写并去除首尾 `-`。 */
export function normalizeServiceName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw
    .trim()
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toUpperCase();
  return normalized.length > 0 ? normalized : undefined;
}

function toPosix(value: string): string {
  return value.replace(/\\/g, '/');
}

function normalizeRelPath(value: string): string {
  let p = toPosix(value).trim();
  while (p.startsWith('./')) p = p.slice(2);
  p = p.replace(/\/+/g, '/');
  while (p.startsWith('/')) p = p.slice(1);
  return p.replace(/\/+$/g, '');
}

function isResolvedStaticString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (UNRESOLVED_VALUE.test(trimmed)) return false;
  return true;
}

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

interface ParsedConfig {
  found: boolean;
  value?: string;
}

function parsePropertiesConfig(content: string): ParsedConfig {
  let found = false;
  let value: string | undefined;
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    let separator = -1;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '=' || ch === ':' || /\s/.test(ch)) {
        separator = i;
        break;
      }
    }
    const key = (separator === -1 ? line : line.slice(0, separator)).trim();
    if (key !== 'spring.application.name') continue;
    let rest = separator === -1 ? '' : line.slice(separator + 1).trim();
    if (rest.startsWith('=') || rest.startsWith(':')) rest = rest.slice(1).trim();
    found = true;
    value = stripQuotes(rest).trim();
  }
  return { found, value };
}

function readYamlName(doc: unknown): ParsedConfig {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { found: false };
  const record = doc as Record<string, unknown>;
  const hasFlat = Object.prototype.hasOwnProperty.call(record, 'spring.application.name');
  const flatValue = hasFlat ? record['spring.application.name'] : undefined;

  const spring = record.spring;
  const application =
    spring && typeof spring === 'object' && !Array.isArray(spring)
      ? (spring as Record<string, unknown>).application
      : undefined;
  const hasNested =
    !!application &&
    typeof application === 'object' &&
    !Array.isArray(application) &&
    Object.prototype.hasOwnProperty.call(application, 'name');
  const nestedValue = hasNested
    ? (application as Record<string, unknown>).name
    : undefined;

  if (hasNested && hasFlat) {
    if (nestedValue === flatValue) return { found: true, value: nestedValue as string };
    return { found: true };
  }
  if (hasNested) return { found: true, value: nestedValue as string };
  if (hasFlat) return { found: true, value: flatValue as string };
  return { found: false };
}

function parseYamlConfig(content: string): ParsedConfig {
  let docs: unknown[];
  try {
    docs = yaml.loadAll(content, { schema: yaml.JSON_SCHEMA });
  } catch {
    return { found: false };
  }
  let result: ParsedConfig = { found: false };
  for (const doc of docs) {
    const current = readYamlName(doc);
    if (!current.found) continue;
    if (!result.found) {
      result = current;
      continue;
    }
    // 多个 YAML 文档给出一致值可接受；互相冲突时不猜测。
    if (result.value !== current.value) return { found: true };
  }
  return result;
}

function isConfigBasename(basename: string): boolean {
  return Object.prototype.hasOwnProperty.call(CONFIG_PRIORITY, basename);
}

function parseConfigFile(filePath: string): ParsedConfig {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { found: false };
  }
  return filePath.toLowerCase().endsWith('.properties')
    ? parsePropertiesConfig(content)
    : parseYamlConfig(content);
}

// 仅接受仓库内的真实常规文件，防止路径穿越与符号链接越界读取仓库外配置。
function safeRelativePath(repoRoot: string, repoRealRoot: string, file: string): string | null {
  const raw = file.trim();
  if (!raw) return null;
  let candidate: string;
  if (path.isAbsolute(raw)) {
    candidate = path.resolve(raw);
  } else {
    const posixRel = toPosix(raw).replace(/^\.\//, '');
    if (normalizeRelPath(posixRel) !== posixRel.replace(/\/+$/g, '')) return null;
    if (normalizeRelPath(posixRel).split('/').includes('..')) return null;
    candidate = path.resolve(repoRoot, posixRel);
  }
  const rel = path.relative(repoRoot, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  try {
    const real = fs.realpathSync(candidate);
    const realRel = path.relative(repoRealRoot, real);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return null;
    const stat = fs.statSync(real);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }
  return toPosix(rel);
}

function discoverConfigFiles(repoRoot: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || EXCLUDED_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile() && isConfigBasename(entry.name)) {
        out.push(path.relative(repoRoot, path.join(dir, entry.name)));
      }
    }
  };
  walk(repoRoot);
  return out;
}

// 以 /src/main/resources/ 为模块边界；非标准布局回退到配置文件所在目录。
function moduleRootOf(relPosix: string): string {
  const marker = '/src/main/resources/';
  const idx = relPosix.indexOf(marker);
  if (idx >= 0) return relPosix.slice(0, idx) || '';
  if (relPosix.startsWith('src/main/resources/')) return '';
  const dir = path.posix.dirname(relPosix);
  return dir === '.' ? '' : dir;
}

/**
 * 静态解析仓库中的 Spring 应用名配置。
 * 返回模块根（POSIX 相对路径，仓库根为 `''`）→ 原始 `spring.application.name` 字符串。
 */
export function extractSpringApplicationNames(
  repoPath: string,
  files?: readonly string[],
): Map<string, string> {
  const result = new Map<string, string>();
  const repoRoot = path.resolve(repoPath);
  let repoRealRoot: string;
  try {
    repoRealRoot = fs.realpathSync(repoRoot);
  } catch {
    return result;
  }

  const candidates = files
    ? files
        .map((file) => safeRelativePath(repoRoot, repoRealRoot, file))
        .filter((rel): rel is string => rel !== null)
    : discoverConfigFiles(repoRoot);

  const byModule = new Map<
    string,
    Array<{ rel: string; abs: string; priority: number }>
  >();
  for (const rel of candidates) {
    const posixRel = toPosix(rel);
    const basename = path.posix.basename(posixRel);
    const priority = CONFIG_PRIORITY[basename];
    if (priority === undefined) continue;
    const moduleRoot = moduleRootOf(posixRel);
    const list = byModule.get(moduleRoot) ?? [];
    list.push({ rel: posixRel, abs: path.resolve(repoRoot, posixRel), priority });
    byModule.set(moduleRoot, list);
  }

  for (const [moduleRoot, configs] of byModule) {
    configs.sort(
      (a, b) => a.priority - b.priority || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0),
    );
    for (const config of configs) {
      const parsed = parseConfigFile(config.abs);
      if (!parsed.found) continue;
      if (isResolvedStaticString(parsed.value)) {
        result.set(moduleRoot, parsed.value.trim());
      }
      // 高优先级配置已声明该属性：即使不可解析也不回退到低优先级文件猜测。
      break;
    }
  }

  return result;
}

/** 提供方服务名解析结果：服务名与其来源（配置/模块/仓库名）。 */
export interface ProviderServiceResolution {
  serviceName?: string;
  serviceNameSource?: ServiceNameSource;
}

function findLongestBoundary(
  filePath: string,
  boundaries: readonly ServiceBoundary[],
): ServiceBoundary | undefined {
  let best: ServiceBoundary | undefined;
  let bestLength = -1;
  for (const boundary of boundaries) {
    const prefix = normalizeRelPath(boundary.servicePath);
    if (!prefix) continue;
    if (filePath === prefix || filePath.startsWith(`${prefix}/`)) {
      if (prefix.length > bestLength) {
        best = boundary;
        bestLength = prefix.length;
      }
    }
  }
  return best;
}

/**
 * 提供方服务名解析顺序：
 * spring.application.name（按最长模块根）→ detectServiceBoundaries 模块名 → 仓库名。
 */
export function resolveProviderServiceName(
  filePath: string,
  repoName: string,
  applicationNames: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
  boundaries: readonly ServiceBoundary[],
): ProviderServiceResolution {
  const normalizedFile = normalizeRelPath(filePath);
  const entries: Array<[string, string]> =
    applicationNames instanceof Map
      ? [...applicationNames.entries()]
      : Object.entries(applicationNames as Record<string, string>);

  let bestRoot: string | undefined;
  let bestValue: string | undefined;
  for (const [rawRoot, rawValue] of entries) {
    const root = normalizeRelPath(rawRoot);
    const matches = root === '' || normalizedFile === root || normalizedFile.startsWith(`${root}/`);
    if (!matches) continue;
    if (bestRoot === undefined || root.length > bestRoot.length) {
      bestRoot = root;
      bestValue = rawValue;
    }
  }
  if (bestRoot !== undefined && isResolvedStaticString(bestValue)) {
    const serviceName = normalizeServiceName(bestValue);
    if (serviceName) return { serviceName, serviceNameSource: 'spring.application.name' };
  }

  const boundary = findLongestBoundary(normalizedFile, boundaries);
  if (boundary) {
    const serviceName = normalizeServiceName(boundary.serviceName);
    if (serviceName) return { serviceName, serviceNameSource: 'module' };
  }

  const fromRepo = normalizeServiceName(repoName);
  if (fromRepo) return { serviceName: fromRepo, serviceNameSource: 'repo' };
  return {};
}

/**
 * 由带 `meta.serviceName` 的契约汇总服务节点摘要。
 * 同一规范化服务名只输出一个节点，优先采用提供方契约的仓库、边界与来源。
 */
export function collectServiceNodes(contracts: readonly StoredContract[]): ServiceNode[] {
  const selected = new Map<string, { node: ServiceNode; provider: boolean }>();
  for (const contract of contracts) {
    const meta = contract.meta;
    if (!meta || typeof meta !== 'object') continue;
    const rawName = meta.serviceName;
    const serviceName = normalizeServiceName(rawName);
    if (!serviceName) continue;
    const rawDisplay = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : serviceName;
    const rawSource = meta.serviceNameSource;
    const source =
      typeof rawSource === 'string' && SERVICE_NAME_SOURCES.has(rawSource)
        ? (rawSource as ServiceNameSource)
        : undefined;
    const node: ServiceNode = {
      serviceName,
      displayName: rawDisplay,
      repo: contract.repo,
      ...(contract.service ? { service: contract.service } : {}),
      ...(source ? { source } : {}),
    };
    const isProvider = contract.role === 'provider';
    const existing = selected.get(serviceName);
    if (!existing || (isProvider && !existing.provider)) {
      selected.set(serviceName, { node, provider: isProvider });
    }
  }
  return [...selected.values()]
    .map((item) => item.node)
    .sort((a, b) => (a.serviceName < b.serviceName ? -1 : a.serviceName > b.serviceName ? 1 : 0));
}
