import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractRegistry, StoredContract } from '../../../src/core/group/types.js';

const mocks = vi.hoisted(() => {
  const state: { engine: FakeEngineLike | null } = { engine: null };
  return {
    state,
    withNeo4jSession: vi.fn(async (work: (session: any) => Promise<unknown>) => {
      if (!state.engine) throw new Error('fake Neo4j engine is not installed');
      return await state.engine.withSession(work);
    }),
    getNeo4jDriver: vi.fn(),
    closeNeo4j: vi.fn(async () => undefined),
  };
});

interface FakeEngineLike {
  withSession<T>(work: (session: any) => Promise<T>): Promise<T>;
}

vi.mock('../../../src/core/neo4j/driver.js', () => ({
  withNeo4jSession: mocks.withNeo4jSession,
  getNeo4jDriver: mocks.getNeo4jDriver,
  closeNeo4j: mocks.closeNeo4j,
}));

import {
  openGroupAssociationSnapshot,
  queryAssociationCrossingsFrom,
  queryAssociationNeighborRows,
  readGroupAssociation,
  replaceGroupAssociation,
} from '../../../src/core/neo4j/group-association-store.js';
import {
  closeGroupAssociation,
  openGroupAssociation,
  queryAssociationCrossingsFrom as querySourceCrossings,
  queryAssociationNeighbors,
} from '../../../src/core/group/association-source.js';
import { GroupService } from '../../../src/core/group/service.js';

type Row = Record<string, unknown>;
type Deferred<T = void> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

const deferred = <T = void>(): Deferred<T> => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

interface GroupState {
  group: Row | null;
  snapshots: Row[];
  services: Row[];
  contracts: Row[];
  links: Row[];
}

type QueryKind =
  | 'delete'
  | 'createGroup'
  | 'snapshots'
  | 'services'
  | 'contracts'
  | 'links'
  | 'readGroup'
  | 'readAssociation'
  | 'readSnapshot'
  | 'readNeighbors'
  | 'readCrossings';

interface RunInfo {
  txId: string;
  mode: 'read' | 'write';
  kind: QueryKind;
  cypher: string;
  params: Row;
}

const cloneRow = (row: Row): Row =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      Array.isArray(value) ? [...value] : value,
    ]),
  );

const cloneState = (state: GroupState): GroupState => ({
  group: state.group ? cloneRow(state.group) : null,
  snapshots: state.snapshots.map(cloneRow),
  services: state.services.map(cloneRow),
  contracts: state.contracts.map(cloneRow),
  links: state.links.map(cloneRow),
});

const kindOf = (cypher: string): QueryKind => {
  if (cypher.includes('DETACH DELETE')) return 'delete';
  if (cypher.includes('CREATE (g:Group')) return 'createGroup';
  if (cypher.includes('UNWIND $snapshots')) return 'snapshots';
  if (cypher.includes('UNWIND $services')) return 'services';
  if (cypher.includes('UNWIND $contracts')) return 'contracts';
  if (cypher.includes('UNWIND $links')) return 'links';
  if (cypher.includes('AS snapshotRows')) return 'readAssociation';
  if (cypher.includes('AS snapshotLinks')) return 'readSnapshot';
  if (cypher.includes('RETURN g.version AS version')) return 'readGroup';
  if (cypher.includes('AS neighborRepo')) return 'readNeighbors';
  if (cypher.includes('AS consumerUid')) return 'readCrossings';
  throw new Error(`fake engine: unexpected Cypher ${cypher.slice(0, 100)}`);
};

const toRecord = (row: Row): { keys: string[]; get: (key: string) => unknown } => ({
  keys: Object.keys(row),
  get: (key: string) => row[key],
});

const numberOf = (value: unknown): number => {
  if (typeof value === 'number') return value;
  if (value && typeof (value as { toNumber?: unknown }).toNumber === 'function') {
    return (value as { toNumber: () => number }).toNumber();
  }
  return Number(value ?? 0);
};

const byOrdinal = (rows: Row[]): Row[] =>
  [...rows].sort((a, b) => numberOf(a.ordinal) - numberOf(b.ordinal));

const byString = (a: unknown, b: unknown): number => {
  const left = String(a ?? '');
  const right = String(b ?? '');
  return left < right ? -1 : left > right ? 1 : 0;
};

const linkEndpointRows = (
  state: GroupState | undefined,
): Array<{ link: Row; from: Row; to: Row }> => {
  if (!state) return [];
  const contracts = new Map(state.contracts.map((row) => [String(row.id), row]));
  const rows: Array<{ link: Row; from: Row; to: Row }> = [];
  for (const link of state.links) {
    const from = contracts.get(String(link.fromId));
    const to = contracts.get(String(link.toId));
    if (!from || !to) continue;
    rows.push({ link, from, to });
  }
  return rows;
};

/**
 * 内存版 Neo4j 替身：写事务在提交前只修改 staged 副本，提交时按组原子替换；
 * 读语句在语句开始时捕获已提交视图，模拟 READ COMMITTED 的语句级可见性
 * （同一读事务内，语句之间提交的数据对后续语句可见）。
 */
class FakeEngine {
  private committed = new Map<string, GroupState>();
  private seq = 0;
  runInterceptor?: (info: RunInfo) => void | Promise<void>;
  readonly ops: RunInfo[] = [];
  openSessions = 0;

  private cloneCommitted(): Map<string, GroupState> {
    const view = new Map<string, GroupState>();
    for (const [name, state] of this.committed) view.set(name, cloneState(state));
    return view;
  }

  readonly session = {
    executeRead: async (work: (tx: any) => Promise<unknown>): Promise<unknown> => {
      const txId = `tx-${++this.seq}`;
      const tx = {
        run: async (cypher: string, params: Row = {}) =>
          this.runQuery(txId, 'read', cypher, params, new Map(), new Set()),
      };
      return await work(tx);
    },
    executeWrite: async (
      work: (tx: any) => Promise<unknown>,
      _options?: unknown,
    ): Promise<unknown> => {
      const txId = `tx-${++this.seq}`;
      const staged = new Map<string, GroupState>();
      for (const [name, state] of this.committed) staged.set(name, cloneState(state));
      const touched = new Set<string>();
      const tx = {
        run: async (cypher: string, params: Row = {}) =>
          this.runQuery(txId, 'write', cypher, params, staged, touched),
      };
      const result = await work(tx);
      const next = new Map<string, GroupState>();
      for (const [name, state] of this.committed) next.set(name, state);
      for (const groupName of touched) {
        const state = staged.get(groupName);
        if (state) next.set(groupName, cloneState(state));
        else next.delete(groupName);
      }
      this.committed = next;
      return result;
    },
  };

  async withSession<T>(work: (session: any) => Promise<T>): Promise<T> {
    this.openSessions += 1;
    try {
      return await work(this.session);
    } finally {
      this.openSessions -= 1;
    }
  }

  private async runQuery(
    txId: string,
    mode: 'read' | 'write',
    cypher: string,
    params: Row,
    stateMap: Map<string, GroupState>,
    touched: Set<string>,
  ): Promise<{ records: Array<{ keys: string[]; get: (key: string) => unknown }> }> {
    const kind = kindOf(cypher);
    const info: RunInfo = { txId, mode, kind, cypher, params };
    this.ops.push(info);
    // 读取语句在语句开始时固定视图；拦截器模拟语句执行期间的并发提交。
    const readView = mode === 'read' ? this.cloneCommitted() : stateMap;
    if (this.runInterceptor) await this.runInterceptor(info);
    if (mode === 'write') {
      this.applyWrite(kind, params, stateMap, touched);
      return { records: [] };
    }
    const rows = this.readRows(kind, cypher, params, readView);
    return { records: rows.map(toRecord) };
  }

  private applyWrite(
    kind: QueryKind,
    params: Row,
    staged: Map<string, GroupState>,
    touched: Set<string>,
  ): void {
    const groupName = String(params.groupName ?? '');
    touched.add(groupName);
    if (kind === 'delete') {
      staged.delete(groupName);
      return;
    }
    if (kind === 'createGroup') {
      staged.set(groupName, {
        group: cloneRow(params),
        snapshots: [],
        services: [],
        contracts: [],
        links: [],
      });
      return;
    }
    const state = staged.get(groupName);
    if (!state) throw new Error(`fake engine: group "${groupName}" missing during ${kind}`);
    if (kind === 'snapshots') {
      for (const row of (params.snapshots as Row[] | undefined) ?? []) {
        state.snapshots.push(cloneRow(row));
      }
      return;
    }
    if (kind === 'services') {
      for (const row of (params.services as Row[] | undefined) ?? []) {
        state.services.push(cloneRow(row));
      }
      return;
    }
    if (kind === 'contracts') {
      for (const row of (params.contracts as Row[] | undefined) ?? []) {
        state.contracts.push(cloneRow(row));
      }
      return;
    }
    if (kind === 'links') {
      for (const row of (params.links as Row[] | undefined) ?? []) {
        state.links.push(cloneRow(row));
      }
      return;
    }
    throw new Error(`fake engine: unexpected write kind ${kind}`);
  }

  private readRows(
    kind: QueryKind,
    cypher: string,
    params: Row,
    stateMap: Map<string, GroupState>,
  ): Row[] {
    const groupName = String(params.groupName ?? '');
    const state = stateMap.get(groupName);
    if (kind === 'readGroup') {
      return state?.group ? [cloneRow(state.group)] : [];
    }
    if (kind === 'readAssociation') {
      if (!state?.group) return [];
      const linkRows = linkEndpointRows(state)
        .map(({ link, from, to }) => ({
          fromRepo: from.repo,
          fromService: from.service ?? null,
          fromSymbolUid: from.symbolUid,
          fromFilePath: from.filePath,
          fromSymbolName: from.symbolName,
          fromSymbolRefJson: from.symbolRefJson,
          toRepo: to.repo,
          toService: to.service ?? null,
          toSymbolUid: to.symbolUid,
          toFilePath: to.filePath,
          toSymbolName: to.symbolName,
          toSymbolRefJson: to.symbolRefJson,
          matchType: link.matchType,
          confidence: link.confidence,
          contractId: link.contractId,
          linkFromRepo: link.fromRepo,
          linkToRepo: link.toRepo,
          serviceName: link.serviceName,
          type: link.type,
          ordinal: link.ordinal,
          degraded: link.degraded === true ? true : null,
        }))
        .sort((a, b) => numberOf(a.ordinal) - numberOf(b.ordinal));
      return [
        {
          ...cloneRow(state.group),
          snapshotRows: byOrdinal(state.snapshots).map(cloneRow),
          serviceRows: byOrdinal(state.services).map((service) => ({
            serviceName: service.serviceName,
            displayName: service.displayName,
            repo: service.repo,
            service: service.service ?? null,
            source: service.source ?? null,
            ordinal: service.ordinal,
          })),
          contractRows: byOrdinal(state.contracts).map((contract) => ({
            id: contract.id,
            ordinal: contract.ordinal,
            contractId: contract.contractId,
            type: contract.type,
            role: contract.role,
            repo: contract.repo,
            service: contract.service ?? null,
            symbolUid: contract.symbolUid,
            filePath: contract.filePath,
            symbolName: contract.symbolName,
            symbolRefJson: contract.symbolRefJson,
            confidence: contract.confidence,
            metaJson: contract.metaJson,
          })),
          linkRows,
        },
      ];
    }
    if (kind === 'readSnapshot') {
      if (!state?.group) return [];
      const snapshotLinks = linkEndpointRows(state).map(({ link, from, to }) => ({
        consumerRepo: from.repo,
        consumerRole: from.role,
        consumerSymbolUid: from.symbolUid,
        consumerFilePath: from.filePath,
        consumerType: from.type,
        providerRepo: to.repo,
        providerRole: to.role,
        providerSymbolUid: to.symbolUid,
        providerFilePath: to.filePath,
        providerSymbolName: to.symbolName,
        providerType: to.type,
        matchType: link.matchType,
        confidence: link.confidence,
        contractId: link.contractId,
        serviceName: link.serviceName ?? '',
      }));
      return [{ ...cloneRow(state.group), snapshotLinks }];
    }
    if (kind === 'readNeighbors') {
      const localRepo = String(params.localRepo ?? '');
      const uids = Array.isArray(params.uids) ? params.uids.map(String) : [];
      const upstream = cypher.includes('provider.repo = $localRepo');
      const rows: Row[] = [];
      for (const { link, from, to } of linkEndpointRows(state)) {
        if (upstream) {
          if (to.role !== 'provider' || to.repo !== localRepo) continue;
          if (!uids.includes(String(to.symbolUid))) continue;
          rows.push({
            neighborRepo: from.repo,
            neighborUid: from.symbolUid,
            neighborFilePath: from.filePath,
            matchType: link.matchType,
            confidence: link.confidence,
            contractId: link.contractId,
            contractType: from.type,
            serviceName: link.serviceName ?? '',
          });
        } else {
          if (from.role !== 'consumer' || from.repo !== localRepo) continue;
          if (!uids.includes(String(from.symbolUid))) continue;
          rows.push({
            neighborRepo: to.repo,
            neighborUid: to.symbolUid,
            neighborFilePath: to.filePath,
            matchType: link.matchType,
            confidence: link.confidence,
            contractId: link.contractId,
            contractType: to.type,
            serviceName: link.serviceName ?? '',
          });
        }
      }
      rows.sort(
        (a, b) =>
          numberOf(b.confidence) - numberOf(a.confidence) ||
          byString(a.neighborRepo, b.neighborRepo) ||
          byString(a.neighborUid, b.neighborUid) ||
          byString(a.contractId, b.contractId),
      );
      return rows;
    }
    if (kind === 'readCrossings') {
      const fromRepo = String(params.fromRepo ?? '');
      const rawLimit = params.limit;
      const limit =
        typeof rawLimit === 'number'
          ? rawLimit
          : rawLimit && typeof (rawLimit as { toNumber?: unknown }).toNumber === 'function'
            ? (rawLimit as { toNumber: () => number }).toNumber()
            : Number(rawLimit ?? 0);
      const rows: Row[] = [];
      for (const { link, from, to } of linkEndpointRows(state)) {
        if (from.role !== 'consumer' || to.role !== 'provider') continue;
        if (from.repo !== fromRepo) continue;
        rows.push({
          consumerUid: from.symbolUid,
          providerUid: to.symbolUid,
          consumerFile: from.filePath,
          providerFile: to.filePath,
          providerRepo: to.repo,
          providerName: to.symbolName,
          matchType: link.matchType,
          confidence: link.confidence,
          contractId: link.contractId,
          contractType: to.type,
          serviceName: link.serviceName ?? '',
        });
      }
      rows.sort(
        (a, b) =>
          numberOf(b.confidence) - numberOf(a.confidence) ||
          byString(a.contractId, b.contractId) ||
          byString(a.consumerUid, b.consumerUid) ||
          byString(a.providerUid, b.providerUid),
      );
      return rows.slice(0, Math.max(0, limit));
    }
    throw new Error(`fake engine: unexpected read kind ${kind}`);
  }

  inspect(groupName: string): {
    groups: number;
    snapshots: number;
    services: number;
    contracts: number;
    links: number;
    duplicateContractIds: number;
    duplicateLinks: number;
  } {
    const state = this.committed.get(groupName);
    if (!state) {
      return {
        groups: 0,
        snapshots: 0,
        services: 0,
        contracts: 0,
        links: 0,
        duplicateContractIds: 0,
        duplicateLinks: 0,
      };
    }
    const contractIds = state.contracts.map((row) => String(row.id));
    const linkKeys = state.links.map(
      (row) => `${String(row.fromId)}->${String(row.toId)}:${String(row.contractId)}`,
    );
    return {
      groups: state.group ? 1 : 0,
      snapshots: state.snapshots.length,
      services: state.services.length,
      contracts: state.contracts.length,
      links: state.links.length,
      duplicateContractIds: contractIds.length - new Set(contractIds).size,
      duplicateLinks: linkKeys.length - new Set(linkKeys).size,
    };
  }
}

let engine: FakeEngine;
let tmpHome: string;

const makeRegistry = (tag: string): ContractRegistry => {
  const provider: StoredContract = {
    contractId: `http::GET::/${tag}/orders`,
    type: 'http',
    role: 'provider',
    repo: 'app/api',
    service: `services/api-${tag}`,
    symbolUid: `Method:provider-${tag}`,
    symbolRef: { filePath: `src/provider-${tag}.ts`, name: `provider${tag}` },
    symbolName: `provider${tag}`,
    confidence: 0.9,
    meta: { tag, method: 'GET' },
  };
  const consumer: StoredContract = {
    contractId: `http::GET::/${tag}/orders`,
    type: 'http',
    role: 'consumer',
    repo: 'app/web',
    service: `services/web-${tag}`,
    symbolUid: `Method:consumer-${tag}`,
    symbolRef: { filePath: `src/consumer-${tag}.ts`, name: `consumer${tag}` },
    symbolName: `consumer${tag}`,
    confidence: 0.8,
    meta: { tag, method: 'GET', call: true },
  };
  return {
    version: 1,
    generatedAt: `2026-12-19T10:00:00.${tag.length.toString().padStart(3, '0')}Z`,
    repoSnapshots: {
      'app/web': {
        indexedAt: `2026-12-18T10:00:00.000Z`,
        lastCommit: `web-${tag}`,
      },
      'app/api': {
        indexedAt: `2026-12-18T11:00:00.000Z`,
        lastCommit: `api-${tag}`,
      },
    },
    missingRepos: [],
    unreadableRepos: [],
    suppressedMatchStages: [],
    services: [
      {
        serviceName: `svc-web-${tag}`,
        displayName: `Web ${tag}`,
        repo: 'app/web',
        service: `services/web-${tag}`,
        source: 'repo',
      },
      {
        serviceName: `svc-api-${tag}`,
        displayName: `API ${tag}`,
        repo: 'app/api',
        service: `services/api-${tag}`,
      },
    ],
    contracts: [provider, consumer],
    crossLinks: [
      {
        from: {
          repo: 'app/web',
          service: consumer.service,
          symbolUid: consumer.symbolUid,
          symbolRef: consumer.symbolRef,
        },
        to: {
          repo: 'app/api',
          service: provider.service,
          symbolUid: provider.symbolUid,
          symbolRef: provider.symbolRef,
        },
        type: 'http',
        contractId: provider.contractId,
        matchType: 'exact',
        confidence: 0.9,
        serviceName: `svc-api-${tag}`,
      },
    ],
  };
};

const writeGroupYaml = (home: string, name: string): void => {
  const groupDir = path.join(home, 'groups', name);
  fs.mkdirSync(groupDir, { recursive: true });
  fs.writeFileSync(
    path.join(groupDir, 'group.yaml'),
    'version: 1\nname: shop\nrepos:\n  app/web: web\n  app/api: api\n',
    'utf8',
  );
};

beforeEach(() => {
  mocks.withNeo4jSession.mockClear();
  engine = new FakeEngine();
  mocks.state.engine = engine;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-neo4j-concurrency-'));
  vi.stubEnv('GITNEXUS_HOME', tmpHome);
  vi.stubEnv('GITNEXUS_STORAGE_BACKEND', 'neo4j');
});

afterEach(() => {
  vi.unstubAllEnvs();
  mocks.state.engine = null;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('Neo4j 组关联并发替换与快照一致性', () => {
  it('全量替换会原子清理旧节点/关系，读回与写入完全一致', async () => {
    const oldReg = makeRegistry('old');
    await replaceGroupAssociation('shop', oldReg);
    expect(await readGroupAssociation('shop')).toStrictEqual(oldReg);
    expect(engine.inspect('shop')).toMatchObject({
      groups: 1,
      snapshots: 2,
      services: 2,
      contracts: 2,
      links: 1,
      duplicateContractIds: 0,
      duplicateLinks: 0,
    });

    const newReg = makeRegistry('new');
    await replaceGroupAssociation('shop', newReg);
    expect(await readGroupAssociation('shop')).toStrictEqual(newReg);
    expect(engine.inspect('shop')).toEqual({
      groups: 1,
      snapshots: 2,
      services: 2,
      contracts: 2,
      links: 1,
      duplicateContractIds: 0,
      duplicateLinks: 0,
    });
  });

  it('同组并发替换：写入进行中读取旧快照，最后提交者胜出且无重复', async () => {
    const oldReg = makeRegistry('old');
    await replaceGroupAssociation('shop', oldReg);
    const v1 = makeRegistry('v1');
    const v2 = makeRegistry('v2');

    const firstTx = deferred<void>();
    const releaseFirst = deferred<void>();
    let firstWriteTx = '';
    engine.runInterceptor = async (info) => {
      if (info.mode !== 'write') return;
      if (info.kind === 'delete' && info.params.groupName === 'shop' && !firstWriteTx) {
        firstWriteTx = info.txId;
        return;
      }
      if (info.txId === firstWriteTx && info.kind === 'links') {
        firstTx.resolve();
        await releaseFirst.promise;
      }
    };

    const first = replaceGroupAssociation('shop', v1);
    await firstTx.promise;
    // 第一个事务停在提交前，读取方只能看到完整旧快照。
    expect(await readGroupAssociation('shop')).toStrictEqual(oldReg);
    expect(engine.inspect('shop')).toMatchObject({
      groups: 1,
      contracts: 2,
      links: 1,
      duplicateContractIds: 0,
      duplicateLinks: 0,
    });

    await replaceGroupAssociation('shop', v2);
    expect(await readGroupAssociation('shop')).toStrictEqual(v2);

    releaseFirst.resolve();
    await first;
    const final = await readGroupAssociation('shop');
    expect(final).toStrictEqual(v1);
    expect(engine.inspect('shop')).toEqual({
      groups: 1,
      snapshots: 2,
      services: 2,
      contracts: 2,
      links: 1,
      duplicateContractIds: 0,
      duplicateLinks: 0,
    });
  });

  it('同组真正并发提交后最终状态必为某一次完整写入，无重复节点/关系', async () => {
    await replaceGroupAssociation('group-c', makeRegistry('seed'));
    const v1 = makeRegistry('race1');
    const v2 = makeRegistry('race2');

    await Promise.all([
      replaceGroupAssociation('group-c', v1),
      replaceGroupAssociation('group-c', v2),
    ]);

    const final = await readGroupAssociation('group-c');
    expect([v1, v2]).toContainEqual(final);
    expect(engine.inspect('group-c')).toEqual({
      groups: 1,
      snapshots: 2,
      services: 2,
      contracts: 2,
      links: 1,
      duplicateContractIds: 0,
      duplicateLinks: 0,
    });
  });

  it('写入中途失败回滚：旧快照完整可读，不出现半成品，首次组写入失败不落地', async () => {
    const oldReg = makeRegistry('stable');
    await replaceGroupAssociation('shop', oldReg);
    const failing = makeRegistry('broken');
    const failingGroups = new Set(['shop', 'fresh']);
    const txGroup = new Map<string, string>();
    engine.runInterceptor = async (info) => {
      if (info.mode !== 'write') return;
      if (info.kind === 'delete') txGroup.set(info.txId, String(info.params.groupName));
      const groupName = txGroup.get(info.txId) ?? '';
      if (info.kind === 'links' && failingGroups.has(groupName)) {
        throw new Error('simulated write failure');
      }
    };

    await expect(replaceGroupAssociation('shop', failing)).rejects.toThrow(
      /simulated write failure/,
    );
    expect(await readGroupAssociation('shop')).toStrictEqual(oldReg);
    expect(engine.inspect('shop')).toEqual({
      groups: 1,
      snapshots: 2,
      services: 2,
      contracts: 2,
      links: 1,
      duplicateContractIds: 0,
      duplicateLinks: 0,
    });

    const neighbors = await queryAssociationNeighborRows('shop', {
      localRepo: 'app/web',
      uids: ['Method:consumer-stable'],
      direction: 'downstream',
    });
    expect(neighbors).toHaveLength(1);
    expect(neighbors[0].neighborUid).toBe('Method:provider-stable');
    expect(neighbors[0].contractId).toContain('stable');
    const crossings = await queryAssociationCrossingsFrom('shop', 'app/web', 10);
    expect(crossings).toHaveLength(1);
    expect(crossings[0].contractId).toContain('stable');

    await expect(replaceGroupAssociation('fresh', failing)).rejects.toThrow(
      /simulated write failure/,
    );
    expect(await readGroupAssociation('fresh')).toBeNull();
    expect(engine.inspect('fresh').groups).toBe(0);
  });

  it('同步进行中 GroupService 读取只看到完整旧快照，完成后看到完整新快照', async () => {
    writeGroupYaml(tmpHome, 'shop');
    const oldReg = makeRegistry('svc-old');
    await replaceGroupAssociation('shop', oldReg);
    const newReg = makeRegistry('svc-new');

    const started = deferred<void>();
    const release = deferred<void>();
    let writeTx = '';
    engine.runInterceptor = async (info) => {
      if (info.mode !== 'write') return;
      if (info.kind === 'delete' && info.params.groupName === 'shop' && !writeTx) {
        writeTx = info.txId;
        return;
      }
      if (info.txId === writeTx && info.kind === 'links') {
        started.resolve();
        await release.promise;
      }
    };

    const writing = replaceGroupAssociation('shop', newReg);
    await started.promise;
    const service = new GroupService({} as any);
    const during = (await service.groupContracts({ name: 'shop' })) as Record<string, any>;
    expect(during.error).toBeUndefined();
    expect(during.contracts).toEqual(oldReg.contracts);
    expect(during.crossLinks).toEqual(oldReg.crossLinks);
    expect(during.services).toEqual(oldReg.services);

    release.resolve();
    await writing;
    const after = (await service.groupContracts({ name: 'shop' })) as Record<string, any>;
    expect(after.error).toBeUndefined();
    expect(after.contracts).toEqual(newReg.contracts);
    expect(after.crossLinks).toEqual(newReg.crossLinks);
    expect(after.services).toEqual(newReg.services);
  });

  it('不同组并发写入互不影响，查询按组隔离', async () => {
    const oldA = makeRegistry('oldA');
    const oldB = makeRegistry('oldB');
    await replaceGroupAssociation('group-a', oldA);
    await replaceGroupAssociation('group-b', oldB);
    const newA = makeRegistry('newA');
    const newB = makeRegistry('newB');

    const aStarted = deferred<void>();
    const aRelease = deferred<void>();
    let aTx = '';
    engine.runInterceptor = async (info) => {
      if (info.mode !== 'write') return;
      if (info.kind === 'delete' && info.params.groupName === 'group-a' && !aTx) {
        aTx = info.txId;
        return;
      }
      if (info.txId === aTx && info.kind === 'links') {
        aStarted.resolve();
        await aRelease.promise;
      }
    };

    const writingA = replaceGroupAssociation('group-a', newA);
    await aStarted.promise;
    await replaceGroupAssociation('group-b', newB);

    expect(await readGroupAssociation('group-b')).toStrictEqual(newB);
    expect(await readGroupAssociation('group-a')).toStrictEqual(oldA);

    const aNeighbors = await queryAssociationNeighborRows('group-a', {
      localRepo: 'app/web',
      uids: ['Method:consumer-oldA'],
      direction: 'downstream',
    });
    expect(aNeighbors).toHaveLength(1);
    expect(aNeighbors[0].neighborUid).toBe('Method:provider-oldA');
    const bNeighbors = await queryAssociationNeighborRows('group-b', {
      localRepo: 'app/web',
      uids: ['Method:consumer-newB'],
      direction: 'downstream',
    });
    expect(bNeighbors).toHaveLength(1);
    expect(bNeighbors[0].neighborUid).toBe('Method:provider-newB');
    const bCrossings = await queryAssociationCrossingsFrom('group-b', 'app/web', 10);
    expect(bCrossings).toHaveLength(1);
    expect(bCrossings[0].contractId).toContain('newB');
    expect(await queryAssociationCrossingsFrom('group-a', 'app/web', 10)).toHaveLength(1);

    aRelease.resolve();
    await writingA;
    expect(await readGroupAssociation('group-a')).toStrictEqual(newA);
    expect(await readGroupAssociation('group-b')).toStrictEqual(newB);
    expect(engine.inspect('group-a')).toMatchObject({
      groups: 1,
      contracts: 2,
      links: 1,
      duplicateContractIds: 0,
      duplicateLinks: 0,
    });
    expect(engine.inspect('group-b')).toMatchObject({
      groups: 1,
      contracts: 2,
      links: 1,
      duplicateContractIds: 0,
      duplicateLinks: 0,
    });
  });

  it('单条组合读取语句在同步事务于语句期间提交时仍返回完整旧快照', async () => {
    const oldReg = makeRegistry('read-old');
    await replaceGroupAssociation('shop', oldReg);
    const newReg = makeRegistry('read-new');
    let committedDuringRead = false;
    engine.runInterceptor = async (info) => {
      if (info.mode !== 'read' || info.kind !== 'readAssociation' || committedDuringRead) return;
      committedDuringRead = true;
      await replaceGroupAssociation('shop', newReg);
    };

    const result = await readGroupAssociation('shop');

    expect(committedDuringRead).toBe(true);
    expect(result).toStrictEqual(oldReg);
    const readOps = engine.ops.filter((op) => op.mode === 'read');
    expect(readOps).toHaveLength(1);
    expect(readOps.map((op) => op.kind)).toEqual(['readAssociation']);
    expect(readOps[0].params).toEqual({ groupName: 'shop' });
    expect(engine.openSessions).toBe(0);
    expect(await readGroupAssociation('shop')).toStrictEqual(newReg);
  });

  it('FakeEngine 模拟 READ COMMITTED 语句级可见性：同一读事务内语句间提交对后续语句可见', async () => {
    const oldReg = makeRegistry('stmt-old');
    await replaceGroupAssociation('shop', oldReg);
    const newReg = makeRegistry('stmt-new');

    await mocks.withNeo4jSession(async (session) => {
      await session.executeRead(async (tx) => {
        const first = await tx.run(
          'MATCH (g:Group {groupName: $groupName}) RETURN g.version AS version',
          { groupName: 'shop' },
        );
        await replaceGroupAssociation('shop', newReg);
        const second = await tx.run(
          'MATCH (g:Group {groupName: $groupName}) RETURN g.version AS version',
          { groupName: 'shop' },
        );
        expect(first.records[0].get('generatedAt')).toBe(oldReg.generatedAt);
        expect(second.records[0].get('generatedAt')).toBe(newReg.generatedAt);
      });
    });
    expect(engine.openSessions).toBe(0);
  });

  it('openGroupAssociation 打开时单次读取内存快照，后续查询不再访问数据库且 close 幂等', async () => {
    const oldReg = makeRegistry('snap-old');
    await replaceGroupAssociation('shop', oldReg);
    const newReg = makeRegistry('snap-new');
    const groupDir = path.join(tmpHome, 'groups', 'shop');
    let committedDuringSnapshot = false;
    engine.runInterceptor = async (info) => {
      if (info.mode !== 'read' || info.kind !== 'readSnapshot' || committedDuringSnapshot) return;
      committedDuringSnapshot = true;
      await replaceGroupAssociation('shop', newReg);
    };

    const source = await openGroupAssociation('shop', groupDir);
    if ('error' in source) throw new Error(source.error);
    expect(committedDuringSnapshot).toBe(true);
    expect(source.kind).toBe('neo4j');
    expect(source.meta.generatedAt).toBe(oldReg.generatedAt);

    const firstNeighbors = await queryAssociationNeighbors(source, {
      localRepo: 'app/web',
      uids: ['Method:consumer-snap-old'],
      direction: 'downstream',
    });
    expect(firstNeighbors).toHaveLength(1);
    expect(firstNeighbors[0].neighborUid).toBe('Method:provider-snap-old');

    const secondNeighbors = await queryAssociationNeighbors(source, {
      localRepo: 'app/web',
      uids: ['Method:consumer-snap-new'],
      direction: 'downstream',
    });
    expect(secondNeighbors).toEqual([]);
    const oldCrossings = await querySourceCrossings(source, 'app/web', 10);
    expect(oldCrossings).toHaveLength(1);
    expect(oldCrossings[0].contractId).toContain('snap-old');

    const readOps = engine.ops.filter((op) => op.mode === 'read');
    expect(readOps).toHaveLength(1);
    expect(readOps.map((op) => op.kind)).toEqual(['readSnapshot']);
    expect(readOps[0].params).toEqual({ groupName: 'shop' });
    expect(engine.openSessions).toBe(0);

    const opsBeforeClose = engine.ops.length;
    await closeGroupAssociation(source);
    await closeGroupAssociation(source);
    expect(engine.ops).toHaveLength(opsBeforeClose);
    expect(engine.openSessions).toBe(0);

    const reopened = await openGroupAssociation('shop', groupDir);
    if ('error' in reopened) throw new Error(reopened.error);
    expect(reopened.meta.generatedAt).toBe(newReg.generatedAt);
    const newNeighbors = await queryAssociationNeighbors(reopened, {
      localRepo: 'app/web',
      uids: ['Method:consumer-snap-new'],
      direction: 'downstream',
    });
    expect(newNeighbors).toHaveLength(1);
    expect(newNeighbors[0].neighborUid).toBe('Method:provider-snap-new');
    const newCrossings = await querySourceCrossings(reopened, 'app/web', 10);
    expect(newCrossings).toHaveLength(1);
    expect(newCrossings[0].contractId).toContain('snap-new');
    const allReadOps = engine.ops.filter((op) => op.mode === 'read');
    expect(allReadOps).toHaveLength(2);
    expect(allReadOps.map((op) => op.kind)).toEqual(['readSnapshot', 'readSnapshot']);
    await closeGroupAssociation(reopened);
    expect(engine.ops.filter((op) => op.mode === 'read')).toHaveLength(2);
    expect(engine.openSessions).toBe(0);
  });

  it('未同步组打开快照不遗留会话，首次读取异常包装脱敏错误', async () => {
    const missing = await openGroupAssociation(
      'ghost',
      path.join(tmpHome, 'groups', 'ghost'),
    );

    expect('error' in missing && missing.error).toContain('ghost');
    const ghostReadOps = engine.ops.filter((op) => op.mode === 'read');
    expect(ghostReadOps).toHaveLength(1);
    expect(ghostReadOps[0].kind).toBe('readSnapshot');
    expect(ghostReadOps[0].params).toEqual({ groupName: 'ghost' });
    expect(engine.openSessions).toBe(0);

    engine.runInterceptor = async (info) => {
      if (info.mode === 'read' && info.kind === 'readSnapshot') {
        throw new Error('simulated read failure');
      }
    };
    await expect(openGroupAssociationSnapshot('ghost')).rejects.toThrow(
      /Failed to read Neo4j group association.*ghost.*simulated read failure/,
    );
    expect(engine.openSessions).toBe(0);
    expect(engine.ops.filter((op) => op.mode === 'read')).toHaveLength(2);
  });
});
