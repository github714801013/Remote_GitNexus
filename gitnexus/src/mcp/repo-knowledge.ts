import type { LocalBackend } from './local/local-backend.js';
import type { ToolDefinition } from './tools.js';
import {
  readRepoKnowledgeManifest,
  readRepoKnowledgeUnit,
  repoKnowledgeIdentity,
  writeRepoKnowledgeUnit,
} from '../storage/repo-knowledge.js';

export const REPO_KNOWLEDGE_READ = 'repo_knowledge_read';
export const REPO_KNOWLEDGE_WRITE = 'repo_knowledge_write';

const READ_TOOL: ToolDefinition = {
  name: REPO_KNOWLEDGE_READ,
  description:
    'Read repository-shared terminology, confirmed code relationship graphs, and verification maps stored in GitNexus. Omit key for the manifest (versions and hashes, no content). The repository is identified by its origin remote, independent of branch and checkout path.',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      repo: {
        type: 'string',
        description: 'Indexed repository name or path; its origin remote identifies the shared knowledge.',
      },
      key: {
        type: 'string',
        description: 'Optional knowledge unit key: glossary, graph/<id>, or verification/verify-<app>.',
      },
    },
    required: [],
    additionalProperties: false,
  },
};

const WRITE_TOOL: ToolDefinition = {
  name: REPO_KNOWLEDGE_WRITE,
  description:
    'Publish one confirmed repository knowledge unit (terminology, a code relationship graph, or a verification map). Version-checked against the last pulled version; stale writes are rejected. Requires authentication and a caller that has already obtained confirmation.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      repo: {
        type: 'string',
        description: 'Indexed repository name or path; its origin remote identifies the shared knowledge.',
      },
      key: { type: 'string', description: 'Knowledge unit key being published.' },
      content: { type: 'string', description: 'JSON string mapping relative POSIX paths to text.' },
      expected_version: {
        type: 'number',
        description: 'Version observed when the unit was pulled; 0 for a new unit.',
      },
      repository: {
        type: 'string',
        description: 'Normalized origin identity returned by repo_knowledge_read.',
      },
      confirmed_sha256: {
        type: 'string',
        description: 'Lowercase SHA-256 of content, confirmed by the user before publishing.',
      },
    },
    required: ['key', 'content', 'expected_version', 'repository', 'confirmed_sha256'],
    additionalProperties: false,
  },
};

export function isRepoKnowledgeTool(name: string): boolean {
  return name === REPO_KNOWLEDGE_READ || name === REPO_KNOWLEDGE_WRITE;
}

export function repoKnowledgeTools(readOnly: boolean): ToolDefinition[] {
  return readOnly ? [READ_TOOL] : [READ_TOOL, WRITE_TOOL];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new Error(`不支持的参数：${unknown.join(', ')}`);
  }
}

async function resolveSharedRepositoryIdentity(
  backend: LocalBackend,
  repo: unknown,
  options: { allowCwdDefault?: boolean } = {},
): Promise<string> {
  if (repo !== undefined && typeof repo !== 'string') {
    throw new Error('repo 必须是已索引仓库名称或路径。');
  }
  if (typeof repo === 'string' && repo.trim() === '') {
    throw new Error('repo 不能为空字符串。');
  }
  const repoParam = typeof repo === 'string' ? repo : undefined;
  const handle = options.allowCwdDefault
    ? await backend.selectToolRepository(repoParam, undefined, { allowCwdDefault: true })
    : await backend.resolveRepo(repoParam);
  return repoKnowledgeIdentity(handle.remoteUrl);
}

export async function handleRepoKnowledgeTool(
  backend: LocalBackend,
  name: string,
  rawArgs: unknown,
  options: { readOnly: boolean },
): Promise<unknown> {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isRecord(args)) throw new Error('知识工具参数必须是对象。');

  if (name === REPO_KNOWLEDGE_READ) {
    assertAllowedKeys(args, ['repo', 'key']);
    const identity = await resolveSharedRepositoryIdentity(backend, args.repo, {
      allowCwdDefault: true,
    });
    if (args.key === undefined) return readRepoKnowledgeManifest(identity);
    if (typeof args.key !== 'string') throw new Error('key 必须是字符串。');
    return readRepoKnowledgeUnit(identity, args.key);
  }

  if (name === REPO_KNOWLEDGE_WRITE) {
    if (options.readOnly) {
      throw new Error('只读模式不允许写入仓库知识。');
    }
    assertAllowedKeys(args, [
      'repo',
      'key',
      'content',
      'expected_version',
      'repository',
      'confirmed_sha256',
    ]);
    const identity = await resolveSharedRepositoryIdentity(backend, args.repo);
    if (typeof args.repository !== 'string' || args.repository !== identity) {
      throw new Error('提交的 repository 与所选仓库的 origin 远端身份不一致。');
    }
    if (
      typeof args.key !== 'string' ||
      typeof args.content !== 'string' ||
      typeof args.expected_version !== 'number' ||
      typeof args.confirmed_sha256 !== 'string'
    ) {
      throw new Error('写入参数类型不合法：需要 key、content、expected_version、confirmed_sha256。');
    }
    return writeRepoKnowledgeUnit(identity, {
      key: args.key,
      content: args.content,
      expectedVersion: args.expected_version,
      confirmedSha256: args.confirmed_sha256,
    });
  }

  throw new Error(`未知知识工具：${name}`);
}
