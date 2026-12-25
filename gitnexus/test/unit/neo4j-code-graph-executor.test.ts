import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const executeReadCypherMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/core/neo4j/read-adapter.js', () => ({
  executeReadCypher: executeReadCypherMock,
}));

import { createNeo4jCodeGraphExecutor } from '../../src/core/neo4j/code-graph-executor.js';
import {
  CONTAINING_FILES_QUERY,
  CONTAINING_QUERY,
  HANDLES_ROUTE_QUERY,
  RESOLVE_BY_NAME_QUERY,
  RESOLVE_IN_EXACT_MODULE_QUERY,
  RESOLVE_IN_MODULE_QUERY,
  HttpRouteExtractor,
} from '../../src/core/group/extractors/http-route-extractor.js';
import {
  RESOLVE_GENERATED_SYMBOL_QUERY,
  RESOLVE_METHOD_QUERY,
} from '../../src/core/group/extractors/graphql-extractor.js';
import {
  CUSTOM_CONTRACT_RESOLVE_QUERY,
  ManifestExtractor,
} from '../../src/core/group/extractors/manifest-extractor.js';
import { IncludeExtractor } from '../../src/core/group/extractors/include-extractor.js';
import type { GroupManifestLink, RepoHandle } from '../../src/core/group/types.js';

const REPO_ID = 'Repo-A';

const makeRepo = (repoPath: string): RepoHandle => ({
  id: 'test-repo',
  path: 'test/repo',
  repoPath,
  storagePath: path.join(repoPath, '.gitnexus'),
});

const lastCall = (): [string, Record<string, unknown>] => {
  const call = executeReadCypherMock.mock.calls.at(-1);
  if (!call) throw new Error('executeReadCypher was not called');
  return call as [string, Record<string, unknown>];
};

const countRepoScopes = (cypher: string): number =>
  (cypher.match(/\{repoId: \$repoId\}/g) ?? []).length;

describe('createNeo4jCodeGraphExecutor', () => {
  beforeEach(() => {
    executeReadCypherMock.mockReset();
    executeReadCypherMock.mockResolvedValue([]);
  });

  it('rejects an empty or missing repoId', () => {
    expect(() => createNeo4jCodeGraphExecutor('')).toThrow(/repoId/);
    expect(() => createNeo4jCodeGraphExecutor('   ')).toThrow(/repoId/);
  });

  it('translates CodeRelation wrappers and scopes every node for HANDLES_ROUTE_QUERY', async () => {
    const executor = createNeo4jCodeGraphExecutor(REPO_ID);

    await executor(HANDLES_ROUTE_QUERY);

    const [cypher, params] = lastCall();
    expect(cypher).toContain(
      '(handlerFile:File {repoId: $repoId})-[r:HANDLES_ROUTE]->(route:Route {repoId: $repoId})',
    );
    expect(cypher).not.toContain('CodeRelation');
    expect(cypher).toContain('r.reason AS routeSource');
    expect(cypher).toContain('route.handlerSymbolId AS handlerSymbolId');
    expect(countRepoScopes(cypher)).toBe(2);
    expect(params).toEqual({ repoId: REPO_ID });
  });

  it('translates and scopes the FETCHES query invoked by HttpRouteExtractor', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-neo4j-http-'));
    try {
      executeReadCypherMock.mockResolvedValue([]);
      const executor = createNeo4jCodeGraphExecutor(REPO_ID);

      await new HttpRouteExtractor().extract(executor, tmpDir, makeRepo(tmpDir));

      const translatedQueries = executeReadCypherMock.mock.calls.map(([query]) => String(query));
      const fetches = translatedQueries.find((query) => query.includes('[r:FETCHES]'));
      expect(fetches).toBeDefined();
      expect(fetches).toContain(
        '(callerFile:File {repoId: $repoId})-[r:FETCHES]->(route:Route {repoId: $repoId})',
      );
      expect(fetches).not.toContain('CodeRelation');
      expect(fetches).toContain('r.reason AS fetchReason');

      for (const [, params] of executeReadCypherMock.mock.calls) {
        expect(params).toEqual({ repoId: REPO_ID });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('scopes every UNION ALL branch and translates labels()/offset(id()) for CONTAINING_QUERY', async () => {
    const executor = createNeo4jCodeGraphExecutor(REPO_ID);

    await executor(CONTAINING_QUERY, { filePath: 'src/a.ts' });

    const [cypher, params] = lastCall();
    expect(cypher).toContain('(sym:Function {repoId: $repoId})');
    expect(cypher).toContain('(sym:Method {repoId: $repoId})');
    expect(cypher).toContain('(sym:CodeElement {repoId: $repoId})');
    expect(cypher).toContain('(sym:Constructor {repoId: $repoId})');
    expect(countRepoScopes(cypher)).toBe(4);
    expect(cypher).toContain('UNION ALL');
    expect(cypher).toContain("head([l IN labels(sym) WHERE l <> 'CodeNode']) AS labels");
    expect(cypher).toContain('coalesce(sym.startLine, 0) AS ord');
    expect(cypher).not.toContain('offset(');
    expect(cypher).not.toContain('id(sym)');
    expect(cypher).not.toContain('labels(sym) IN');
    expect(params).toEqual({ filePath: 'src/a.ts', repoId: REPO_ID });
  });

  it('keeps UNWIND and scopes all branches for CONTAINING_FILES_QUERY', async () => {
    const executor = createNeo4jCodeGraphExecutor(REPO_ID);
    const filePaths = ['src/a.ts', 'src/b.ts'];

    await executor(CONTAINING_FILES_QUERY, { filePaths });

    const [cypher, params] = lastCall();
    expect(cypher).toContain('UNWIND $filePaths AS fp MATCH (sym:Function {repoId: $repoId})');
    expect(countRepoScopes(cypher)).toBe(4);
    expect(cypher).toContain('sym.filePath = fp');
    expect(cypher).toContain("head([l IN labels(sym) WHERE l <> 'CodeNode']) AS labels");
    expect(params).toEqual({ filePaths, repoId: REPO_ID });
  });

  it('translates HTTP resolve queries into label-scoped UNION branches for index lookups', async () => {
    const executor = createNeo4jCodeGraphExecutor(REPO_ID);

    await executor(RESOLVE_BY_NAME_QUERY, { name: 'handler' });
    let [cypher, params] = lastCall();
    expect(cypher).toContain('(n:Function {repoId: $repoId})');
    expect(cypher).toContain('(n:Method {repoId: $repoId})');
    expect(cypher).toContain('(n:CodeElement {repoId: $repoId})');
    expect(cypher).not.toContain('(n {repoId: $repoId})');
    expect(cypher).not.toContain('any(l IN labels(n)');
    expect(countRepoScopes(cypher)).toBe(3);
    expect(cypher).toContain('\nUNION\n');
    expect(cypher).not.toContain('UNION ALL');
    expect(cypher.match(/LIMIT 2/g)).toHaveLength(3);
    expect(cypher).toContain("n.name = $name AND n.filePath <> ''");
    expect(params).toEqual({ name: 'handler', repoId: REPO_ID });

    await executor(RESOLVE_IN_MODULE_QUERY, { name: 'handler', fileDot: 'src/h.', fileSlash: 'src/h/' });
    [cypher, params] = lastCall();
    expect(cypher).toContain(
      'n.name = $name AND (n.filePath STARTS WITH $fileDot OR n.filePath STARTS WITH $fileSlash)',
    );
    expect(countRepoScopes(cypher)).toBe(3);
    expect(cypher).toContain('\nUNION\n');
    expect(params).toEqual({
      name: 'handler',
      fileDot: 'src/h.',
      fileSlash: 'src/h/',
      repoId: REPO_ID,
    });

    await executor(RESOLVE_IN_EXACT_MODULE_QUERY, {
      name: 'handler',
      filePaths: ['src/h.ts', 'src/h/index.ts'],
    });
    [cypher, params] = lastCall();
    expect(cypher).toContain('n.filePath IN $filePaths');
    expect(countRepoScopes(cypher)).toBe(3);
    expect(params).toEqual({
      name: 'handler',
      filePaths: ['src/h.ts', 'src/h/index.ts'],
      repoId: REPO_ID,
    });
  });

  it('translates GraphQL and manifest exported query constants with scoped nodes', async () => {
    const executor = createNeo4jCodeGraphExecutor(REPO_ID);

    await executor(RESOLVE_METHOD_QUERY, { name: 'fetchWidget', filePath: 'src/w.ts', startLine: 4 });
    let [cypher, params] = lastCall();
    expect(cypher).toContain('(n {repoId: $repoId})');
    expect(cypher).toContain(
      "any(l IN labels(n) WHERE l IN ['Method', 'Function', 'Property', 'CodeElement'])",
    );
    expect(cypher).toContain('n.startLine = $startLine');
    expect(cypher).toContain('ORDER BY n.id ASC');
    expect(cypher).toContain('LIMIT 2');
    expect(params).toEqual({
      name: 'fetchWidget',
      filePath: 'src/w.ts',
      startLine: 4,
      repoId: REPO_ID,
    });

    await executor(RESOLVE_GENERATED_SYMBOL_QUERY, { name: 'GetWidget' });
    [cypher, params] = lastCall();
    expect(cypher).toContain(
      "any(l IN labels(n) WHERE l IN ['Const', 'Variable', 'Function', 'Method', 'CodeElement'])",
    );
    expect(cypher).toContain('LIMIT 2');
    expect(params).toEqual({ name: 'GetWidget', repoId: REPO_ID });

    await executor(CUSTOM_CONTRACT_RESOLVE_QUERY, { symbolName: 'Expression' });
    [cypher, params] = lastCall();
    expect(cypher).toContain('(n {repoId: $repoId})');
    expect(cypher).toContain("'Macro'");
    expect(cypher).toContain("'Union'");
    expect(cypher).toContain('ORDER BY n.filePath ASC, n.id ASC');
    expect(cypher).toContain('LIMIT 1');
    expect(params).toEqual({ symbolName: 'Expression', repoId: REPO_ID });
  });

  it('scopes every node in multi-node, OPTIONAL MATCH and UNION queries while keeping clauses', async () => {
    const executor = createNeo4jCodeGraphExecutor(REPO_ID);

    const optionalQuery = `
MATCH (a:File)-[r:CodeRelation {type: 'FETCHES'}]->(b:Route)
OPTIONAL MATCH (b)-[r2:CodeRelation {type: 'HANDLES_ROUTE'}]->(c:Route)
WHERE c.name = $name
RETURN a.id AS aId, b.id AS bId, c.id AS cId`;
    await executor(optionalQuery, { name: '/api/orders' });
    const [cypher, params] = lastCall();
    expect(cypher).toContain('(a:File {repoId: $repoId})-[r:FETCHES]->(b:Route {repoId: $repoId})');
    expect(cypher).toContain(
      'OPTIONAL MATCH (b {repoId: $repoId})-[r2:HANDLES_ROUTE]->(c:Route {repoId: $repoId})',
    );
    expect(countRepoScopes(cypher)).toBe(4);
    expect(params).toEqual({ name: '/api/orders', repoId: REPO_ID });

    const unionQuery = `MATCH (a:Function) WHERE a.filePath STARTS WITH $prefix
RETURN DISTINCT a.id AS uid ORDER BY uid ASC LIMIT 5
UNION ALL
MATCH (b:Method) WHERE b.filePath IN $files
RETURN DISTINCT b.id AS uid ORDER BY uid ASC LIMIT 5`;
    await executor(unionQuery, { prefix: 'src/', files: ['src/b.ts'] });
    const [unionCypher, unionParams] = lastCall();
    expect(unionCypher).toContain('(a:Function {repoId: $repoId})');
    expect(unionCypher).toContain('(b:Method {repoId: $repoId})');
    expect(unionCypher).toContain('a.filePath STARTS WITH $prefix');
    expect(unionCypher).toContain('b.filePath IN $files');
    expect(unionCypher).toContain('RETURN DISTINCT a.id AS uid ORDER BY uid ASC LIMIT 5');
    expect(unionCypher).toContain('UNION ALL');
    expect(countRepoScopes(unionCypher)).toBe(2);
    expect(unionParams).toEqual({
      prefix: 'src/',
      files: ['src/b.ts'],
      repoId: REPO_ID,
    });
  });

  it('translates scalar labels(), offset(id()) and preserves string literals', async () => {
    const executor = createNeo4jCodeGraphExecutor(REPO_ID);

    await executor(
      `MATCH (n:Function) WHERE n.filePath =~ '^.*//(x|y)$' RETURN labels(n) AS label ORDER BY offset(id(n)) ASC`,
    );
    const [cypher] = lastCall();
    expect(cypher).toContain("(n:Function {repoId: $repoId})");
    expect(cypher).toContain("n.filePath =~ '^.*//(x|y)$'");
    expect(cypher).toContain("head([l IN labels(n) WHERE l <> 'CodeNode']) AS label");
    expect(cypher).toContain('ORDER BY coalesce(n.startLine, 0) ASC');
    expect(cypher).not.toContain('offset(');
    expect(cypher).not.toContain('id(n)');
  });

  it('forwards parameters unchanged, never interpolates them, and enforces executor repoId', async () => {
    const executor = createNeo4jCodeGraphExecutor(REPO_ID);
    const hostile = "src/' OR 1=1 //";
    const inputParams = { name: hostile, filePath: hostile, repoId: 'attacker-repo' };

    await executor(RESOLVE_BY_NAME_QUERY, inputParams);

    const [cypher, params] = lastCall();
    expect(cypher).not.toContain(hostile);
    expect(cypher).not.toContain('attacker-repo');
    expect(params).toEqual({ name: hostile, filePath: hostile, repoId: REPO_ID });
    expect(inputParams).toEqual({ name: hostile, filePath: hostile, repoId: 'attacker-repo' });
  });

  it('maps plain rows and driver-like records to Record<string, unknown>[]', async () => {
    const executor = createNeo4jCodeGraphExecutor(REPO_ID);

    executeReadCypherMock.mockResolvedValueOnce([
      { uid: 'u1', name: 'handler', filePath: 'src/a.ts' },
    ]);
    await expect(executor(RESOLVE_BY_NAME_QUERY, { name: 'handler' })).resolves.toEqual([
      { uid: 'u1', name: 'handler', filePath: 'src/a.ts' },
    ]);

    const values = { uid: 'u2', name: 'other', filePath: 'src/b.ts' };
    executeReadCypherMock.mockResolvedValueOnce([
      {
        keys: Object.keys(values),
        get: (key: string) => values[key as keyof typeof values],
      },
    ]);
    await expect(executor(RESOLVE_BY_NAME_QUERY, { name: 'other' })).resolves.toEqual([values]);
  });

  it('propagates read adapter failures without swallowing them', async () => {
    const executor = createNeo4jCodeGraphExecutor(REPO_ID);
    executeReadCypherMock.mockRejectedValueOnce(new Error('Neo4j read failed'));

    await expect(executor(HANDLES_ROUTE_QUERY)).rejects.toThrow('Neo4j read failed');
  });

  it('translates the IncludeExtractor graph provider query and scopes File', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-neo4j-include-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'include'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'include', 'view.h'), '#pragma once\nint value;\n');
      executeReadCypherMock.mockImplementation(async (cypher: string) => {
        if (String(cypher).includes('=~')) {
          return [{ filePath: 'include/view.h', fileId: 'File:include/view.h' }];
        }
        return [];
      });

      const contracts = await new IncludeExtractor().extract(
        createNeo4jCodeGraphExecutor(REPO_ID),
        tmpDir,
        makeRepo(tmpDir),
      );

      const graphCall = executeReadCypherMock.mock.calls.find(([cypher]) =>
        String(cypher).includes('=~'),
      );
      expect(graphCall).toBeDefined();
      const [cypher, params] = graphCall as [string, Record<string, unknown>];
      expect(cypher).toContain('(f:File {repoId: $repoId})');
      expect(cypher).toContain('f.filePath =~');
      expect(cypher).toContain('(h|hpp|hxx|hh|cuh)$');
      expect(cypher).not.toContain('labels(n) IN');
      expect(params).toEqual({ repoId: REPO_ID });
      expect(contracts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            contractId: 'include::include/view.h',
            role: 'provider',
            symbolUid: 'File:include/view.h',
            meta: { source: 'graph' },
          }),
        ]),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('translates every dynamic manifest query branch with repo-scoped nodes', async () => {
    const links: GroupManifestLink[] = [
      { from: 'repo-a', to: 'repo-b', type: 'http', contract: 'GET::/api/orders', role: 'provider' },
      { from: 'repo-a', to: 'repo-b', type: 'topic', contract: 'employee.hired', role: 'provider' },
      { from: 'repo-a', to: 'repo-b', type: 'grpc', contract: 'auth.AuthService/Login', role: 'provider' },
      { from: 'repo-a', to: 'repo-b', type: 'grpc', contract: 'auth.AuthService', role: 'provider' },
      { from: 'repo-a', to: 'repo-b', type: 'thrift', contract: 'pkg.Svc', role: 'provider' },
      { from: 'repo-a', to: 'repo-b', type: 'lib', contract: 'react', role: 'provider' },
      { from: 'repo-a', to: 'repo-b', type: 'include', contract: 'map/base/view.h', role: 'provider' },
      { from: 'repo-a', to: 'repo-b', type: 'custom', contract: 'mathlex::Expression', role: 'provider' },
    ];
    const executors = new Map([
      ['repo-a', createNeo4jCodeGraphExecutor('repo-a')],
      ['repo-b', createNeo4jCodeGraphExecutor('repo-b')],
    ]);
    executeReadCypherMock.mockImplementation(async () => [
      { uid: 'resolved-uid', name: 'resolved', filePath: 'src/resolved.ts' },
    ]);

    const result = await new ManifestExtractor().extractFromManifest(links, executors);

    expect(result.contracts).toHaveLength(links.length * 2);
    for (const contract of result.contracts) {
      expect(contract.symbolUid).toBe('resolved-uid');
      expect(contract.symbolRef).toMatchObject({
        filePath: 'src/resolved.ts',
        name: 'resolved',
      });
    }

    const calls = executeReadCypherMock.mock.calls as Array<
      [string, Record<string, unknown>]
    >;
    for (const [cypher, params] of calls) {
      expect(cypher).not.toContain('CodeRelation');
      expect(cypher).not.toContain('labels(n) IN');
      expect(cypher).toContain('$repoId');
      expect(['repo-a', 'repo-b']).toContain(params.repoId);
      expect(cypher).not.toContain('repo-a');
      expect(cypher).not.toContain('repo-b');
    }

    const findCall = (predicate: (cypher: string, params: Record<string, unknown>) => boolean) => {
      const call = calls.find(([cypher, params]) => predicate(cypher, params));
      expect(call).toBeDefined();
      return call as [string, Record<string, unknown>];
    };

    const [httpCypher, httpParams] = findCall((cypher) => cypher.includes('[r:HANDLES_ROUTE]'));
    expect(httpCypher).toContain(
      '(handler {repoId: $repoId})-[r:HANDLES_ROUTE]->(route:Route {repoId: $repoId})',
    );
    expect(httpCypher).toContain('route.name = $normalized');
    expect(httpCypher).toContain('ORDER BY handler.filePath ASC, handler.id ASC');
    expect(httpCypher).toContain('LIMIT 1');
    expect(httpParams).toMatchObject({ normalized: '/api/orders' });

    const [topicCypher, topicParams] = findCall(
      (_cypher, params) => params.contract === 'employee.hired',
    );
    expect(topicCypher).toContain(
      "any(l IN labels(n) WHERE l IN ['Function', 'Method', 'Class', 'Interface'])",
    );
    expect(topicParams).toMatchObject({ contract: 'employee.hired' });

    const [grpcMethodCypher, grpcMethodParams] = findCall(
      (cypher, params) => cypher.includes("['Function', 'Method']") && 'methodName' in params,
    );
    expect(grpcMethodCypher).toContain('(n {repoId: $repoId})');
    expect(grpcMethodCypher).toContain('ORDER BY n.filePath ASC, n.id ASC');
    expect(grpcMethodParams).toMatchObject({ methodName: 'Login' });

    const [grpcServiceCypher, grpcServiceParams] = findCall(
      (cypher, params) => cypher.includes("['Class', 'Interface']") && params.serviceName === 'auth.AuthService',
    );
    expect(grpcServiceCypher).toContain(
      "any(l IN labels(n) WHERE l IN ['Class', 'Interface'])",
    );
    expect(grpcServiceParams).toMatchObject({ serviceName: 'auth.AuthService' });

    const [thriftServiceCypher, thriftServiceParams] = findCall(
      (cypher, params) => cypher.includes("['Class', 'Interface']") && params.serviceName === 'Svc',
    );
    expect(thriftServiceCypher).toContain('(n {repoId: $repoId})');
    expect(thriftServiceParams).toMatchObject({ serviceName: 'Svc' });

    const [libCypher, libParams] = findCall(
      (cypher) => cypher.includes("any(l IN labels(n) WHERE l IN ['Module'])"),
    );
    expect(libCypher).toContain('(n {repoId: $repoId})');
    expect(libParams).toMatchObject({ contract: 'react' });

    const [includeCypher, includeParams] = findCall(
      (cypher, params) => cypher.includes('(f:File {repoId: $repoId})') && params.contract === 'map/base/view.h',
    );
    expect(includeCypher).toContain('WHERE f.filePath = $contract');
    expect(includeCypher).toContain('ORDER BY f.filePath ASC, f.id ASC');
    expect(includeParams).toMatchObject({ contract: 'map/base/view.h' });

    const [customCypher, customParams] = findCall((cypher, params) => params.symbolName === 'Expression');
    expect(customCypher).toContain('(n {repoId: $repoId})');
    expect(customCypher).toContain("'Macro'");
    expect(customCypher).toContain('ORDER BY n.filePath ASC, n.id ASC');
    expect(customParams).toMatchObject({ symbolName: 'Expression' });
  });

  it.each([
    ['non-MATCH query', 'RETURN 1'],
    ['empty query', '   '],
    ['unknown node label', 'MATCH (n:Evil) RETURN n.id AS id'],
    [
      'relation type outside whitelist',
      "MATCH (a:File)-[r:CodeRelation {type: 'EVIL'}]->(b:Route) RETURN a.id AS id",
    ],
    ['relationship without CodeRelation wrapper', 'MATCH (a:File)-[r:CALLS]->(b:Function) RETURN a.id AS id'],
    [
      'unsupported relationship direction',
      "MATCH (a:File)<-[r:CodeRelation {type: 'FETCHES'}]-(b:Route) RETURN a.id AS id",
    ],
    ['pattern comprehension with unscoped node', 'MATCH (a:File) RETURN [(x:File) | x.id] AS ids'],
    [
      'labels() IN label outside whitelist',
      "MATCH (n) WHERE labels(n) IN ['Function','Evil'] RETURN n.id AS id",
    ],
    [
      'labels() IN non-literal list',
      'MATCH (n) WHERE labels(n) IN $labels RETURN n.id AS id',
    ],
    ['labels() as IN right-hand side', "MATCH (n) WHERE 'Function' IN labels(n) RETURN n.id AS id"],
    ['bare id() dialect function', 'MATCH (n:Function) RETURN id(n) AS id'],
    ['unsupported offset() argument', 'MATCH (n:Function) RETURN offset(n.startLine) AS ord'],
    ['write query', 'MATCH (n:File) DELETE n'],
    ['node pattern with repoId override', 'MATCH (n:File {repoId: $other}) RETURN n.id AS id'],
  ])('throws an explicit unsupported-query error for %s', async (_name, query) => {
    const executor = createNeo4jCodeGraphExecutor(REPO_ID);

    await expect(executor(query)).rejects.toThrow(/不支持的 Neo4j 代码图查询/);
    expect(executeReadCypherMock).not.toHaveBeenCalled();
  });

  it('does not leak parameter values in translation error messages', async () => {
    const executor = createNeo4jCodeGraphExecutor(REPO_ID);
    const secret = 'super-secret-password';

    await expect(
      executor("MATCH (n:Evil) WHERE n.name = $name RETURN n.id AS id", { name: secret }),
    ).rejects.toThrow(/不支持的 Neo4j 代码图查询/);

    try {
      await executor("MATCH (n:Evil) WHERE n.name = $name RETURN n.id AS id", { name: secret });
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
    expect(executeReadCypherMock).not.toHaveBeenCalled();
  });
});
