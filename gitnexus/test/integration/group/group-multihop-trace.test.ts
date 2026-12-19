/**
 * Ticket 06 — 有向多跳跨项目 trace / impact。
 *
 * 用内存中的有向 ContractLink 路由替代真实 bridge.lbug 查询（不打开原生 DB），
 * 覆盖默认深度 3、可配置深度 2/4、第 4 跳截断、A↔B 环路终止、crossDepth=1 兼容、
 * upstream/downstream 方向、serviceName 与 boundaryDepth 传递、多跳 fan-out 与超时截断。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BridgeHandle } from '../../../src/core/group/types.js';
import type {
  GroupPdgFlowResult,
  GroupRepoHandle,
  GroupSymbolResolution,
  GroupToolPort,
} from '../../../src/core/group/service.js';
import { BRIDGE_SCHEMA_VERSION } from '../../../src/core/group/bridge-schema.js';
import { writeGroupYaml } from '../../unit/group/fixtures.js';

interface LinkSpec {
  fromRepo: string;
  fromUid: string;
  fromFile: string;
  toRepo: string;
  toUid: string;
  toFile: string;
  toName: string;
  contractId: string;
  contractType?: string;
  matchType?: string;
  confidence?: number;
  serviceName?: string;
}

type Row = Record<string, unknown>;

const bridgeState = vi.hoisted(() => {
  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const links: Array<Record<string, unknown>> = [];
  const queries: Array<{ cypher: string; params?: Record<string, unknown> }> = [];
  const crossing = (l: Record<string, unknown>): Row => ({
    consumerUid: l.fromUid ?? '',
    providerUid: l.toUid ?? '',
    consumerFile: l.fromFile ?? '',
    providerFile: l.toFile ?? '',
    providerRepo: l.toRepo ?? '',
    providerName: l.toName ?? '',
    matchType: l.matchType ?? 'exact',
    confidence: l.confidence ?? 0.9,
    contractId: l.contractId ?? '',
    contractType: l.contractType ?? 'http',
    serviceName: l.serviceName ?? '',
  });
  const neighbor = (l: Record<string, unknown>, upstream: boolean): Row => ({
    neighborRepo: upstream ? l.fromRepo : l.toRepo,
    neighborUid: upstream ? l.fromUid : l.toUid,
    neighborFilePath: upstream ? l.fromFile : l.toFile,
    matchType: l.matchType ?? 'exact',
    confidence: l.confidence ?? 0.9,
    contractId: l.contractId ?? '',
    contractType: l.contractType ?? 'http',
    serviceName: l.serviceName ?? '',
  });
  return {
    links,
    queries,
    route(cypher: string, params: Record<string, unknown> = {}): Row[] {
      queries.push({ cypher, params });
      const all = links as Array<Record<string, unknown>>;
      if (cypher.includes('AS neighborRepo')) {
        const upstream = cypher.includes('provider.repo = $localRepo');
        const uids = new Set((params.uids as string[] | undefined) ?? []);
        const rows = all
          .filter((l) =>
            upstream
              ? l.toRepo === params.localRepo && uids.has(String(l.toUid))
              : l.fromRepo === params.localRepo && uids.has(String(l.fromUid)),
          )
          .map((l) => neighbor(l, upstream));
        rows.sort(
          (a, b) =>
            Number(b.confidence) - Number(a.confidence) ||
            cmp(String(a.neighborRepo), String(b.neighborRepo)) ||
            cmp(String(a.neighborUid), String(b.neighborUid)) ||
            cmp(String(a.contractId), String(b.contractId)),
        );
        return rows;
      }
      if (cypher.includes('AS providerRepo')) {
        const rows = all
          .filter((l) => l.fromRepo === params.fromRepo)
          .map((l) => crossing(l));
        rows.sort(
          (a, b) =>
            Number(b.confidence) - Number(a.confidence) ||
            cmp(String(a.contractId), String(b.contractId)) ||
            cmp(String(a.consumerUid), String(b.consumerUid)) ||
            cmp(String(a.providerUid), String(b.providerUid)),
        );
        return rows;
      }
      if (
        cypher.includes('consumer.repo = $fromRepo') &&
        cypher.includes('provider.repo = $toRepo')
      ) {
        const rows = all
          .filter((l) => l.fromRepo === params.fromRepo && l.toRepo === params.toRepo)
          .map((l) => crossing(l));
        rows.sort(
          (a, b) =>
            Number(b.confidence) - Number(a.confidence) ||
            cmp(String(a.contractId), String(b.contractId)) ||
            cmp(String(a.consumerUid), String(b.consumerUid)) ||
            cmp(String(a.providerUid), String(b.providerUid)),
        );
        return rows;
      }
      return [];
    },
  };
});

const bridgeHandle = {
  _db: {},
  _conn: {},
  groupDir: '',
  _readOnly: true,
} as BridgeHandle;

vi.mock('../../../src/core/group/bridge-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/core/group/bridge-db.js')>();
  return {
    ...actual,
    readBridgeMeta: vi.fn(async () => ({
      version: BRIDGE_SCHEMA_VERSION,
      generatedAt: '2026-01-01T00:00:00.000Z',
      missingRepos: [],
      unreadableRepos: [],
    })),
    getCachedBridgeReadOnly: vi.fn(async () => bridgeHandle),
    queryBridge: vi.fn(async (_handle: unknown, cypher: string, params?: Record<string, unknown>) =>
      bridgeState.route(cypher, params),
    ),
    closeBridgeDb: vi.fn(async () => undefined),
  };
});

const { runGroupTrace } = await import('../../../src/core/group/cross-trace.js');
const { runGroupImpact } = await import('../../../src/core/group/cross-impact.js');

const REPOS = ['svc-a', 'svc-b', 'svc-c', 'svc-d', 'svc-e'];

interface MutableState {
  symbols: Record<string, GroupSymbolResolution>;
  traces: Record<string, unknown>;
  tracesCalls: string[];
  pdgs: Record<string, GroupPdgFlowResult>;
  impacts: Record<string, unknown>;
  fans: Record<string, unknown>;
  fanCalls: Array<{ repoId: string; uid: string; direction: string }>;
}

const state: MutableState = {
  symbols: {},
  traces: {},
  tracesCalls: [],
  pdgs: {},
  impacts: {},
  fans: {},
  fanCalls: [],
};

const resetState = (): void => {
  bridgeState.links.length = 0;
  bridgeState.queries.length = 0;
  state.symbols = {};
  state.traces = {};
  state.tracesCalls = [];
  state.pdgs = {};
  state.impacts = {};
  state.fans = {};
  state.fanCalls = [];
};

function makeLink(spec: Partial<LinkSpec> & Pick<LinkSpec, 'fromRepo' | 'fromUid' | 'toRepo' | 'toUid' | 'contractId'>): LinkSpec {
  return {
    fromFile: `src/${spec.fromUid}.ts`,
    toFile: `src/${spec.toUid}.ts`,
    toName: spec.toUid,
    confidence: 0.9,
    ...spec,
  } as LinkSpec;
}

function addLink(spec: Partial<LinkSpec> & Pick<LinkSpec, 'fromRepo' | 'fromUid' | 'toRepo' | 'toUid' | 'contractId'>): void {
  const link = makeLink(spec);
  bridgeState.links.push({ ...link });
}

const okSym = (id: string, name: string, filePath: string): GroupSymbolResolution => ({
  kind: 'ok',
  symbol: { id, name, type: 'Function', filePath, startLine: 1, endLine: 5 },
});

const okTrace = (
  hops: Array<{ name: string; filePath: string; startLine: number }>,
  edges: Array<{ relType: string; confidence: number }> = [],
): unknown => ({
  status: 'ok',
  from: hops[0],
  to: hops[hops.length - 1],
  hopCount: edges.length,
  hops,
  edges,
});

/** 单段本地 trace 的便捷构造：起点符号 → 调用点符号。 */
const hop = (name: string, filePath: string) => ({ name, filePath, startLine: 1 });
const call = (): Array<{ relType: string; confidence: number }> => [
  { relType: 'CALLS', confidence: 1 },
];

function makePort(): GroupToolPort {
  const handleFor = (registryName: string): GroupRepoHandle => {
    const repoPath = registryName.startsWith('svc-')
      ? registryName.slice(0, -'-registry'.length)
      : registryName;
    return {
      id: repoPath,
      name: registryName,
      repoPath: `/${repoPath}`,
      storagePath: `/${repoPath}/.gitnexus`,
    };
  };
  return {
    resolveRepo: vi.fn(async (name: string) => handleFor(String(name))),
    resolveSymbol: vi.fn(async (repo, q) =>
      state.symbols[`${repo.name}:${q.name ?? q.uid ?? ''}`] ?? { kind: 'not_found' },
    ),
    trace: vi.fn(async (repo, params) => {
      const key = `${repo.name}:${params.from_uid}->${params.to_uid}`;
      state.tracesCalls.push(key);
      return state.traces[key] ?? { status: 'no_path' };
    }),
    pdgFlows: vi.fn(async (repo, anchor) => {
      return (
        state.pdgs[`${repo.name}:${anchor.uid ?? ''}`] ?? { available: false, hops: [] }
      );
    }),
    impact: vi.fn(async (repo, params) => {
      const key = `${repo.id}:${params.target_uid ?? params.target ?? ''}`;
      return (
        state.impacts[key] ??
        state.impacts[`${repo.id}:*`] ?? {
          target: { id: 'local-target', filePath: 'src/local.ts' },
          byDepth: {},
          summary: { direct: 0, processes_affected: 0, modules_affected: 0 },
          risk: 'LOW',
        }
      );
    }),
    impactByUid: vi.fn(async (repoId, uid, direction) => {
      state.fanCalls.push({ repoId, uid, direction });
      const entry =
        state.fans[`${repoId}:${uid}:${direction}`] ?? state.fans[`${repoId}:${uid}`];
      if (typeof entry === 'function') return (entry as () => Promise<unknown>)();
      if (entry !== undefined) return entry;
      return {
        byDepth: {},
        summary: { direct: 0, processes_affected: 0, modules_affected: 0 },
        risk: 'LOW',
        affected_processes: [],
      };
    }),
    query: vi.fn(async () => ({})),
    context: vi.fn(async () => ({})),
  } as unknown as GroupToolPort;
}

type TraceResultShape = {
  status: string;
  crossings?: Array<Record<string, unknown>>;
  hops?: Array<Record<string, unknown>>;
  edges?: Array<Record<string, unknown>>;
  hopCount?: number;
  to?: Record<string, unknown>;
  notes?: string[];
  truncated?: boolean;
  truncationReason?: string;
  riskEpistemic?: string;
};

type ImpactResultShape = {
  cross?: Array<Record<string, unknown>>;
  truncated?: boolean;
  truncationReason?: string;
  riskEpistemic?: string;
  truncatedRepos?: string[];
  summary?: { cross_repo_hits?: number };
  risk?: string;
  crossDepthWarning?: string;
};

describe('有向多跳 cross-trace / cross-impact', () => {
  let home: string;
  let groupDir: string;

  beforeEach(async () => {
    resetState();
    home = await fsp.mkdtemp(path.join(os.tmpdir(), 'gitnexus-multihop-'));
    groupDir = path.join(home, 'groups', 'waveful');
    await writeGroupYaml(groupDir, REPOS);
    await fsp.writeFile(path.join(groupDir, 'bridge.lbug'), '');
    await fsp.writeFile(
      path.join(groupDir, 'meta.json'),
      JSON.stringify({
        version: BRIDGE_SCHEMA_VERSION,
        generatedAt: '2026-01-01T00:00:00.000Z',
        missingRepos: [],
        unreadableRepos: [],
      }),
    );
  });

  afterEach(async () => {
    await fsp.rm(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const runTrace = (params: Record<string, unknown>) =>
    runGroupTrace({ port: makePort(), gitnexusDir: home }, { name: 'waveful', ...params });

  const runImpact = (params: Record<string, unknown>) =>
    runGroupImpact({ port: makePort(), gitnexusDir: home }, { name: 'waveful', ...params });

  /**
   * A→B→C→D 有向链，每段都带可追踪的本地段：
   * A: start -> aClient；B/C: entry -> client；D: entry -> target。
   */
  function setupFourHopTraceChain(): void {
    state.symbols['svc-a-registry:start'] = okSym('a-start', 'start', 'src/a-start.ts');
    state.symbols['svc-d-registry:target'] = okSym('d-target', 'target', 'src/d-target.ts');
    addLink({
      fromRepo: 'svc-a',
      fromUid: 'a-client',
      fromFile: 'src/a-client.ts',
      toRepo: 'svc-b',
      toUid: 'b-entry',
      toFile: 'src/b-entry.ts',
      toName: 'bEntry',
      contractId: 'http::GET::/b',
      serviceName: 'SVC-B',
      confidence: 0.95,
    });
    addLink({
      fromRepo: 'svc-b',
      fromUid: 'b-client',
      fromFile: 'src/b-client.ts',
      toRepo: 'svc-c',
      toUid: 'c-entry',
      toFile: 'src/c-entry.ts',
      toName: 'cEntry',
      contractId: 'http::GET::/c',
      serviceName: 'SVC-C',
      confidence: 0.9,
    });
    addLink({
      fromRepo: 'svc-c',
      fromUid: 'c-client',
      fromFile: 'src/c-client.ts',
      toRepo: 'svc-d',
      toUid: 'd-entry',
      toFile: 'src/d-entry.ts',
      toName: 'dEntry',
      contractId: 'http::GET::/d',
      serviceName: 'SVC-D',
      confidence: 0.85,
    });
    state.traces['svc-a-registry:a-start->a-client'] = okTrace(
      [hop('start', 'src/a-start.ts'), hop('aCall', 'src/a-client.ts')],
      call(),
    );
    state.traces['svc-b-registry:b-entry->b-client'] = okTrace(
      [hop('bEntry', 'src/b-entry.ts'), hop('bCall', 'src/b-client.ts')],
      call(),
    );
    state.traces['svc-c-registry:c-entry->c-client'] = okTrace(
      [hop('cEntry', 'src/c-entry.ts'), hop('cCall', 'src/c-client.ts')],
      call(),
    );
    state.traces['svc-d-registry:d-entry->d-target'] = okTrace(
      [hop('dEntry', 'src/d-entry.ts'), hop('dTarget', 'src/d-target.ts')],
      call(),
    );
  }

  // ── trace：指定起点/终点 ───────────────────────────────────────────────

  it('trace：默认深度 3 沿有向 ContractLink 拼接 A→B→C 并携带逐跳 serviceName', async () => {
    state.symbols['svc-a-registry:start'] = okSym('a-start', 'start', 'src/a-start.ts');
    state.symbols['svc-c-registry:target'] = okSym('c-target', 'target', 'src/c-target.ts');
    addLink({
      fromRepo: 'svc-a',
      fromUid: 'a-client',
      fromFile: 'src/a-client.ts',
      toRepo: 'svc-b',
      toUid: 'b-entry',
      toFile: 'src/b-entry.ts',
      toName: 'bEntry',
      contractId: 'http::GET::/b',
      serviceName: 'SVC-B',
      confidence: 0.95,
    });
    addLink({
      fromRepo: 'svc-b',
      fromUid: 'b-client',
      fromFile: 'src/b-client.ts',
      toRepo: 'svc-c',
      toUid: 'c-entry',
      toFile: 'src/c-entry.ts',
      toName: 'cEntry',
      contractId: 'http::GET::/c',
      serviceName: 'SVC-C',
      confidence: 0.9,
    });
    state.traces['svc-a-registry:a-start->a-client'] = okTrace(
      [hop('start', 'src/a-start.ts'), hop('aCall', 'src/a-client.ts')],
      call(),
    );
    state.traces['svc-b-registry:b-entry->b-client'] = okTrace(
      [hop('bEntry', 'src/b-entry.ts'), hop('bCall', 'src/b-client.ts')],
      call(),
    );
    state.traces['svc-c-registry:c-entry->c-target'] = okTrace(
      [hop('cEntry', 'src/c-entry.ts'), hop('cTarget', 'src/c-target.ts')],
      call(),
    );

    const r = (await runTrace({ from: 'start', to: 'target' })) as TraceResultShape;

    expect(r.status).toBe('ok');
    expect(r.crossings).toEqual([
      expect.objectContaining({
        fromRepo: 'svc-a',
        toRepo: 'svc-b',
        contractId: 'http::GET::/b',
        serviceName: 'SVC-B',
      }),
      expect.objectContaining({
        fromRepo: 'svc-b',
        toRepo: 'svc-c',
        contractId: 'http::GET::/c',
        serviceName: 'SVC-C',
      }),
    ]);
    expect(r.hops!.map((h) => `${h.repo}:${h.name}`)).toEqual([
      'svc-a:start',
      'svc-a:aCall',
      'svc-b:bEntry',
      'svc-b:bCall',
      'svc-c:cEntry',
      'svc-c:cTarget',
    ]);
    expect(r.edges!.map((e) => e.relType)).toEqual([
      'CALLS',
      'CONTRACT_LINK',
      'CALLS',
      'CONTRACT_LINK',
      'CALLS',
    ]);
    expect(r.hopCount).toBe(5);
    expect(r).not.toHaveProperty('truncated');
  });

  it('trace：可配置深度 2 无法到达第 4 仓目标并标记 partial；深度 4 可到达', async () => {
    setupFourHopTraceChain();

    const tooShallow = (await runTrace({
      from: 'start',
      to: 'target',
      crossDepth: 2,
    })) as TraceResultShape;
    expect(tooShallow).toMatchObject({
      status: 'not_found',
      truncated: true,
      truncationReason: 'partial',
      riskEpistemic: 'lower-bound',
      notes: expect.arrayContaining([expect.stringContaining('crossDepth')]),
    });

    // 路径需要 3 个边界；crossDepth=3 与 4 都能到达 D。
    for (const crossDepth of [3, 4]) {
      const r = (await runTrace({
        from: 'start',
        to: 'target',
        crossDepth,
      })) as TraceResultShape;
      expect(r.status).toBe('ok');
      expect(r.crossings).toHaveLength(3);
      expect(r.crossings!.map((c) => c.toRepo)).toEqual(['svc-b', 'svc-c', 'svc-d']);
      expect(r.crossings!.map((c) => c.serviceName)).toEqual(['SVC-B', 'SVC-C', 'SVC-D']);
      expect(r).not.toHaveProperty('truncated');
    }
  });

  it('trace：crossDepth=1 保持既有单跳结果', async () => {
    state.symbols['svc-a-registry:start'] = okSym('a-start', 'start', 'src/a-start.ts');
    state.symbols['svc-b-registry:target'] = okSym('b-target', 'target', 'src/b-target.ts');
    addLink({
      fromRepo: 'svc-a',
      fromUid: 'a-client',
      fromFile: 'src/a-client.ts',
      toRepo: 'svc-b',
      toUid: 'b-entry',
      toFile: 'src/b-entry.ts',
      toName: 'bEntry',
      contractId: 'http::GET::/b',
      serviceName: 'SVC-B',
      confidence: 0.9,
    });
    state.traces['svc-a-registry:a-start->a-client'] = okTrace(
      [hop('start', 'src/a-start.ts'), hop('aCall', 'src/a-client.ts')],
      call(),
    );
    state.traces['svc-b-registry:b-entry->b-target'] = okTrace(
      [hop('bEntry', 'src/b-entry.ts'), hop('bTarget', 'src/b-target.ts')],
      call(),
    );

    const r = (await runTrace({
      from: 'start',
      to: 'target',
      crossDepth: 1,
    })) as TraceResultShape;

    expect(r.status).toBe('ok');
    expect(r.crossings).toHaveLength(1);
    expect(r.crossings![0]).toMatchObject({
      fromRepo: 'svc-a',
      toRepo: 'svc-b',
      contractId: 'http::GET::/b',
      serviceName: 'SVC-B',
    });
    expect(r.hops!.map((h) => h.name)).toEqual(['start', 'aCall', 'bEntry', 'bTarget']);
    expect(r.hopCount).toBe(3);
    expect(r).not.toHaveProperty('truncated');
  });

  it('trace：crossDepth>10 钳制为 10 并在 notes 中告警', async () => {
    state.symbols['svc-a-registry:start'] = okSym('a-start', 'start', 'src/a-start.ts');
    state.symbols['svc-b-registry:target'] = okSym('b-target', 'target', 'src/b-target.ts');
    addLink({
      fromRepo: 'svc-a',
      fromUid: 'a-client',
      toRepo: 'svc-b',
      toUid: 'b-entry',
      contractId: 'http::GET::/b',
    });
    state.traces['svc-a-registry:a-start->a-client'] = okTrace(
      [hop('start', 'src/a-start.ts')],
      [],
    );
    state.traces['svc-b-registry:b-entry->b-target'] = okTrace(
      [hop('target', 'src/b-target.ts')],
      [],
    );

    const r = (await runTrace({
      from: 'start',
      to: 'target',
      crossDepth: 11,
    })) as TraceResultShape;

    expect(r.status).toBe('ok');
    expect(r.notes).toEqual(
      expect.arrayContaining([
        expect.stringContaining('crossDepth was 11'),
        expect.stringContaining('10'),
      ]),
    );
  });

  // ── trace：省略终点（destination）──────────────────────────────────────

  it('trace：省略终点时默认深度 3 展开 A→B→C→D，并在第 4 跳未展开时标记截断', async () => {
    state.symbols['svc-a-registry:start'] = okSym('a-start', 'start', 'src/a-start.ts');
    addLink({
      fromRepo: 'svc-a',
      fromUid: 'a-client',
      fromFile: 'src/a-client.ts',
      toRepo: 'svc-b',
      toUid: 'b-entry',
      toFile: 'src/b-entry.ts',
      toName: 'bEntry',
      contractId: 'http::GET::/b',
      serviceName: 'SVC-B',
      confidence: 0.95,
    });
    addLink({
      fromRepo: 'svc-b',
      fromUid: 'b-client',
      fromFile: 'src/b-client.ts',
      toRepo: 'svc-c',
      toUid: 'c-entry',
      toFile: 'src/c-entry.ts',
      toName: 'cEntry',
      contractId: 'http::GET::/c',
      serviceName: 'SVC-C',
      confidence: 0.9,
    });
    addLink({
      fromRepo: 'svc-c',
      fromUid: 'c-client',
      fromFile: 'src/c-client.ts',
      toRepo: 'svc-d',
      toUid: 'd-entry',
      toFile: 'src/d-entry.ts',
      toName: 'dEntry',
      contractId: 'http::GET::/d',
      serviceName: 'SVC-D',
      confidence: 0.85,
    });
    addLink({
      fromRepo: 'svc-d',
      fromUid: 'd-client',
      fromFile: 'src/d-client.ts',
      toRepo: 'svc-e',
      toUid: 'e-entry',
      toFile: 'src/e-entry.ts',
      toName: 'eEntry',
      contractId: 'http::GET::/e',
      serviceName: 'SVC-E',
      confidence: 0.8,
    });
    state.traces['svc-a-registry:a-start->a-client'] = okTrace(
      [hop('start', 'src/a-start.ts'), hop('aCall', 'src/a-client.ts')],
      call(),
    );
    state.traces['svc-b-registry:b-entry->b-client'] = okTrace(
      [hop('bEntry', 'src/b-entry.ts'), hop('bCall', 'src/b-client.ts')],
      call(),
    );
    state.traces['svc-c-registry:c-entry->c-client'] = okTrace(
      [hop('cEntry', 'src/c-entry.ts'), hop('cCall', 'src/c-client.ts')],
      call(),
    );
    state.traces['svc-d-registry:d-entry->d-client'] = okTrace(
      [hop('dEntry', 'src/d-entry.ts'), hop('dCall', 'src/d-client.ts')],
      call(),
    );

    const r = (await runTrace({ from: 'start' })) as TraceResultShape;

    expect(r.status).toBe('ok');
    expect(r.crossings).toEqual([
      expect.objectContaining({
        fromRepo: 'svc-a',
        toRepo: 'svc-b',
        contractId: 'http::GET::/b',
        serviceName: 'SVC-B',
      }),
      expect.objectContaining({
        fromRepo: 'svc-b',
        toRepo: 'svc-c',
        contractId: 'http::GET::/c',
        serviceName: 'SVC-C',
      }),
      expect.objectContaining({
        fromRepo: 'svc-c',
        toRepo: 'svc-d',
        contractId: 'http::GET::/d',
        serviceName: 'SVC-D',
      }),
    ]);
    expect(r.to).toMatchObject({
      repo: 'svc-d',
      name: 'dEntry',
      filePath: 'src/d-entry.ts',
    });
    expect(r.hops!.map((h) => h.name)).toEqual([
      'start',
      'aCall',
      'bEntry',
      'bCall',
      'cEntry',
      'cCall',
      'dEntry',
    ]);
    expect(r.edges!.map((e) => e.relType)).toEqual([
      'CALLS',
      'CONTRACT_LINK',
      'CALLS',
      'CONTRACT_LINK',
      'CALLS',
      'CONTRACT_LINK',
    ]);
    expect(r.hopCount).toBe(6);
    expect(r).toMatchObject({
      truncated: true,
      truncationReason: 'partial',
      riskEpistemic: 'lower-bound',
      notes: expect.arrayContaining([expect.stringContaining('crossDepth')]),
    });
  });

  it('trace：省略终点遵循 crossDepth=2 截断，crossDepth=4 可走到第 4 跳', async () => {
    state.symbols['svc-a-registry:start'] = okSym('a-start', 'start', 'src/a-start.ts');
    for (const [from, to, fromUid, toUid, contractId] of [
      ['svc-a', 'svc-b', 'a-client', 'b-entry', 'http::GET::/b'],
      ['svc-b', 'svc-c', 'b-client', 'c-entry', 'http::GET::/c'],
      ['svc-c', 'svc-d', 'c-client', 'd-entry', 'http::GET::/d'],
      ['svc-d', 'svc-e', 'd-client', 'e-entry', 'http::GET::/e'],
    ] as const) {
      addLink({
        fromRepo: from,
        fromUid,
        fromFile: `src/${fromUid}.ts`,
        toRepo: to,
        toUid,
        toFile: `src/${toUid}.ts`,
        toName: toUid,
        contractId,
      });
    }
    state.traces['svc-a-registry:a-start->a-client'] = okTrace(
      [hop('start', 'src/a-start.ts'), hop('aCall', 'src/a-client.ts')],
      call(),
    );
    for (const [repo, entry, client] of [
      ['svc-b', 'b-entry', 'b-client'],
      ['svc-c', 'c-entry', 'c-client'],
      ['svc-d', 'd-entry', 'd-client'],
    ] as const) {
      state.traces[`${repo}-registry:${entry}->${client}`] = okTrace(
        [hop(entry, `src/${entry}.ts`), hop(client, `src/${client}.ts`)],
        call(),
      );
    }

    const depth2 = (await runTrace({ from: 'start', crossDepth: 2 })) as TraceResultShape;
    expect(depth2.status).toBe('ok');
    expect(depth2.crossings!.map((c) => c.toRepo)).toEqual(['svc-b', 'svc-c']);
    expect(depth2).toMatchObject({
      truncated: true,
      truncationReason: 'partial',
      riskEpistemic: 'lower-bound',
    });

    // 第 4 跳落点 e-entry 有 providerUid 但没有本地 trace 目标；深度 4 需展开到 E。
    state.symbols['svc-e-registry:end'] = okSym('e-end', 'end', 'src/e-entry.ts');
    const depth4 = (await runTrace({ from: 'start', crossDepth: 4 })) as TraceResultShape;
    expect(depth4.status).toBe('ok');
    expect(depth4.crossings!.map((c) => c.toRepo)).toEqual([
      'svc-b',
      'svc-c',
      'svc-d',
      'svc-e',
    ]);
    // E 无出边，因此不截断。
    expect(depth4).not.toHaveProperty('truncated');
  });

  it('trace：destination 在 A↔B 环路上终止且不无限展开', async () => {
    state.symbols['svc-a-registry:start'] = okSym('a-start', 'start', 'src/a-start.ts');
    addLink({
      fromRepo: 'svc-a',
      fromUid: 'a-client',
      fromFile: 'src/a-client.ts',
      toRepo: 'svc-b',
      toUid: 'b-entry',
      toFile: 'src/b-entry.ts',
      toName: 'bEntry',
      contractId: 'http::GET::/b',
      serviceName: 'SVC-B',
      confidence: 0.95,
    });
    addLink({
      fromRepo: 'svc-b',
      fromUid: 'b-client',
      fromFile: 'src/b-client.ts',
      toRepo: 'svc-a',
      toUid: 'a-entry',
      toFile: 'src/a-entry.ts',
      toName: 'aEntry',
      contractId: 'http::GET::/a',
      serviceName: 'SVC-A',
      confidence: 0.9,
    });
    state.traces['svc-a-registry:a-start->a-client'] = okTrace(
      [hop('start', 'src/a-start.ts'), hop('aCall', 'src/a-client.ts')],
      call(),
    );
    state.traces['svc-b-registry:b-entry->b-client'] = okTrace(
      [hop('bEntry', 'src/b-entry.ts'), hop('bCall', 'src/b-client.ts')],
      call(),
    );
    // 若访问集合未阻止环路，A 会再次经 AB 边展开。
    state.traces['svc-a-registry:a-entry->a-client'] = okTrace(
      [hop('aEntry', 'src/a-entry.ts'), hop('aCall', 'src/a-client.ts')],
      call(),
    );

    const r = (await runTrace({ from: 'start', crossDepth: 10 })) as TraceResultShape;

    expect(r.status).toBe('ok');
    expect(r.crossings).toHaveLength(2);
    expect(r.crossings!.map((c) => c.contractId)).toEqual([
      'http::GET::/b',
      'http::GET::/a',
    ]);
    expect(r.to).toMatchObject({ repo: 'svc-a', name: 'aEntry' });
    expect(r).not.toHaveProperty('truncated');
  });

  // ── impact：多跳分层扩展 ──────────────────────────────────────────────

  function setupImpactChain(includeFifth = false): void {
    state.impacts['svc-a:entryA'] = {
      target: { id: 'a-entry', filePath: 'src/a-entry.ts' },
      byDepth: { 1: [{ id: 'a-client', filePath: 'src/a-client.ts' }] },
      summary: { direct: 1, processes_affected: 1, modules_affected: 1 },
      risk: 'LOW',
    };
    addLink({
      fromRepo: 'svc-a',
      fromUid: 'a-client',
      fromFile: 'src/a-client.ts',
      toRepo: 'svc-b',
      toUid: 'b-entry',
      toFile: 'src/b-entry.ts',
      toName: 'bEntry',
      contractId: 'http::GET::/b',
      serviceName: 'SVC-B',
      confidence: 0.95,
    });
    addLink({
      fromRepo: 'svc-b',
      fromUid: 'b-client',
      fromFile: 'src/b-client.ts',
      toRepo: 'svc-c',
      toUid: 'c-entry',
      toFile: 'src/c-entry.ts',
      toName: 'cEntry',
      contractId: 'http::GET::/c',
      serviceName: 'SVC-C',
      confidence: 0.9,
    });
    addLink({
      fromRepo: 'svc-c',
      fromUid: 'c-client',
      fromFile: 'src/c-client.ts',
      toRepo: 'svc-d',
      toUid: 'd-entry',
      toFile: 'src/d-entry.ts',
      toName: 'dEntry',
      contractId: 'http::GET::/d',
      serviceName: 'SVC-D',
      confidence: 0.85,
    });
    state.fans['svc-b:b-entry'] = {
      target: { id: 'b-entry', filePath: 'src/b-entry.ts' },
      byDepth: { 1: [{ id: 'b-client', filePath: 'src/b-client.ts' }] },
      affected_processes: [{ name: 'flow-b' }],
      risk: 'LOW',
    };
    state.fans['svc-c:c-entry'] = {
      target: { id: 'c-entry', filePath: 'src/c-entry.ts' },
      byDepth: { 1: [{ id: 'c-client', filePath: 'src/c-client.ts' }] },
      affected_processes: [{ name: 'flow-c' }],
      risk: 'LOW',
    };
    state.fans['svc-d:d-entry'] = {
      target: { id: 'd-entry', filePath: 'src/d-entry.ts' },
      byDepth: {},
      affected_processes: [{ name: 'flow-d' }],
      risk: 'LOW',
    };
    if (includeFifth) {
      addLink({
        fromRepo: 'svc-d',
        fromUid: 'd-client',
        fromFile: 'src/d-client.ts',
        toRepo: 'svc-e',
        toUid: 'e-entry',
        toFile: 'src/e-entry.ts',
        toName: 'eEntry',
        contractId: 'http::GET::/e',
        serviceName: 'SVC-E',
        confidence: 0.8,
      });
      state.fans['svc-d:d-entry'] = {
        target: { id: 'd-entry', filePath: 'src/d-entry.ts' },
        byDepth: { 1: [{ id: 'd-client', filePath: 'src/d-client.ts' }] },
        affected_processes: [{ name: 'flow-d' }],
        risk: 'LOW',
      };
      state.fans['svc-e:e-entry'] = {
        target: { id: 'e-entry', filePath: 'src/e-entry.ts' },
        byDepth: {},
        affected_processes: [{ name: 'flow-e' }],
        risk: 'LOW',
      };
    }
  }

  it('impact：默认 crossDepth=3 按层扩展 A→B→C→D，携带 boundaryDepth/serviceName 且 mergeRisk 不变', async () => {
    setupImpactChain();

    const r = (await runImpact({
      repo: 'svc-a',
      target: 'entryA',
      direction: 'downstream',
    })) as ImpactResultShape;

    expect(r.cross).toHaveLength(3);
    expect(r.cross!.map((e) => [e.repo_path, e.boundaryDepth])).toEqual([
      ['svc-b', 1],
      ['svc-c', 2],
      ['svc-d', 3],
    ]);
    expect(r.cross!.map((e) => (e.contract as Record<string, unknown>).serviceName)).toEqual([
      'SVC-B',
      'SVC-C',
      'SVC-D',
    ]);
    expect(r.cross![0]).toMatchObject({
      repo: 'svc-b-registry',
      repo_path: 'svc-b',
      contract: { id: 'http::GET::/b', serviceName: 'SVC-B' },
      by_depth: { 1: [{ id: 'b-client' }] },
      affected_processes: ['flow-b'],
    });
    expect(r.cross![0]!.fanout_status).toBeUndefined();
    expect(r.summary?.cross_repo_hits).toBe(3);
    expect(r.risk).toBe('CRITICAL');
    expect(r.truncated).toBe(false);
    expect(r.crossDepthWarning).toBeUndefined();
    expect(state.fanCalls).toEqual([
      { repoId: 'svc-b', uid: 'b-entry', direction: 'downstream' },
      { repoId: 'svc-c', uid: 'c-entry', direction: 'downstream' },
      { repoId: 'svc-d', uid: 'd-entry', direction: 'downstream' },
    ]);
  });

  it('impact：第 4 层超过默认深度时返回 partial 与已发现部分，并标记未展开仓库', async () => {
    setupImpactChain(true);

    const r = (await runImpact({
      repo: 'svc-a',
      target: 'entryA',
      direction: 'downstream',
    })) as ImpactResultShape;

    expect(r.cross).toHaveLength(3);
    expect(r.cross!.map((e) => e.boundaryDepth)).toEqual([1, 2, 3]);
    expect(r).toMatchObject({
      truncated: true,
      truncationReason: 'partial',
      riskEpistemic: 'lower-bound',
    });
    expect(r.truncatedRepos).toEqual(['svc-e']);
    expect(state.fanCalls.map((c) => c.uid)).toEqual(['b-entry', 'c-entry', 'd-entry']);
  });

  it('impact：crossDepth=2 止于第 2 层并截断，crossDepth=4 展开第 4 层', async () => {
    setupImpactChain(true);

    const depth2 = (await runImpact({
      repo: 'svc-a',
      target: 'entryA',
      direction: 'downstream',
      crossDepth: 2,
    })) as ImpactResultShape;
    expect(depth2.cross!.map((e) => [e.repo_path, e.boundaryDepth])).toEqual([
      ['svc-b', 1],
      ['svc-c', 2],
    ]);
    expect(depth2).toMatchObject({
      truncated: true,
      truncationReason: 'partial',
      riskEpistemic: 'lower-bound',
    });
    expect(depth2.truncatedRepos).toContain('svc-d');

    state.fanCalls = [];
    const depth4 = (await runImpact({
      repo: 'svc-a',
      target: 'entryA',
      direction: 'downstream',
      crossDepth: 4,
    })) as ImpactResultShape;
    expect(depth4.cross!.map((e) => e.repo_path)).toEqual([
      'svc-b',
      'svc-c',
      'svc-d',
      'svc-e',
    ]);
    expect(depth4.cross!.map((e) => e.boundaryDepth)).toEqual([1, 2, 3, 4]);
    expect(depth4.truncated).toBe(false);
    expect(state.fanCalls.map((c) => c.uid)).toEqual([
      'b-entry',
      'c-entry',
      'd-entry',
      'e-entry',
    ]);
  });

  it('impact：upstream 沿反向链接扩展并传递 serviceName；downstream 不反向跟随', async () => {
    state.impacts['svc-a:aProvider'] = {
      target: { id: 'a-provider', filePath: 'src/a-provider.ts' },
      byDepth: {},
      summary: { direct: 0, processes_affected: 0, modules_affected: 0 },
      risk: 'LOW',
    };
    addLink({
      fromRepo: 'svc-b',
      fromUid: 'b-client',
      fromFile: 'src/b-client.ts',
      toRepo: 'svc-a',
      toUid: 'a-provider',
      toFile: 'src/a-provider.ts',
      toName: 'aProvider',
      contractId: 'http::GET::/a',
      serviceName: 'SVC-A',
      confidence: 0.9,
    });
    addLink({
      fromRepo: 'svc-c',
      fromUid: 'c-client',
      fromFile: 'src/c-client.ts',
      toRepo: 'svc-b',
      toUid: 'b-provider',
      toFile: 'src/b-provider.ts',
      toName: 'bProvider',
      contractId: 'http::GET::/b',
      serviceName: 'SVC-B',
      confidence: 0.85,
    });
    state.fans['svc-b:b-client'] = {
      target: { id: 'b-client', filePath: 'src/b-client.ts' },
      byDepth: { 1: [{ id: 'b-provider', filePath: 'src/b-provider.ts' }] },
      affected_processes: [{ name: 'flow-b' }],
      risk: 'LOW',
    };
    state.fans['svc-c:c-client'] = {
      target: { id: 'c-client', filePath: 'src/c-client.ts' },
      byDepth: {},
      affected_processes: [{ name: 'flow-c' }],
      risk: 'LOW',
    };

    const up = (await runImpact({
      repo: 'svc-a',
      target: 'aProvider',
      direction: 'upstream',
    })) as ImpactResultShape;

    expect(up.cross!.map((e) => [e.repo_path, e.boundaryDepth])).toEqual([
      ['svc-b', 1],
      ['svc-c', 2],
    ]);
    expect(up.cross!.map((e) => (e.contract as Record<string, unknown>).serviceName)).toEqual([
      'SVC-A',
      'SVC-B',
    ]);
    expect(up.cross![0]).toMatchObject({ affected_processes: ['flow-b'] });
    expect(up.truncated).toBe(false);
    expect(state.fanCalls).toEqual([
      { repoId: 'svc-b', uid: 'b-client', direction: 'upstream' },
      { repoId: 'svc-c', uid: 'c-client', direction: 'upstream' },
    ]);

    state.fanCalls = [];
    const down = (await runImpact({
      repo: 'svc-a',
      target: 'aProvider',
      direction: 'downstream',
    })) as ImpactResultShape;
    expect(down.cross).toEqual([]);
    expect(down.truncated).toBe(false);
    expect(state.fanCalls).toEqual([]);
  });

  it('impact：访问集合按 (repo, symbolUid, contractId) 终止 A↔B 环路', async () => {
    state.impacts['svc-a:entryA'] = {
      target: { id: 'a-entry', filePath: 'src/a-entry.ts' },
      byDepth: { 1: [{ id: 'a-client', filePath: 'src/a-client.ts' }] },
      summary: { direct: 1, processes_affected: 1, modules_affected: 1 },
      risk: 'LOW',
    };
    addLink({
      fromRepo: 'svc-a',
      fromUid: 'a-client',
      fromFile: 'src/a-client.ts',
      toRepo: 'svc-b',
      toUid: 'b-entry',
      toFile: 'src/b-entry.ts',
      toName: 'bEntry',
      contractId: 'http::GET::/b',
      serviceName: 'SVC-B',
      confidence: 0.95,
    });
    addLink({
      fromRepo: 'svc-b',
      fromUid: 'b-client',
      fromFile: 'src/b-client.ts',
      toRepo: 'svc-a',
      toUid: 'a-entry',
      toFile: 'src/a-entry.ts',
      toName: 'aEntry',
      contractId: 'http::GET::/a',
      serviceName: 'SVC-A',
      confidence: 0.9,
    });
    state.fans['svc-b:b-entry'] = {
      target: { id: 'b-entry', filePath: 'src/b-entry.ts' },
      byDepth: { 1: [{ id: 'b-client', filePath: 'src/b-client.ts' }] },
      risk: 'LOW',
    };
    state.fans['svc-a:a-entry'] = {
      target: { id: 'a-entry', filePath: 'src/a-entry.ts' },
      byDepth: { 1: [{ id: 'a-client', filePath: 'src/a-client.ts' }] },
      risk: 'LOW',
    };

    const r = (await runImpact({
      repo: 'svc-a',
      target: 'entryA',
      direction: 'downstream',
    })) as ImpactResultShape;

    expect(r.cross!.map((e) => [e.repo_path, e.contract && (e.contract as Record<string, unknown>).id, e.boundaryDepth])).toEqual([
      ['svc-b', 'http::GET::/b', 1],
      ['svc-a', 'http::GET::/a', 2],
    ]);
    expect(state.fanCalls).toEqual([
      { repoId: 'svc-b', uid: 'b-entry', direction: 'downstream' },
      { repoId: 'svc-a', uid: 'a-entry', direction: 'downstream' },
    ]);
    expect(r.truncated).toBe(false);
  });

  it('impact：多跳 fan-out 总上限跨层生效，超出部分返回 partial', async () => {
    const mids = Array.from({ length: 30 }, (_, i) => `svc-mid-${String(i).padStart(2, '0')}`);
    const leaves = Array.from({ length: 30 }, (_, i) => `svc-leaf-${String(i).padStart(2, '0')}`);
    await writeGroupYaml(groupDir, ['svc-a', ...mids, ...leaves]);
    state.impacts['svc-a:entryA'] = {
      target: { id: 'a-entry', filePath: 'src/a-entry.ts' },
      byDepth: { 1: [{ id: 'a-client', filePath: 'src/a-client.ts' }] },
      summary: { direct: 1, processes_affected: 0, modules_affected: 0 },
      risk: 'LOW',
    };
    mids.forEach((mid, i) => {
      const entry = `entry-${i}`;
      addLink({
        fromRepo: 'svc-a',
        fromUid: 'a-client',
        fromFile: 'src/a-client.ts',
        toRepo: mid,
        toUid: entry,
        toFile: `src/${entry}.ts`,
        toName: entry,
        contractId: `http::GET::/mid-${i}`,
        confidence: 0.99,
      });
      state.fans[`${mid}:${entry}`] = {
        target: { id: entry, filePath: `src/${entry}.ts` },
        byDepth: { 1: [{ id: `client-${i}`, filePath: `src/client-${i}.ts` }] },
        risk: 'LOW',
      };
      addLink({
        fromRepo: mid,
        fromUid: `client-${i}`,
        fromFile: `src/client-${i}.ts`,
        toRepo: leaves[i]!,
        toUid: `leaf-entry-${i}`,
        toFile: `src/leaf-entry-${i}.ts`,
        toName: `leaf-entry-${i}`,
        contractId: `http::GET::/leaf-${i}`,
        confidence: 0.9,
      });
    });

    const r = (await runImpact({
      repo: 'svc-a',
      target: 'entryA',
      direction: 'downstream',
    })) as ImpactResultShape;

    // 30 次深度 1 fan-out + 20 次深度 2 fan-out 达到 MAX_NEIGHBOR_FANOUT=50。
    expect(state.fanCalls).toHaveLength(50);
    expect(r.cross).toHaveLength(50);
    expect(r.summary?.cross_repo_hits).toBe(50);
    expect(r).toMatchObject({
      truncated: true,
      truncationReason: 'partial',
      riskEpistemic: 'lower-bound',
    });
    expect(r.truncatedRepos).toEqual(
      Array.from({ length: 10 }, (_, i) => leaves[20 + i]),
    );
  });

  it('impact：多跳扩展途中超时返回已发现部分与 timeout 截断', async () => {
    setupImpactChain();
    state.fans['svc-c:c-entry'] = () => new Promise<unknown>(() => {});

    const r = (await runImpact({
      repo: 'svc-a',
      target: 'entryA',
      direction: 'downstream',
      timeoutMs: 200,
    })) as ImpactResultShape;

    expect(r.cross).toHaveLength(1);
    expect(r.cross![0]!.repo_path).toBe('svc-b');
    expect(r.cross![0]!.boundaryDepth).toBe(1);
    expect(r).toMatchObject({
      truncated: true,
      truncationReason: 'timeout',
      riskEpistemic: 'lower-bound',
    });
    expect(r.truncatedRepos).toContain('svc-c');
  });
});
