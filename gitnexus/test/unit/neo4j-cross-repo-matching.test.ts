import { describe, expect, it } from 'vitest';
import {
  crossRepoEvidenceKeys,
  crossRepoPathToken,
  extractEnvironments,
  extractHttpHost,
  gatewayParts,
  isNoisyHttpPath,
  matchCrossRepoEvidence,
  serviceKeyOf,
  type CrossRepoCallEvidence,
  type CrossRepoProviderRoute,
} from '../../src/core/neo4j/cross-repo-matching.js';

function evidence(overrides: Partial<CrossRepoCallEvidence> = {}): CrossRepoCallEvidence {
  return {
    repoId: 'dev-mall-frontend',
    nodeId: 'Method:submitOrder',
    nodeKind: 'symbol',
    name: 'submitOrder',
    filePath: 'src/api/order.ts',
    method: 'POST',
    path: '/order/create',
    environments: ['dev'],
    confidence: 0.9,
    ...overrides,
  };
}

function provider(overrides: Partial<CrossRepoProviderRoute> = {}): CrossRepoProviderRoute {
  return {
    repoId: 'dev-order-service',
    routeId: 'Route:POST /order/create',
    method: 'POST',
    path: '/order/create',
    rawPath: '/order/create',
    serviceName: 'ORDER-SERVICE',
    serviceKey: 'ORDER-SERVICE',
    environment: 'dev',
    repoKey: 'ORDER-SERVICE',
    filePath: 'src/OrderController.java',
    ...overrides,
  };
}

describe('cross-repo matching', () => {
  it('extracts environment tokens and canonical service keys', () => {
    expect(extractEnvironments('dev-order-service')).toEqual(['dev']);
    expect(extractEnvironments('orderServiceGray')).toEqual(['gray']);
    expect(serviceKeyOf('dev-order-service')).toBe('ORDER-SERVICE');
    expect(serviceKeyOf('production_payment_service')).toBe('PAYMENT-SERVICE');
  });

  it('extracts static HTTP hosts and ignores template hosts', () => {
    expect(extractHttpHost('https://Order-Service.dev.internal/api/orders?x=1')).toBe(
      'order-service.dev.internal',
    );
    expect(extractHttpHost('http://${HOST}/api/orders')).toBeUndefined();
    expect(extractHttpHost('/api/orders')).toBeUndefined();
  });

  it('matches explicit service identity and same environment as service_exact', () => {
    const result = matchCrossRepoEvidence(
      evidence({ serviceName: 'order-service' }),
      [provider()],
    );
    expect(result.match).toMatchObject({
      matchType: 'service_exact',
      confidence: 0.95,
      provider: { repoId: 'dev-order-service' },
    });
  });

  it('matches explicit host mapping', () => {
    const result = matchCrossRepoEvidence(
      evidence({
        serviceName: undefined,
        host: 'order-service.dev.internal',
        environments: ['dev'],
      }),
      [provider()],
    );
    expect(result.match).toMatchObject({ matchType: 'host_mapping', confidence: 0.85 });
  });

  it('matches gateway prefix with service key and suffix path', () => {
    const path = '/order-service/api/orders';
    const result = matchCrossRepoEvidence(
      evidence({
        path,
        serviceName: undefined,
        rawPath: `http://gateway.dev${path}`,
        environments: ['dev'],
      }),
      [provider({ path: '/api/orders', rawPath: '/api/orders', routeId: 'Route:POST /api/orders' })],
    );
    expect(result.match).toMatchObject({ matchType: 'gateway_mapping', confidence: 0.85 });
    expect(gatewayParts(path)).toEqual({ key: 'ORDER-SERVICE', suffix: '/api/orders' });
    expect(crossRepoEvidenceKeys(path)).toContain(crossRepoPathToken('/api/orders'));
  });

  it('matches a unique relative path across projects as path_unique', () => {
    const result = matchCrossRepoEvidence(
      evidence({ serviceName: undefined, environments: [] }),
      [provider({ repoId: 'order-service', environment: '' })],
    );
    expect(result.match).toMatchObject({ matchType: 'path_unique', confidence: 0.75 });
  });

  it('returns candidates instead of a definite edge on same-tier ambiguity', () => {
    const result = matchCrossRepoEvidence(evidence({ serviceName: 'order-service' }), [
      provider({ repoId: 'dev-order-a', routeId: 'Route:POST /order/create:a' }),
      provider({ repoId: 'dev-order-b', routeId: 'Route:POST /order/create:b' }),
    ]);
    expect(result.match).toBeNull();
    expect(result.reason).toBe('ambiguous');
    expect(result.candidates).toHaveLength(2);
  });

  it('marks ambiguity with unknown environment as ambiguous_environment', () => {
    const result = matchCrossRepoEvidence(
      evidence({ repoId: 'mall-frontend', serviceName: undefined, environments: [] }),
      [
        provider({ repoId: 'dev-order-service', routeId: 'Route:a' }),
        provider({ repoId: 'test-order-service', environment: 'test', routeId: 'Route:b' }),
      ],
    );
    expect(result.match).toBeNull();
    expect(result.reason).toBe('ambiguous_environment');
    expect(result.candidates).toHaveLength(2);
  });

  it('isolates known environments and rejects conflicting providers', () => {
    const result = matchCrossRepoEvidence(
      evidence({ serviceName: 'dev-order-service' }),
      [provider({ environment: 'prod' })],
    );
    expect(result.match).toBeNull();
    expect(result.candidates).toEqual([]);
  });

  it('filters method mismatch, same repository, and gateway service mismatch', () => {
    expect(
      matchCrossRepoEvidence(evidence(), [provider({ method: 'GET' })]).match,
    ).toBeNull();
    expect(
      matchCrossRepoEvidence(evidence(), [provider({ repoId: 'dev-mall-frontend' })]).match,
    ).toBeNull();
    expect(
      matchCrossRepoEvidence(
        evidence({ path: '/order-service/api/orders', serviceName: 'payment-service' }),
        [provider({ path: '/api/orders', routeId: 'Route:gateway' })],
      ).match,
    ).toBeNull();
  });

  it('treats wildcard provider methods as compatible', () => {
    const result = matchCrossRepoEvidence(evidence({ serviceName: 'order-service' }), [
      provider({ method: '*' }),
    ]);
    expect(result.match?.matchType).toBe('service_exact');
  });

  it('rejects noisy and param-only paths', () => {
    expect(isNoisyHttpPath('/health')).toBe(true);
    expect(isNoisyHttpPath('/api/actuator/health')).toBe(true);
    expect(isNoisyHttpPath('/api/ping')).toBe(true);
    expect(isNoisyHttpPath('/{param}')).toBe(true);
    expect(isNoisyHttpPath('/v1/{param}')).toBe(false);
    expect(isNoisyHttpPath('/order/create')).toBe(false);
  });
});
