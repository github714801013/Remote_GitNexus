/**
 * 静态服务发现、服务名匹配与过滤的单元测试。
 * 对应 ticket 04：不访问任何网络/注册中心，只读取临时仓库中的静态配置与契约。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeServiceName,
  extractSpringApplicationNames,
  resolveProviderServiceName,
  collectServiceNodes,
} from '../../../src/core/group/service-discovery.js';
import { parseGroupConfig } from '../../../src/core/group/config-parser.js';
import {
  runExactMatch,
  runWildcardMatch,
  buildProviderIndex,
  buildNoisyContractFilter,
  DEFAULT_NOISY_HTTP_PATHS,
  AUTO_GROUP_MATCHING_DEFAULTS,
} from '../../../src/core/group/matching.js';
import type { ServiceBoundary } from '../../../src/core/group/service-boundary-detector.js';
import type { StoredContract, MatchingConfig } from '../../../src/core/group/types.js';
import { makeContract, makeWildcardPair } from './fixtures.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-service-discovery-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const write = (rel: string, content: string): void => {
  const full = path.join(tmpDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
};

describe('normalizeServiceName', () => {
  it('统一空白、下划线与连字符并转大写', () => {
    expect(normalizeServiceName('OA-ORG-SERVICE')).toBe('OA-ORG-SERVICE');
    expect(normalizeServiceName('oa-org-service')).toBe('OA-ORG-SERVICE');
    expect(normalizeServiceName('OA_ORG_SERVICE')).toBe('OA-ORG-SERVICE');
    expect(normalizeServiceName('  oa   org__service -- ')).toBe('OA-ORG-SERVICE');
    expect(normalizeServiceName('--oa--org_service--')).toBe('OA-ORG-SERVICE');
  });

  it('空值、空白与非字符串返回 undefined', () => {
    expect(normalizeServiceName('')).toBeUndefined();
    expect(normalizeServiceName('   ')).toBeUndefined();
    expect(normalizeServiceName('---___   ')).toBeUndefined();
    expect(normalizeServiceName(undefined as unknown as string)).toBeUndefined();
    expect(normalizeServiceName(null as unknown as string)).toBeUndefined();
    expect(normalizeServiceName(123 as unknown as string)).toBeUndefined();
  });
});

describe('extractSpringApplicationNames', () => {
  it('解析 properties、yml、yaml、bootstrap 与 src/main/resources 配置', () => {
    write('application.properties', 'spring.application.name=OA_ORG_SERVICE\n');
    write(
      'orders/src/main/resources/application.yml',
      'spring:\n  application:\n    name: order-service\n',
    );
    write(
      'orders/sub/src/main/resources/application.yaml',
      'spring.application.name: nested_service\n',
    );
    write(
      'billing/src/main/resources/bootstrap.properties',
      'spring.application.name = billing-service\n',
    );

    const names = extractSpringApplicationNames(tmpDir);
    expect(names.get('')).toBe('OA_ORG_SERVICE');
    expect(names.get('orders')).toBe('order-service');
    expect(names.get('orders/sub')).toBe('nested_service');
    expect(names.get('billing')).toBe('billing-service');
  });

  it('只接受可静态确定的字符串，占位符、非字符串与损坏 YAML 均未解析', () => {
    write(
      'a/src/main/resources/application.properties',
      'spring.application.name=${SERVICE_NAME:fallback}\n',
    );
    write(
      'b/src/main/resources/application.yml',
      'spring:\n  application:\n    name: "#{spel.name}"\n',
    );
    write(
      'c/src/main/resources/application.yml',
      'spring:\n  application:\n    name: 123\n',
    );
    write('d/src/main/resources/application.yaml', 'spring: [unclosed\n');
    write('e/src/main/resources/application.properties', 'spring.application.name=@maven@name@\n');
    write('f/src/main/resources/application.properties', 'spring.application.name=valid-service\n');

    const names = extractSpringApplicationNames(tmpDir);
    expect(names.has('a')).toBe(false);
    expect(names.has('b')).toBe(false);
    expect(names.has('c')).toBe(false);
    expect(names.has('d')).toBe(false);
    expect(names.has('e')).toBe(false);
    expect(names.get('f')).toBe('valid-service');
  });

  it('同一模块多个配置文件时 properties 优先于 yml/yaml 与 bootstrap', () => {
    write('mod/src/main/resources/application.yml', 'spring.application.name: from-yml\n');
    write('mod/src/main/resources/application.properties', 'spring.application.name=from-props\n');
    write('mod/src/main/resources/bootstrap.yml', 'spring.application.name: from-bootstrap\n');
    write('boot/src/main/resources/bootstrap.properties', 'spring.application.name=boot-props\n');
    write('boot/src/main/resources/application.yml', 'spring.application.name: boot-app\n');

    const names = extractSpringApplicationNames(tmpDir);
    expect(names.get('mod')).toBe('from-props');
    expect(names.get('boot')).toBe('boot-props');
  });

  it('扁平键与嵌套键冲突、多文档冲突时未解析；多文档一致或扁平键可解析', () => {
    write(
      'conflict-flat/src/main/resources/application.yml',
      'spring.application.name: flat\nspring:\n  application:\n    name: nested\n',
    );
    write(
      'conflict-doc/src/main/resources/application.yml',
      'spring:\n  application:\n    name: first\n---\nspring:\n  application:\n    name: second\n',
    );
    write(
      'same-doc/src/main/resources/application.yml',
      'spring.application.name: same\n---\nspring:\n  application:\n    name: same\n',
    );
    write('flat/src/main/resources/application.yml', 'spring.application.name: flat-ok\n');

    const names = extractSpringApplicationNames(tmpDir);
    expect(names.has('conflict-flat')).toBe(false);
    expect(names.has('conflict-doc')).toBe(false);
    expect(names.get('same-doc')).toBe('same');
    expect(names.get('flat')).toBe('flat-ok');
  });

  it('按传入文件列表解析，并拒绝越界路径与未经授权的仓库外文件', () => {
    write('svc/src/main/resources/application.properties', 'spring.application.name=inside\n');
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-outside-'));
    const outsideFile = path.join(outsideDir, 'application.properties');
    fs.writeFileSync(outsideFile, 'spring.application.name=outside\n', 'utf8');
    try {
      const names = extractSpringApplicationNames(tmpDir, [
        'svc/src/main/resources/application.properties',
        '../application.properties',
        outsideFile,
      ]);
      expect(names.get('svc')).toBe('inside');
      expect([...names.values()]).not.toContain('outside');
      expect(names.size).toBe(1);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('不扫描 node_modules、target 与 .git 等非源码目录', () => {
    write('node_modules/pkg/src/main/resources/application.properties', 'spring.application.name=ignored\n');
    write('target/classes/application.properties', 'spring.application.name=ignored2\n');
    const names = extractSpringApplicationNames(tmpDir);
    expect(names.size).toBe(0);
  });
});

describe('resolveProviderServiceName', () => {
  const boundary = (
    servicePath: string,
    serviceName: string,
  ): ServiceBoundary => ({
    servicePath,
    serviceName,
    markers: ['pom.xml'],
    confidence: 0.75,
  });

  it('按最长模块根匹配 spring.application.name', () => {
    const names = new Map([
      ['', 'root-svc'],
      ['orders', 'orders-svc'],
      ['orders/sub', 'orders-sub-svc'],
    ]);
    expect(
      resolveProviderServiceName('orders/sub/src/main/java/A.java', 'repo', names, []),
    ).toEqual({ serviceName: 'ORDERS-SUB-SVC', serviceNameSource: 'spring.application.name' });
    expect(resolveProviderServiceName('orders/src/main/java/A.java', 'repo', names, [])).toEqual({
      serviceName: 'ORDERS-SVC',
      serviceNameSource: 'spring.application.name',
    });
    expect(resolveProviderServiceName('other/src/main/java/A.java', 'repo', names, [])).toEqual({
      serviceName: 'ROOT-SVC',
      serviceNameSource: 'spring.application.name',
    });
  });

  it('模块根只匹配目录边界，不把 orders2 当成 orders', () => {
    const names = new Map([['orders', 'orders-svc']]);
    expect(resolveProviderServiceName('orders2/src/A.java', 'my-repo', names, [])).toEqual({
      serviceName: 'MY-REPO',
      serviceNameSource: 'repo',
    });
  });

  it('无配置时按最长服务边界名，再回退仓库名，并记录来源', () => {
    const boundaries = [boundary('services', 'root-module'), boundary('services/orders', 'order_module')];
    expect(
      resolveProviderServiceName('services/orders/src/A.java', 'repo', new Map(), boundaries),
    ).toEqual({ serviceName: 'ORDER-MODULE', serviceNameSource: 'module' });
    expect(
      resolveProviderServiceName('services/other/A.java', 'repo', new Map(), boundaries),
    ).toEqual({ serviceName: 'ROOT-MODULE', serviceNameSource: 'module' });
    expect(
      resolveProviderServiceName('src/A.java', 'my_repo', new Map(), boundaries),
    ).toEqual({ serviceName: 'MY-REPO', serviceNameSource: 'repo' });
  });

  it('无法解析的配置值不产生服务名，继续回退', () => {
    const names = new Map([['svc', '${UNRESOLVED}']]);
    expect(
      resolveProviderServiceName('svc/src/A.java', 'fallback_repo', names, [
        boundary('svc', 'svc-dir'),
      ]),
    ).toEqual({ serviceName: 'SVC-DIR', serviceNameSource: 'module' });
  });
});

describe('collectServiceNodes', () => {
  it('汇总规范化服务名、展示名、仓库、边界与来源并去重', () => {
    const contracts: StoredContract[] = [
      makeContract({
        repo: 'app/backend',
        role: 'provider',
        service: 'module-a',
        meta: {
          serviceName: 'oa_org_service',
          serviceNameSource: 'spring.application.name',
        },
      }),
      makeContract({
        repo: 'app/backend',
        role: 'provider',
        service: 'module-a',
        symbolUid: 'uid-2',
        meta: {
          serviceName: 'OA-ORG-SERVICE',
          serviceNameSource: 'module',
        },
      }),
      makeContract({
        repo: 'app/frontend',
        role: 'consumer',
        meta: { serviceName: 'OA-ORG-SERVICE', serviceNameSource: 'feign' },
      }),
      makeContract({ repo: 'app/backend', role: 'provider', meta: {} }),
    ];

    const nodes = collectServiceNodes(contracts);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      serviceName: 'OA-ORG-SERVICE',
      repo: 'app/backend',
      service: 'module-a',
      source: 'spring.application.name',
    });
    expect(typeof nodes[0].displayName).toBe('string');
    expect(nodes[0].displayName.length).toBeGreaterThan(0);
  });

  it('没有服务名元数据时返回空数组', () => {
    expect(collectServiceNodes([makeContract({ meta: {} })])).toEqual([]);
  });
});

describe('MatchingConfig 解析与校验', () => {
  const base = (matching: string): string => `
version: 1
name: svc
repos:
  app: svc-app
${matching}
`;

  it('默认值为 min_confidence 0、exclude_services []、exclude_repos []，且显式组噪声默认不变', () => {
    const config = parseGroupConfig(base(''));
    expect(config.matching.min_confidence).toBe(0);
    expect(config.matching.exclude_services).toEqual([]);
    expect(config.matching.exclude_repos).toEqual([]);
    expect(config.matching.exclude_links_paths).toEqual([]);
    expect(config.matching.exclude_links_param_only_paths).toBe(false);
  });

  it('接受合法的新字段并保留旧配置键', () => {
    const config = parseGroupConfig(
      base(`matching:
  min_confidence: 0.5
  exclude_services:
    - legacy-service
  exclude_repos:
    - app/legacy
  bm25_threshold: 0.7
  exclude_links_paths: ["/health"]
  exclude_links_param_only_paths: true
`),
    );
    expect(config.matching.min_confidence).toBe(0.5);
    expect(config.matching.exclude_services).toEqual(['legacy-service']);
    expect(config.matching.exclude_repos).toEqual(['app/legacy']);
    expect(config.matching.exclude_links_paths).toEqual(['/health']);
    expect(config.matching.exclude_links_param_only_paths).toBe(true);
    expect((config.matching as unknown as Record<string, unknown>).bm25_threshold).toBe(0.7);
  });

  it('允许 min_confidence 边界值 0 与 1', () => {
    expect(parseGroupConfig(base('matching:\n  min_confidence: 0\n')).matching.min_confidence).toBe(0);
    expect(parseGroupConfig(base('matching:\n  min_confidence: 1\n')).matching.min_confidence).toBe(1);
  });

  it.each([
    ['matching: []', 'matching: []'],
    ['min_confidence 小于 0', 'matching:\n  min_confidence: -0.1'],
    ['min_confidence 大于 1', 'matching:\n  min_confidence: 1.1'],
    ['min_confidence 非数字', 'matching:\n  min_confidence: "0.5"'],
    ['exclude_services 非数组', 'matching:\n  exclude_services: legacy-service'],
    ['exclude_services 含空字符串', 'matching:\n  exclude_services: ["  "]'],
    ['exclude_services 含非字符串', 'matching:\n  exclude_services: [123]'],
    ['exclude_repos 非数组', 'matching:\n  exclude_repos: app/legacy'],
    ['exclude_repos 含空字符串', 'matching:\n  exclude_repos: [""]'],
    ['exclude_repos 含非字符串', 'matching:\n  exclude_repos: [123]'],
  ])('拒绝非法配置：%s', (_label, matching) => {
    expect(() => parseGroupConfig(base(matching))).toThrow();
  });
});

describe('服务级匹配与过滤', () => {
  const withService = (
    id: string,
    role: 'provider' | 'consumer',
    repo: string,
    serviceName?: string,
    confidence = 0.8,
  ): StoredContract =>
    makeContract({
      contractId: id,
      type: 'http',
      role,
      repo,
      symbolUid: `uid-${role}-${repo}-${serviceName ?? 'none'}`,
      symbolRef: { filePath: `src/${repo}.java`, name: `fn-${role}` },
      confidence,
      meta: serviceName === undefined ? {} : { serviceName },
    });

  it('双方都有服务名时要求规范化后相等，链接携带规范化服务名', () => {
    const contracts = [
      withService('http::GET::/api/orders', 'provider', 'backend', 'oa_org_service'),
      withService('http::GET::/api/orders', 'consumer', 'frontend', 'OA-ORG-SERVICE'),
    ];
    const { matched } = runExactMatch(contracts);
    expect(matched).toHaveLength(1);
    expect(matched[0].serviceName).toBe('OA-ORG-SERVICE');
  });

  it('双方服务名不同则不建链', () => {
    const contracts = [
      withService('http::GET::/api/orders', 'provider', 'backend', 'order-service'),
      withService('http::GET::/api/orders', 'consumer', 'frontend', 'billing-service'),
    ];
    const { matched } = runExactMatch(contracts);
    expect(matched).toEqual([]);
  });

  it('任一方缺服务名时保持路径匹配，并取存在的一侧服务名', () => {
    const onlyProvider = runExactMatch([
      withService('http::GET::/api/orders', 'provider', 'backend', 'order-service'),
      withService('http::GET::/api/orders', 'consumer', 'frontend'),
    ]);
    expect(onlyProvider.matched).toHaveLength(1);
    expect(onlyProvider.matched[0].serviceName).toBe('ORDER-SERVICE');

    const onlyConsumer = runExactMatch([
      withService('http::GET::/api/orders', 'provider', 'backend'),
      withService('http::GET::/api/orders', 'consumer', 'frontend', 'billing-service'),
    ]);
    expect(onlyConsumer.matched).toHaveLength(1);
    expect(onlyConsumer.matched[0].serviceName).toBe('BILLING-SERVICE');

    const neither = runExactMatch([
      withService('http::GET::/api/orders', 'provider', 'backend'),
      withService('http::GET::/api/orders', 'consumer', 'frontend'),
    ]);
    expect(neither.matched).toHaveLength(1);
    expect('serviceName' in neither.matched[0]).toBe(false);
  });

  it('同仓库同服务跳过与同仓库不同服务保留的既有语义不变', () => {
    const same = runExactMatch([
      withService('http::GET::/api/orders', 'provider', 'mono', 'order-service'),
      withService('http::GET::/api/orders', 'consumer', 'mono', 'order-service'),
    ]);
    expect(same.matched).toEqual([]);

    const different = runExactMatch([
      {
        ...withService('http::GET::/api/orders', 'provider', 'mono', 'provider-service'),
        service: 'provider-boundary',
      },
      {
        ...withService('http::GET::/api/orders', 'consumer', 'mono', 'provider-service'),
        service: 'consumer-boundary',
      },
    ]);
    expect(different.matched).toHaveLength(1);
  });

  it('min_confidence 过滤低于阈值的任一端契约', () => {
    const lowConsumer = [
      withService('http::GET::/api/orders', 'provider', 'backend', undefined, 0.9),
      withService('http::GET::/api/orders', 'consumer', 'frontend', undefined, 0.4),
    ];
    const config: MatchingConfig = { min_confidence: 0.5 };
    const filtered = runExactMatch(lowConsumer, undefined, config);
    expect(filtered.matched).toEqual([]);
    // 低置信度的消费方被排除，未匹配的提供方仍保留在 unmatched 中。
    expect(filtered.unmatched.map((c) => c.role)).toEqual(['provider']);
    expect(runExactMatch(lowConsumer, undefined, { min_confidence: 0.4 }).matched).toHaveLength(1);
    expect(runExactMatch(lowConsumer).matched).toHaveLength(1);

    const lowProvider = runExactMatch(
      [
        withService('http::GET::/api/orders', 'provider', 'backend', undefined, 0.3),
        withService('http::GET::/api/orders', 'consumer', 'frontend', undefined, 0.9),
      ],
      undefined,
      config,
    );
    expect(lowProvider.matched).toEqual([]);
  });

  it('exclude_services 按规范化服务名命中任一端排除', () => {
    const providerExcluded = [
      withService('http::GET::/api/orders', 'provider', 'backend', 'order_service'),
      withService('http::GET::/api/orders', 'consumer', 'frontend'),
    ];
    expect(
      runExactMatch(providerExcluded, undefined, { exclude_services: ['ORDER-SERVICE'] }).matched,
    ).toEqual([]);

    const consumerExcluded = [
      withService('http::GET::/api/orders', 'provider', 'backend'),
      withService('http::GET::/api/orders', 'consumer', 'frontend', 'oa-org-service'),
    ];
    expect(
      runExactMatch(consumerExcluded, undefined, { exclude_services: ['OA_ORG_SERVICE'] }).matched,
    ).toEqual([]);
  });

  it('exclude_repos 按组内仓库路径命中任一端排除，并规范化尾斜杠', () => {
    const providerRepo = [
      withService('http::GET::/api/orders', 'provider', 'app/legacy', 'order-service'),
      withService('http::GET::/api/orders', 'consumer', 'app/frontend', 'order-service'),
    ];
    expect(
      runExactMatch(providerRepo, undefined, { exclude_repos: ['app/legacy/'] }).matched,
    ).toEqual([]);

    const consumerRepo = [
      withService('http::GET::/api/orders', 'provider', 'app/backend', 'order-service'),
      withService('http::GET::/api/orders', 'consumer', 'app/frontend', 'order-service'),
    ];
    const result = runExactMatch(consumerRepo, undefined, { exclude_repos: ['app/frontend'] });
    expect(result.matched).toEqual([]);
    expect(result.unmatched.map((c) => c.role)).toEqual(['provider']);
  });

  it('wildcard 匹配也执行服务名兼容与过滤', () => {
    const { provider, consumer } = makeWildcardPair();
    const withMeta = (c: StoredContract, serviceName: string): StoredContract => ({
      ...c,
      meta: { ...c.meta, serviceName },
    });

    const compatible = runWildcardMatch(
      [withMeta(provider, 'order_service'), withMeta(consumer, 'ORDER-SERVICE')],
      buildProviderIndex([withMeta(provider, 'order_service')]),
    );
    expect(compatible.matched).toHaveLength(1);
    expect(compatible.matched[0].serviceName).toBe('ORDER-SERVICE');

    const incompatible = runWildcardMatch(
      [withMeta(provider, 'order-service'), withMeta(consumer, 'billing-service')],
      buildProviderIndex([withMeta(provider, 'order-service')]),
    );
    expect(incompatible.matched).toEqual([]);

    const filtered = runWildcardMatch(
      [withMeta(provider, 'order-service'), withMeta(consumer, 'order-service')],
      buildProviderIndex([withMeta(provider, 'order-service')]),
      { exclude_services: ['order-service'] },
    );
    expect(filtered.matched).toEqual([]);
  });

  it('manifest link 的 isAllowedProvider 语义不受服务级匹配影响', () => {
    const manifestConsumer = {
      ...withService('http::GET::/api/orders', 'consumer', 'frontend'),
      meta: { source: 'manifest', providerRepo: 'app/backend' },
    };
    const allowed = withService('http::GET::/api/orders', 'provider', 'app/backend', 'order-service');
    const other = withService('http::GET::/api/orders', 'provider', 'app/other', 'order-service');
    const result = runExactMatch([manifestConsumer, allowed, other]);
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].to.repo).toBe('app/backend');
  });

  it('恶意服务名只参与字符串比较，不会抛错或改变匹配结果', () => {
    const malicious = "bad') MATCH (n) DETACH DELETE n //";
    const contracts = [
      withService('http::GET::/api/orders', 'provider', 'backend', malicious),
      withService('http::GET::/api/orders', 'consumer', 'frontend', malicious),
    ];
    const result = runExactMatch(contracts);
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].serviceName).toBe(normalizeServiceName(malicious));
  });
});

describe('噪声过滤默认值', () => {
  it('导出健康检查路径默认值与自动全局组默认匹配配置', () => {
    expect(DEFAULT_NOISY_HTTP_PATHS).toEqual([
      '/health',
      '/healthz',
      '/ping',
      '/ready',
      '/readiness',
      '/liveness',
      '/actuator/health',
    ]);
    expect(AUTO_GROUP_MATCHING_DEFAULTS.exclude_links_paths).toEqual(
      DEFAULT_NOISY_HTTP_PATHS,
    );
    expect(AUTO_GROUP_MATCHING_DEFAULTS.exclude_links_param_only_paths).toBe(true);

    const noisy = buildNoisyContractFilter(AUTO_GROUP_MATCHING_DEFAULTS);
    expect(noisy('http::GET::/health')).toBe(true);
    expect(noisy('http::GET::/actuator/health')).toBe(true);
    expect(noisy('http::GET::/{param}')).toBe(true);
    expect(noisy('http::GET::/{param}/{param}')).toBe(true);
    expect(noisy('http::GET::/orders/{param}')).toBe(false);
    expect(noisy('http::GET::/health/{param}')).toBe(false);
  });

  it('未配置时保持既有显式组默认行为', () => {
    const isNoisy = buildNoisyContractFilter();
    expect(isNoisy('http::GET::/health')).toBe(false);
    expect(isNoisy('http::GET::/{param}')).toBe(false);
  });
});
