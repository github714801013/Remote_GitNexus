/**
 * 跨仓服务发现与链接集成测试（ticket 04）。
 * 使用临时源码仓库驱动真实 HTTP 提取、匹配、同步、bridge v2 写读与 group_contracts。
 * 依赖 LadybugDB 原生模块，因此注册在 vitest.config.ts 的 LBUG_DB_TESTS 串行列表。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { HttpRouteExtractor } from '../../../src/core/group/extractors/http-route-extractor.js';
import { parseGroupConfig } from '../../../src/core/group/config-parser.js';
import { syncGroup } from '../../../src/core/group/sync.js';
import { GroupService, type GroupToolPort } from '../../../src/core/group/service.js';
import { BRIDGE_SCHEMA_VERSION } from '../../../src/core/group/bridge-schema.js';
import { openBridgeDbReadOnly } from '../../../src/core/group/bridge-db.js';
import type { StoredContract, RepoHandle } from '../../../src/core/group/types.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-group-discovery-int-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const extractor = new HttpRouteExtractor();

function write(root: string, rel: string, content: string): string {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function makeRepo(repoPath: string, name: string): RepoHandle {
  return {
    id: name,
    name,
    path: name,
    repoPath,
    storagePath: path.join(repoPath, '.gitnexus'),
  };
}

const tsxLoaderUrl = (): string =>
  pathToFileURL(path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

function groupYaml(repos: Record<string, string>, matching = ''): string {
  const repoLines = Object.entries(repos)
    .map(([member, reg]) => `  ${member}: ${reg}`)
    .join('\n');
  return `version: 1
name: svcgroup
description: ""
repos:
${repoLines}
links: []
packages: {}
detect:
  http: true
  graphql: false
  grpc: false
  thrift: false
  topics: false
  includes: false
  workspace_deps: false
${matching}`;
}

const noopPort: GroupToolPort = {
  resolveRepo: vi.fn(async () => null),
  impact: vi.fn(async () => ({ symbols: [] })),
  query: vi.fn(async () => ({ processes: [] })),
  impactByUid: vi.fn(async () => null),
  context: vi.fn(async () => ({ status: 'not_found' as const })),
};

describe('group service discovery end-to-end', () => {
  it('提供方配置 spring.application.name，Feign 消费者携带服务名并生成服务级链接与摘要', async () => {
    const providerDir = path.join(tmpDir, 'provider');
    write(
      providerDir,
      'src/main/resources/application.yml',
      'spring:\n  application:\n    name: oa_org_service\n',
    );
    write(
      providerDir,
      'src/main/kotlin/com/example/OrdersController.kt',
      `package com.example
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RestController

@RestController
class OrdersController {
    @GetMapping("/api/orders/{id}")
    fun get(): String = ""
}
`,
    );

    const consumerDir = path.join(tmpDir, 'consumer');
    write(
      consumerDir,
      'src/main/kotlin/com/example/OrdersClient.kt',
      `package com.example
import org.springframework.cloud.openfeign.FeignClient
import org.springframework.web.bind.annotation.GetMapping

@FeignClient(name = "OA-ORG-SERVICE")
interface OrdersClient {
    @GetMapping("/api/orders/{id}")
    fun get(): String
}
`,
    );

    const providerContracts = await extractor.extract(
      null,
      providerDir,
      makeRepo(providerDir, 'provider'),
    );
    const provider = providerContracts.find((c) => c.role === 'provider');
    expect(provider).toBeDefined();
    expect(provider!.meta.serviceName).toBe('OA-ORG-SERVICE');
    expect(provider!.meta.serviceNameSource).toBe('spring.application.name');

    const consumerContracts = await extractor.extract(
      null,
      consumerDir,
      makeRepo(consumerDir, 'consumer'),
    );
    const consumer = consumerContracts.find((c) => c.role === 'consumer');
    expect(consumer).toBeDefined();
    expect(consumer!.meta.serviceName).toBe('OA-ORG-SERVICE');
    expect(consumer!.meta.serviceNameSource).toBe('feign');

    const config = parseGroupConfig(
      groupYaml({ 'app/provider': 'provider', 'app/consumer': 'consumer' }),
    );
    const result = await syncGroup(config, {
      extractorOverride: async () => [
        ...providerContracts.map((c) => ({ ...c, repo: 'app/provider' })),
        ...consumerContracts.map((c) => ({ ...c, repo: 'app/consumer' })),
      ],
      skipWrite: true,
    });

    expect(result.crossLinks).toHaveLength(1);
    expect(result.crossLinks[0].serviceName).toBe('OA-ORG-SERVICE');
    expect(result.services).toBeDefined();
    expect(result.services).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          serviceName: 'OA-ORG-SERVICE',
          repo: 'app/provider',
          source: 'spring.application.name',
        }),
      ]),
    );
  });

  it('服务名不同不建链，缺失服务名的旧契约仍按路径建链', async () => {
    const config = parseGroupConfig(
      groupYaml({ 'app/provider': 'provider', 'app/consumer': 'consumer' }),
    );
    const provider: StoredContract = {
      contractId: 'http::GET::/api/orders',
      type: 'http',
      role: 'provider',
      symbolUid: 'uid-provider',
      symbolRef: { filePath: 'Controller.java', name: 'get' },
      symbolName: 'get',
      confidence: 0.8,
      meta: { method: 'GET', path: '/api/orders', serviceName: 'ORDER-SERVICE' },
      repo: 'app/provider',
    };
    const wrongConsumer: StoredContract = {
      ...provider,
      role: 'consumer',
      symbolUid: 'uid-consumer',
      symbolRef: { filePath: 'Client.java', name: 'call' },
      meta: { ...provider.meta, serviceName: 'BILLING-SERVICE' },
      repo: 'app/consumer',
    };

    const mismatched = await syncGroup(config, {
      extractorOverride: async () => [provider, wrongConsumer],
      skipWrite: true,
    });
    expect(mismatched.crossLinks).toEqual([]);

    const legacyConsumer: StoredContract = {
      ...wrongConsumer,
      meta: { method: 'GET', path: '/api/orders' },
    };
    const legacy = await syncGroup(config, {
      extractorOverride: async () => [provider, legacyConsumer],
      skipWrite: true,
    });
    expect(legacy.crossLinks).toHaveLength(1);
    expect(legacy.crossLinks[0].serviceName).toBe('ORDER-SERVICE');
  });

  it('无配置时按服务边界与仓库名回退并记录来源', async () => {
    const repoDir = path.join(tmpDir, 'mono');
    write(repoDir, 'billing-service/pom.xml', '<project/>');
    write(repoDir, 'billing-service/build.gradle', '');
    write(repoDir, 'billing-service/Dockerfile', 'FROM scratch');
    write(
      repoDir,
      'billing-service/src/main/kotlin/com/example/BillingController.kt',
      `package com.example
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RestController

@RestController
class BillingController {
    @GetMapping("/api/billing/pay")
    fun pay(): String = ""
}
`,
    );
    const contracts = await extractor.extract(null, repoDir, makeRepo(repoDir, 'legacy_repo'));
    const provider = contracts.find((c) => c.role === 'provider');
    expect(provider).toBeDefined();
    expect(provider!.meta.serviceName).toBe('BILLING-SERVICE');
    expect(provider!.meta.serviceNameSource).toBe('module');
  });

  it('sync 将服务摘要写入契约注册表，group_contracts 在有服务节点时附加返回，旧 JSON 仍可读', async () => {
    const home = path.join(tmpDir, 'home');
    vi.stubEnv('GITNEXUS_HOME', home);
    const groupName = 'svcgroup';
    const groupDir = path.join(home, 'groups', groupName);
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      path.join(groupDir, 'group.yaml'),
      groupYaml({ 'app/backend': 'backend', 'app/frontend': 'frontend' }),
      'utf8',
    );

    const provider: StoredContract = {
      contractId: 'http::GET::/api/users',
      type: 'http',
      role: 'provider',
      symbolUid: 'uid-provider',
      symbolRef: { filePath: 'UsersController.java', name: 'list' },
      symbolName: 'list',
      confidence: 0.8,
      meta: { method: 'GET', path: '/api/users', serviceName: 'user-service' },
      repo: 'app/backend',
      service: 'users',
    };
    const consumer: StoredContract = {
      ...provider,
      role: 'consumer',
      symbolUid: 'uid-consumer',
      symbolRef: { filePath: 'UsersClient.java', name: 'fetchUsers' },
      meta: { method: 'GET', path: '/api/users', serviceName: 'USER-SERVICE', serviceNameSource: 'feign' },
      repo: 'app/frontend',
      service: undefined,
    };
    const config = parseGroupConfig(
      fs.readFileSync(path.join(groupDir, 'group.yaml'), 'utf8'),
    );
    const result = await syncGroup(config, {
      extractorOverride: async () => [provider, consumer],
      groupDir,
    });
    expect(result.registryOutcome).toBe('written');
    expect(result.services).toEqual(
      expect.arrayContaining([expect.objectContaining({ serviceName: 'USER-SERVICE' })]),
    );

    const registry = JSON.parse(fs.readFileSync(path.join(groupDir, 'contracts.json'), 'utf8'));
    expect(registry.services).toEqual(
      expect.arrayContaining([expect.objectContaining({ serviceName: 'USER-SERVICE' })]),
    );

    const service = new GroupService(noopPort);
    const listed = (await service.groupContracts({ name: groupName })) as Record<string, unknown>;
    expect(listed.services).toEqual(
      expect.arrayContaining([expect.objectContaining({ serviceName: 'USER-SERVICE' })]),
    );

    // 旧 JSON 没有 services/serviceName 字段也可正常读取，不凭空输出 services 键
    const legacyRegistry = {
      version: 1,
      generatedAt: '2026-01-01T00:00:00.000Z',
      repoSnapshots: {},
      missingRepos: [],
      contracts: [
        {
          ...provider,
          meta: { method: 'GET', path: '/api/users' },
        },
      ],
      crossLinks: [
        {
          from: {
            repo: 'app/frontend',
            symbolUid: 'uid-consumer',
            symbolRef: { filePath: 'UsersClient.java', name: 'fetchUsers' },
          },
          to: {
            repo: 'app/backend',
            symbolUid: 'uid-provider',
            symbolRef: { filePath: 'UsersController.java', name: 'list' },
          },
          type: 'http',
          contractId: 'http::GET::/api/users',
          matchType: 'exact',
          confidence: 1,
        },
      ],
    };
    fs.writeFileSync(
      path.join(groupDir, 'contracts.json'),
      JSON.stringify(legacyRegistry),
      'utf8',
    );
    const legacyListed = (await service.groupContracts({ name: groupName })) as Record<
      string,
      unknown
    >;
    expect(legacyListed).not.toHaveProperty('error');
    expect(legacyListed).not.toHaveProperty('services');
    expect((legacyListed.contracts as unknown[]).length).toBe(1);
  });

  it('bridge v2 持久化 serviceName 并支持跨仓读取；旧版本 bridge 被拒绝并由 sync 重建', async () => {
    const groupDir = path.join(tmpDir, 'group');
    fs.mkdirSync(groupDir, { recursive: true });

    // 旧版本 bridge 的版本门控：存在 bridge 文件 + meta.version=1 时读接口直接拒绝。
    fs.writeFileSync(path.join(groupDir, 'bridge.lbug'), 'old-bridge', 'utf8');
    fs.writeFileSync(
      path.join(groupDir, 'meta.json'),
      JSON.stringify({ version: 1, missingRepos: [], unreadableRepos: [] }),
      'utf8',
    );
    await expect(openBridgeDbReadOnly(groupDir)).resolves.toBeNull();

    const provider: StoredContract = {
      contractId: 'http::GET::/api/orders',
      type: 'http',
      role: 'provider',
      symbolUid: 'uid-provider',
      symbolRef: { filePath: 'OrdersController.java', name: 'list' },
      symbolName: 'list',
      confidence: 0.8,
      meta: { method: 'GET', path: '/api/orders', serviceName: 'oa-org-service' },
      repo: 'app/backend',
    };
    const consumer: StoredContract = {
      ...provider,
      role: 'consumer',
      symbolUid: 'uid-consumer',
      symbolRef: { filePath: 'OrdersClient.java', name: 'callOrders' },
      meta: {
        method: 'GET',
        path: '/api/orders',
        serviceName: 'OA-ORG-SERVICE',
        serviceNameSource: 'feign',
      },
      repo: 'app/frontend',
    };
    const config = parseGroupConfig(
      groupYaml({ 'app/backend': 'backend', 'app/frontend': 'frontend' }),
    );
    const result = await syncGroup(config, {
      extractorOverride: async () => [provider, consumer],
      groupDir,
    });
    expect(result.crossLinks).toHaveLength(1);
    expect(result.crossLinks[0].serviceName).toBe('OA-ORG-SERVICE');

    const meta = JSON.parse(fs.readFileSync(path.join(groupDir, 'meta.json'), 'utf8'));
    expect(meta.version).toBe(BRIDGE_SCHEMA_VERSION);
    expect(BRIDGE_SCHEMA_VERSION).toBe(2);

    // 子进程读取避免 Windows 下同进程原生 bridge 关闭后重开失败（见 bridge-db.test.ts）。
    const reader = spawnSync(
      process.execPath,
      [
        '--import',
        tsxLoaderUrl(),
        '--input-type=module',
        '-e',
        `
          const bridge = await import(process.argv[1]);
          const impact = await import(process.argv[2]);
          const handle = await bridge.openBridgeDbReadOnly(process.argv[3]);
          if (!handle) { console.log(JSON.stringify({ error: 'open-null' })); process.exit(2); }
          try {
            const links = await bridge.queryBridge(handle, 'MATCH (a:Contract)-[l:ContractLink]->(b:Contract) RETURN l.serviceName AS serviceName, l.contractId AS contractId');
            const up = await impact.resolveBridgeNeighbors(handle, { localRepo: 'app/backend', uids: ['uid-provider'], direction: 'upstream' });
            const down = await impact.resolveBridgeNeighbors(handle, { localRepo: 'app/frontend', uids: ['uid-consumer'], direction: 'downstream' });
            console.log(JSON.stringify({ links, up, down }));
          } finally {
            await bridge.closeBridgeDb(handle);
          }
        `,
        new URL('../../../src/core/group/bridge-db.ts', import.meta.url).href,
        new URL('../../../src/core/group/cross-impact.ts', import.meta.url).href,
        groupDir,
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    expect(reader.error).toBeUndefined();
    expect(reader.status, reader.stderr).toBe(0);
    const parsed = JSON.parse(reader.stdout) as {
      links: Array<{ serviceName: string; contractId: string }>;
      up: Array<Record<string, unknown>>;
      down: Array<Record<string, unknown>>;
    };
    expect(parsed.links).toEqual([
      { serviceName: 'OA-ORG-SERVICE', contractId: 'http::GET::/api/orders' },
    ]);
    expect(parsed.up[0]?.serviceName).toBe('OA-ORG-SERVICE');
    expect(parsed.down[0]?.serviceName).toBe('OA-ORG-SERVICE');
  }, 60_000);

  it('恶意服务名与仓库路径不注入查询，且不读取仓库外配置', async () => {
    const outsideDir = path.join(tmpDir, 'outside');
    write(outsideDir, 'application.properties', 'spring.application.name=outside-secret\n');
    const repoDir = path.join(tmpDir, 'repo');
    write(
      repoDir,
      'src/main/resources/application.properties',
      'spring.application.name=inside-service\n',
    );
    write(
      repoDir,
      'src/main/kotlin/com/example/C.kt',
      `package com.example
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RestController
@RestController
class C {
    @GetMapping("/api/x")
    fun x(): String = ""
}
`,
    );
    const contracts = await extractor.extract(null, repoDir, makeRepo(repoDir, 'repo'));
    const provider = contracts.find((c) => c.role === 'provider');
    expect(provider!.meta.serviceName).toBe('INSIDE-SERVICE');
    expect(provider!.meta.serviceName).not.toContain('OUTSIDE');

    const maliciousName = "x') MATCH (n) DETACH DELETE n //";
    const maliciousProvider: StoredContract = {
      ...provider!,
      repo: "app/') MATCH (n) DETACH DELETE n //",
      meta: { ...provider!.meta, serviceName: maliciousName },
    };
    const maliciousConsumer: StoredContract = {
      ...maliciousProvider,
      role: 'consumer',
      repo: 'app/consumer',
      symbolUid: 'uid-c',
      symbolRef: { filePath: 'C.java', name: 'call' },
    };
    const groupDir = path.join(tmpDir, 'group-malicious');
    fs.mkdirSync(groupDir, { recursive: true });
    const config = parseGroupConfig(
      groupYaml({
        "app/') MATCH (n) DETACH DELETE n //": 'malicious',
        'app/consumer': 'consumer',
      }),
    );
    const result = await syncGroup(config, {
      extractorOverride: async () => [maliciousProvider, maliciousConsumer],
      groupDir,
    });
    expect(result.crossLinks).toHaveLength(1);
    expect(result.crossLinks[0].serviceName).toBe(
      "X')-MATCH-(N)-DETACH-DELETE-N-//",
    );
    // bridge 写入参数化后仍可读回原值，未被当作 Cypher 执行
    expect(result.warnings).toEqual([]);
    expect(result.registryOutcome).toBe('written');
  }, 30_000);
});
