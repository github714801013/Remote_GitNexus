/**
 * T01/T05/T07：`list_repos` 与热读工具使用同一份索引描述符。
 *
 * registry 记录与实际加载索引的 meta 不一致时，列表必须报告 meta 的描述符
 * 并把 registry 侧对照放进 `staleness.metadataConflict`；legacy meta 缺字段
 * 时逐字段回退 registry，不能把已知值覆盖成 undefined。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listRegisteredRepos: vi.fn(),
  loadMeta: vi.fn(),
  checkStalenessAsync: vi.fn(),
}));

vi.mock('../../src/storage/repo-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/repo-manager.js')>();
  return {
    ...actual,
    listRegisteredRepos: mocks.listRegisteredRepos,
    loadMeta: mocks.loadMeta,
  };
});
vi.mock('../../src/core/git-staleness.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/git-staleness.js')>();
  return { ...actual, checkStalenessAsync: mocks.checkStalenessAsync };
});

import path from 'node:path';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';

const REPO = path.resolve('/work/shop');
const REGISTRY_REF = {
  lastCommit: 'registry-commit',
  indexedAt: '2026-10-01T00:00:00.000Z',
};

const entry = () => ({
  name: 'shop',
  path: REPO,
  storagePath: `${REPO}/.gitnexus`,
  ...REGISTRY_REF,
  stats: { files: 4, nodes: 5, edges: 6 },
});

describe('LocalBackend listRepos index descriptor (T01/T07)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listRegisteredRepos.mockResolvedValue([entry()]);
    mocks.checkStalenessAsync.mockResolvedValue({
      isStale: false,
      commitsBehind: 0,
      status: 'current',
    });
  });

  it('reports the loaded index and the registry-side conflict', async () => {
    mocks.loadMeta.mockResolvedValue({
      repoPath: REPO,
      branch: 'release',
      lastCommit: 'meta-commit',
      indexedAt: '2026-10-05T00:00:00.000Z',
    });

    const [repo] = await new LocalBackend().listRepos();

    expect(repo).toMatchObject({
      lastCommit: 'meta-commit',
      indexedAt: '2026-10-05T00:00:00.000Z',
      branch: 'release',
      staleness: {
        status: 'current',
        metadataConflict: {
          registryLastCommit: REGISTRY_REF.lastCommit,
          registryIndexedAt: REGISTRY_REF.indexedAt,
        },
      },
    });
    expect(mocks.checkStalenessAsync).toHaveBeenCalledWith(REPO, 'meta-commit', 'release');
  });

  it('falls back per field when legacy metadata omits fields', async () => {
    mocks.loadMeta.mockResolvedValue({ repoPath: REPO });

    const [repo] = await new LocalBackend().listRepos();

    expect(repo).toMatchObject({
      lastCommit: REGISTRY_REF.lastCommit,
      indexedAt: REGISTRY_REF.indexedAt,
    });
    expect(repo.branch).toBeUndefined();
    // 无冲突的 current 索引沿用无 ref 形态：整个 staleness 字段省略。
    expect(repo.staleness).toBeUndefined();
    expect(mocks.checkStalenessAsync).toHaveBeenCalledWith(REPO, REGISTRY_REF.lastCommit, undefined);
  });

  it('falls back to the registry when metadata cannot be read', async () => {
    mocks.loadMeta.mockRejectedValue(new Error('corrupt meta'));

    const [repo] = await new LocalBackend().listRepos();

    expect(repo).toMatchObject({
      lastCommit: REGISTRY_REF.lastCommit,
      indexedAt: REGISTRY_REF.indexedAt,
    });
    expect(repo.staleness).toBeUndefined();
    expect(mocks.checkStalenessAsync).toHaveBeenCalledWith(REPO, REGISTRY_REF.lastCommit, undefined);
  });
});

describe('LocalBackend hot-read descriptor (T01/T01a/T01b)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listRegisteredRepos.mockResolvedValue([entry()]);
  });

  const resolve = async () => {
    const backend = new LocalBackend();
    await backend.init();
    return backend.selectToolRepository('shop');
  };

  it('overrides the registry handle with the loaded index and reports the conflict', async () => {
    mocks.loadMeta.mockResolvedValue({
      repoPath: REPO,
      branch: 'release',
      lastCommit: 'meta-commit',
      indexedAt: '2026-10-05T00:00:00.000Z',
    });

    const handle = await resolve();

    expect(handle).toMatchObject({
      branch: 'release',
      lastCommit: 'meta-commit',
      indexedAt: '2026-10-05T00:00:00.000Z',
      metadataConflict: {
        registryLastCommit: REGISTRY_REF.lastCommit,
        registryIndexedAt: REGISTRY_REF.indexedAt,
      },
    });
  });

  it('reports no conflict when both records describe the same index', async () => {
    mocks.loadMeta.mockResolvedValue({ repoPath: REPO, ...REGISTRY_REF, branch: 'main' });

    const handle = await resolve();

    expect(handle.lastCommit).toBe(REGISTRY_REF.lastCommit);
    expect(handle.metadataConflict).toBeUndefined();
  });

  it('falls back to the registry handle when metadata is missing', async () => {
    mocks.loadMeta.mockResolvedValue(null);

    const handle = await resolve();

    expect(handle).toMatchObject({
      lastCommit: REGISTRY_REF.lastCommit,
      indexedAt: REGISTRY_REF.indexedAt,
    });
    expect(handle.metadataConflict).toBeUndefined();
  });
});
