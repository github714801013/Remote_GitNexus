/**
 * Kotlin @FeignClient 服务名提取与契约元数据测试（Java 夹具按仓库规则位于 compiler conformance）。
 * 覆盖 value/name/位置参数、常量折叠、占位符/冲突缺失、path 仅作前缀、
 * @RequestLine 携带服务名、非 Feign 客户端不强加服务名。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpRouteExtractor } from '../../../src/core/group/extractors/http-route-extractor.js';
import type { ExtractedContract, RepoHandle } from '../../../src/core/group/types.js';

let tmpDir: string;
let counter = 0;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-feign-name-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const extractor = new HttpRouteExtractor();

function makeRepo(repoPath: string, name = 'test-repo'): RepoHandle {
  return {
    id: name,
    name,
    path: name,
    repoPath,
    storagePath: path.join(repoPath, '.gitnexus'),
  };
}

async function extractFiles(files: Record<string, string>): Promise<ExtractedContract[]> {
  const dir = path.join(tmpDir, `case-${++counter}`);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return extractor.extract(null, dir, makeRepo(dir));
}

describe('Kotlin Feign 服务名提取', () => {
  const KT_IMPORTS = `package com.example
import org.springframework.cloud.openfeign.FeignClient
import org.springframework.web.bind.annotation.GetMapping
import feign.RequestLine
`;

  it('读取 value/name/位置参数并规范化，path 仅作为前缀', async () => {
    const contracts = await extractFiles({
      'src/main/kotlin/Clients.kt': `${KT_IMPORTS}
@FeignClient(value = "oa-org-service", path = "/api")
interface ValueClient {
    @GetMapping("/orders")
    fun list(): String
}

@FeignClient(name = "inventory_service")
interface NameClient {
    @GetMapping("/items")
    fun list(): String
}

@FeignClient("positional-service")
interface PositionalClient {
    @GetMapping("/pos")
    fun get(): String
}
`,
    });
    const consumers = contracts.filter((c) => c.role === 'consumer');

    const valueClient = consumers.find((c) => c.contractId === 'http::GET::/api/orders');
    expect(valueClient).toBeDefined();
    expect(valueClient!.meta).toMatchObject({
      method: 'GET',
      path: '/api/orders',
      framework: 'openfeign',
      serviceName: 'OA-ORG-SERVICE',
      serviceNameSource: 'feign',
    });
    expect(typeof valueClient!.meta.extractionStrategy).toBe('string');
    expect(consumers.find((c) => c.contractId === 'http::GET::/items')?.meta.serviceName).toBe(
      'INVENTORY-SERVICE',
    );
    const positional = consumers.find((c) => c.contractId === 'http::GET::/pos');
    expect(positional).toBeDefined();
    expect(positional!.meta.serviceName).toBe('POSITIONAL-SERVICE');
    expect(consumers.find((c) => c.contractId === 'http::GET::/positional-service/pos')).toBeUndefined();
  });

  it('支持 Kotlin 常量折叠解析服务名', async () => {
    const contracts = await extractFiles({
      'src/main/kotlin/ServiceNames.kt': `package com.example
object ServiceNames {
    const val ORDER = "kotlin-const-service"
}
`,
      'src/main/kotlin/ConstClient.kt': `${KT_IMPORTS}
@FeignClient(name = ServiceNames.ORDER, path = "/api")
interface ConstClient {
    @GetMapping("/const")
    fun get(): String
}
`,
    });
    const consumer = contracts
      .filter((c) => c.role === 'consumer')
      .find((c) => c.contractId === 'http::GET::/api/const');
    expect(consumer).toBeDefined();
    expect(consumer!.meta.serviceName).toBe('KOTLIN-CONST-SERVICE');
    expect(consumer!.meta.serviceNameSource).toBe('feign');
  });

  it('占位符/插值与冲突服务名缺失，但路由与 path 前缀仍保留', async () => {
    const contracts = await extractFiles({
      'src/main/kotlin/Clients.kt': `${KT_IMPORTS}
@FeignClient(name = "\${feign.name}", path = "/ph")
interface PlaceholderClient {
    @GetMapping("/ping")
    fun ping(): String
}

@FeignClient(value = "svc-a", name = "svc-b", path = "/conflict")
interface ConflictClient {
    @GetMapping("/run")
    fun run(): String
}
`,
    });
    const consumers = contracts.filter((c) => c.role === 'consumer');
    for (const id of ['http::GET::/ph/ping', 'http::GET::/conflict/run']) {
      const consumer = consumers.find((c) => c.contractId === id);
      expect(consumer, id).toBeDefined();
      expect(consumer!.meta.serviceName, id).toBeUndefined();
      expect(consumer!.meta.serviceNameSource, id).toBeUndefined();
    }
  });

  it('@RequestLine 消费者携带 @FeignClient 服务名，普通接口不携带', async () => {
    const contracts = await extractFiles({
      'src/main/kotlin/Clients.kt': `${KT_IMPORTS}
@FeignClient(name = "rl-service", path = "/api")
interface RequestLineClient {
    @RequestLine("GET /items")
    fun items(): String
}

interface PlainClient {
    @RequestLine("GET /plain")
    fun plain(): String
}
`,
    });
    const consumers = contracts.filter((c) => c.role === 'consumer');
    const rl = consumers.find((c) => c.contractId === 'http::GET::/api/items');
    expect(rl).toBeDefined();
    expect(rl!.meta.serviceName).toBe('RL-SERVICE');
    expect(rl!.meta.serviceNameSource).toBe('feign');
    const plain = consumers.find((c) => c.contractId === 'http::GET::/plain');
    expect(plain).toBeDefined();
    expect(plain!.meta.serviceName).toBeUndefined();
  });

  it('Spring HTTP Interface 与 WebClient 不强加服务名', async () => {
    const contracts = await extractFiles({
      'src/main/kotlin/Clients.kt': `package com.example
import org.springframework.web.service.annotation.HttpExchange
import org.springframework.web.service.annotation.GetExchange
import org.springframework.web.reactive.function.client.WebClient

@HttpExchange("/api")
interface PricingApi {
    @GetExchange("/prices")
    fun prices(): String
}

class Caller(private val webClient: WebClient) {
    fun call() {
        webClient.get().uri("/api/web").retrieve().bodyToMono(String::class.java)
    }
}
`,
    });
    const consumers = contracts.filter((c) => c.role === 'consumer');
    const exchange = consumers.find((c) => c.contractId === 'http::GET::/api/prices');
    expect(exchange).toBeDefined();
    expect(exchange!.meta.serviceName).toBeUndefined();
    expect(exchange!.meta.serviceNameSource).toBeUndefined();
    const web = consumers.find((c) => c.contractId === 'http::GET::/api/web');
    expect(web).toBeDefined();
    expect(web!.meta.serviceName).toBeUndefined();
  });
});
