import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { installServeMcpAuth, mountMCPEndpoints } from '../../src/server/mcp-http.js';
import type { LocalBackend } from '../../src/mcp/local/local-backend.js';

const READ = 'repo_knowledge_read';
const WRITE = 'repo_knowledge_write';
const repository = 'git.example.org/team/app';
const glossary = { 'GLOSSARY.md': '# 术语\n订单' };
const map = {
  'SKILL.md': '# 验证',
  'features/README.md': '[下单](./order.md)',
  'features/order.md': '# 下单',
};
const graph = {
  id: 'order',
  anchor_node_ids: ['a'],
  nodes: [{ id: 'a' }, { id: 'b' }],
  edges: [
    {
      id: 'e',
      source_node_id: 'a',
      target_node_id: 'b',
      is_back_edge: false,
      evidence_ids: ['s'],
    },
  ],
  coverage: [{ target_type: 'edge', target_id: 'e', status: 'covered' }],
  unresolved_relationships: [],
  evidence: [{ id: 's', source: 'src/a.ts:1', summary: '下单' }],
  file_fingerprints: [{ path: 'src/a.ts', sha256: 'a'.repeat(64) }],
};
const repos = [
  ['app', `https://${repository}.git`],
  ['dev-app', 'git@git.example.org:team/app.git'],
  ['other', 'https://git.example.org/another/app'],
  ['local', undefined],
].map(([name, remoteUrl]) => ({ name, remoteUrl, path: path.resolve(String(name)) }));
const backend = {
  listRepos: async () => repos,
  countRepos: async () => repos.length,
  resolveRepo: async (name?: string) => {
    const found = repos.find((repo) => repo.name === name || repo.path === name);
    if (!found) throw new Error('仓库未找到');
    return found;
  },
  selectToolRepository: async (name?: string) => {
    const found = repos.find((repo) => repo.name === name || repo.path === name);
    if (!found) throw new Error('多个仓库时需显式指定 repo');
    return found;
  },
  callTool: vi.fn().mockRejectedValue(new Error('不能绕过知识工具入口')),
} as unknown as LocalBackend;
let home: string;
const cleanups: (() => Promise<void>)[] = [];

async function connect(
  auth = true,
  headers: Record<string, string> = {},
  options: { installAuth?: boolean } = {},
) {
  const app = express();
  const token = randomUUID();
  vi.stubEnv('GITNEXUS_MCP_AUTH_TOKEN', auth ? token : '');
  if (options.installAuth !== false) installServeMcpAuth(app);
  app.use(express.json());
  const cleanup = await mountMCPEndpoints(app, backend);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试端口不可用');
  const client = new Client({ name: 'repo-knowledge-test', version: '1' });
  cleanups.push(async () => {
    await client.close();
    await cleanup();
    server.close();
    server.closeAllConnections();
  });
  const requestHeaders = {
    ...headers,
    ...(auth ? { Authorization: `Bearer ${token}` } : {}),
  };
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/api/mcp`), {
      requestInit: { headers: requestHeaders },
    }),
  );
  return client;
}

function publish(key: string, value: unknown, expected_version = 0) {
  const content = JSON.stringify(value);
  return {
    key,
    content,
    expected_version,
    repository,
    confirmed_sha256: createHash('sha256').update(content).digest('hex'),
  };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: { repo: 'app', ...args } });
  const text = (result.content as { text: string }[])[0].text;
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'repo-knowledge-'));
  vi.stubEnv('GITNEXUS_HOME', home);
  vi.stubEnv('GITNEXUS_MCP_READ_ONLY', '0');
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('远端 GitNexus 仓库知识', () => {
  it('同远端不同检出共享三类资料，重启可读，不把内容塞进清单', async () => {
    const first = await connect();
    const listed = (await first.listTools()).tools;
    expect(listed.map((tool) => tool.name)).toEqual(expect.arrayContaining([READ, WRITE]));
    for (const name of [READ, WRITE]) {
      const tool = listed.find((item) => item.name === name);
      expect(tool?.inputSchema.required ?? []).toContain('repo');
    }
    const data = {
      glossary,
      'graph/order': graph,
      'verification/verify-shop': map,
      'verification/verify-admin': map,
    };
    for (const [key, value] of Object.entries(data)) {
      expect(await call(first, WRITE, publish(key, value))).toMatchObject({ key, version: 1 });
    }
    await cleanups.pop()!();
    const second = await connect();
    const manifest = await call(second, READ, { repo: 'dev-app' });
    expect(manifest.repository).toBe(repository);
    expect(manifest.items).toHaveLength(4);
    for (const item of manifest.items) {
      expect(item).not.toHaveProperty('content');
      const result = await call(second, READ, { repo: 'dev-app', key: item.key });
      expect(JSON.parse(result.content)).toEqual(data[item.key as keyof typeof data]);
      expect(result.sha256).toBe(item.sha256);
    }
    expect((await call(second, READ, { repo: 'other' })).items).toEqual([]);
    await expect(
      call(second, WRITE, { ...publish('glossary', glossary), repo: 'other' }),
    ).rejects.toThrow('origin 远端身份不一致');
  });

  it('同一基线只有一个写入者成功，重复提交相同内容不升版', async () => {
    const client = await connect();
    const base = publish('glossary', glossary);
    await call(client, WRITE, base);
    expect((await call(client, WRITE, base)).version).toBe(1);
    const writes = ['甲', '乙'].map((text) => publish('glossary', { 'GLOSSARY.md': text }, 1));
    const results = await Promise.allSettled(writes.map((args) => call(client, WRITE, args)));
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((item) => item.status === 'rejected')?.reason.message).toContain('版本冲突');
    expect((await call(client, READ, { key: 'glossary' })).version).toBe(2);
  });

  it('多上下文词表仅接受映射引用的文档', async () => {
    const client = await connect();
    const files = {
      'GLOSSARY-MAP.md': '[订单](./orders/GLOSSARY.md)',
      'orders/GLOSSARY.md': '订单',
    };
    expect((await call(client, WRITE, publish('glossary', files))).version).toBe(1);
    await expect(
      call(client, WRITE, publish('glossary', { ...files, 'other.md': '错' }, 1)),
    ).rejects.toThrow('映射未引用');
  });

  it('拒绝越界、缺失引用、任务证据、未经确认和不明仓库', async () => {
    const client = await connect();
    const valid = publish('glossary', glossary);
    const cases: [Record<string, unknown>, string][] = [
      [{ ...valid, confirmed_sha256: '' }, 'confirmed_sha256'],
      [{ ...valid, expected_version: -1 }, 'expected_version'],
      [{ ...valid, repo: 'local' }, 'origin 远端地址'],
      [{ ...valid, repo: '' }, 'repo 不能为空字符串'],
      [{ ...valid, repo: '@group' }, '仓库未找到'],
      [{ ...valid, branch: 'main' }, '不支持的参数'],
      [publish('../x', glossary), '知识单元键只支持'],
      [publish('glossary', { 'GLOSSARY-MAP.md': '[缺](x/GLOSSARY.md)' }), '词表映射引用的文档缺失'],
      [
        publish('glossary', {
          'GLOSSARY-MAP.md': '[订单](./orders/GLOSSARY.md)',
          'orders/GLOSSARY.md': '订单',
          'orders/C:evil.md': 'x',
        }),
        'Windows 不兼容',
      ],
      [publish('verification/verify-app', { ...map, 'approval.json': 'x' }), '验证图谱只接受'],
      [
        publish('verification/verify-app', {
          ...map,
          'features/README.md': '[x](../x.md)',
        }),
        'features/README.md 只接受',
      ],
      [
        publish('verification/verify-app', { ...map, 'features/CON.md': '# 保留名' }),
        'Windows 不兼容',
      ],
      [publish('graph/order', { ...graph, coverage: [] }), '边未覆盖'],
      [publish('graph/order', { ...graph, evidence: [] }), '引用的证据不存在'],
      [
        publish('graph/order', {
          ...graph,
          file_fingerprints: [{ path: '../out', sha256: 'a'.repeat(64) }],
        }),
        'Windows 不兼容',
      ],
      [
        publish('graph/order', {
          ...graph,
          file_fingerprints: [
            { path: 'src/a.ts', sha256: 'a'.repeat(64) },
            { path: 'src/a.ts', sha256: 'b'.repeat(64) },
          ],
        }),
        '文件指纹路径重复',
      ],
      [
        publish('graph/order', {
          ...graph,
          file_fingerprints: [{ path: 'src/CON.ts', sha256: 'a'.repeat(64) }],
        }),
        'Windows 不兼容',
      ],
    ];
    for (const [args, message] of cases) {
      await expect(call(client, WRITE, args)).rejects.toThrow(message);
    }
    expect((await call(client, READ)).items).toEqual([]);
  });

  it('未鉴权不发布；只读可拉取不可写，仓库范围对读写同时生效', async () => {
    const anonymous = await connect(false);
    expect((await anonymous.listTools()).tools.map((t) => t.name)).not.toContain(READ);
    await expect(call(anonymous, READ)).rejects.toThrow('未启用');
    await expect(call(anonymous, WRITE, publish('glossary', glossary))).rejects.toThrow('未启用');
    const scoped = await connect(true, { projects: 'app' });
    await expect(call(scoped, READ, { repo: 'other' })).rejects.toThrow('not available');
    await expect(
      call(scoped, WRITE, {
        ...publish('glossary', glossary),
        repo: 'other',
        repository: 'git.example.org/another/app',
      }),
    ).rejects.toThrow('not available');
    vi.stubEnv('GITNEXUS_MCP_READ_ONLY', '1');
    const reader = await connect();
    const names = (await reader.listTools()).tools.map((t) => t.name);
    expect(names).toContain(READ);
    expect(names).not.toContain(WRITE);
    expect((await call(reader, READ)).items).toEqual([]);
    await expect(call(reader, WRITE, publish('glossary', glossary))).rejects.toThrow();
    expect(backend.callTool).not.toHaveBeenCalled();
  });

  it('环境变量存在但未安装鉴权中间件时不开放知识工具', async () => {
    const misconfigured = await connect(true, {}, { installAuth: false });
    const names = (await misconfigured.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain(READ);
    expect(names).not.toContain(WRITE);
    await expect(call(misconfigured, READ)).rejects.toThrow('未启用');
  });
});
