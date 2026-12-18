import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { extractHttpContracts } from '../http-consumer-fixture.js';

const IMPORTS = `package com.example;
import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.GetMapping;
import feign.RequestLine;
`;

describe('Java @FeignClient service name metadata', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-java-feign-service-name-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const write = (rel: string, content: string): void => {
    const full = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  };

  it('reads value/name/positional service names, folds constants, keeps path as prefix', async () => {
    write(
      'src/main/java/com/example/ValueClient.java',
      `${IMPORTS}
@FeignClient(value = "oa_org_service", path = "/api")
interface ValueClient {
  @GetMapping("/orders")
  String list();
}
`,
    );
    write(
      'src/main/java/com/example/NameClient.java',
      `${IMPORTS}
@FeignClient(name = "inventory-service")
interface NameClient {
  @GetMapping("/items")
  String list();
}
`,
    );
    write(
      'src/main/java/com/example/PositionalClient.java',
      `${IMPORTS}
@FeignClient("positional-service")
interface PositionalClient {
  @GetMapping("/pos")
  String get();
}
`,
    );
    write(
      'src/main/java/com/example/ServiceNames.java',
      `package com.example;
final class ServiceNames {
  static final String ORDER = "const-service";
}
`,
    );
    write(
      'src/main/java/com/example/ConstClient.java',
      `${IMPORTS}
import com.example.ServiceNames;
@FeignClient(name = ServiceNames.ORDER, path = "/api")
interface ConstClient {
  @GetMapping("/const")
  String get();
}
`,
    );

    const contracts = await extractHttpContracts(tmpDir);
    const consumers = contracts.filter((contract) => contract.role === 'consumer');
    const byId = (id: string) => consumers.find((contract) => contract.contractId === id);

    assert.partialDeepStrictEqual(byId('http::GET::/api/orders'), {
      meta: {
        path: '/api/orders',
        framework: 'openfeign',
        serviceName: 'OA-ORG-SERVICE',
        serviceNameSource: 'feign',
      },
    });
    assert.equal(byId('http::GET::/items')?.meta.serviceName, 'INVENTORY-SERVICE');
    assert.equal(byId('http::GET::/pos')?.meta.serviceName, 'POSITIONAL-SERVICE');
    assert.equal(byId('http::GET::/positional-service/pos'), undefined);
    assert.equal(byId('http::GET::/api/const')?.meta.serviceName, 'CONST-SERVICE');
    assert.equal(byId('http::GET::/api/const')?.meta.serviceNameSource, 'feign');
  });

  it('omits placeholders and conflicting values but still emits routes', async () => {
    write(
      'src/main/java/com/example/Clients.java',
      `${IMPORTS}
@FeignClient(name = "\${feign.name}", path = "/ph")
interface PlaceholderClient {
  @GetMapping("/ping")
  String ping();
}

@FeignClient(value = "svc-a", name = "svc-b", path = "/conflict")
interface ConflictClient {
  @GetMapping("/run")
  String run();
}

@FeignClient(name = "#{feign.name}", path = "/spel")
interface SpelClient {
  @GetMapping("/run")
  String run();
}
`,
    );

    const contracts = await extractHttpContracts(tmpDir);
    const consumers = contracts.filter((contract) => contract.role === 'consumer');
    for (const id of ['http::GET::/ph/ping', 'http::GET::/conflict/run', 'http::GET::/spel/run']) {
      const consumer = consumers.find((contract) => contract.contractId === id);
      assert.ok(consumer, id);
      assert.equal(consumer.meta.serviceName, undefined, id);
      assert.equal(consumer.meta.serviceNameSource, undefined, id);
    }
  });

  it('carries the FeignClient service name onto @RequestLine consumers', async () => {
    write(
      'src/main/java/com/example/RequestLineClient.java',
      `${IMPORTS}
@FeignClient(value = "rl-service", path = "/api")
interface RequestLineClient {
  @RequestLine("GET /items")
  String items();
}
`,
    );
    write(
      'src/main/java/com/example/PlainClient.java',
      `package com.example;
import feign.RequestLine;
interface PlainClient {
  @RequestLine("GET /plain")
  String plain();
}
`,
    );

    const contracts = await extractHttpContracts(tmpDir);
    const consumers = contracts.filter((contract) => contract.role === 'consumer');
    const rl = consumers.find((contract) => contract.contractId === 'http::GET::/api/items');
    assert.equal(rl?.meta.serviceName, 'RL-SERVICE');
    assert.equal(rl?.meta.serviceNameSource, 'feign');
    const plain = consumers.find((contract) => contract.contractId === 'http::GET::/plain');
    assert.equal(plain?.meta.serviceName, undefined);
  });

  it('does not assign service names to Spring HTTP Interface or RestTemplate consumers', async () => {
    write(
      'src/main/java/com/example/ExchangeClient.java',
      `package com.example;
import org.springframework.web.service.annotation.HttpExchange;
import org.springframework.web.service.annotation.GetExchange;
@HttpExchange("/api")
interface ExchangeClient {
  @GetExchange("/prices")
  String prices();
}
`,
    );
    write(
      'src/main/java/com/example/RestCaller.java',
      `package com.example;
import org.springframework.web.client.RestTemplate;
class RestCaller {
  void call(RestTemplate restTemplate) {
    restTemplate.getForObject("/api/rest", String.class);
  }
}
`,
    );

    const contracts = await extractHttpContracts(tmpDir);
    const consumers = contracts.filter((contract) => contract.role === 'consumer');
    for (const id of ['http::GET::/api/prices', 'http::GET::/api/rest']) {
      const consumer = consumers.find((contract) => contract.contractId === id);
      assert.ok(consumer, id);
      assert.equal(consumer.meta.serviceName, undefined, id);
      assert.equal(consumer.meta.serviceNameSource, undefined, id);
    }
  });
});
