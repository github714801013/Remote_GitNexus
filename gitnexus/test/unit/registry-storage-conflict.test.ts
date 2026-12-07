import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findRegistryStorageConflicts } from '../../src/storage/registry-storage-conflict.js';
import { readRegistry } from '../../src/storage/repo-manager.js';
import { defaultStoragePath } from '../../src/storage/storage-resolver.js';
import { _captureLogger } from '../../src/core/logger.js';
import { createTempDir, type TestDBHandle } from '../helpers/test-db.js';

describe('findRegistryStorageConflicts', () => {
  const entry = (repo: string) => ({
    name: repo,
    path: `/repos/${repo}`,
    storagePath: defaultStoragePath(`/repos/${repo}`),
  });

  it('reports a legacy default path that disagrees with the metadata (T13)', async () => {
    const row = entry('repo');
    const actual = '/external/repo-slot';

    expect(
      await findRegistryStorageConflicts([row], async () => ({
        repoPath: row.path,
        storagePath: actual,
      })),
    ).toEqual([
      {
        repo: row.name,
        defaultStoragePath: row.storagePath,
        actualStoragePath: actual,
        source: 'meta',
      },
    ]);
  });

  it('stays silent when metadata is missing, unreadable, or agrees', async () => {
    const row = entry('repo');
    const loaders = [
      async () => null,
      async () => {
        throw new Error('unreadable');
      },
      async () => ({ repoPath: row.path }),
      async () => ({ repoPath: row.path, storagePath: row.storagePath }),
    ];

    for (const loadMeta of loaders) {
      expect(await findRegistryStorageConflicts([row], loadMeta)).toEqual([]);
    }
  });

  it('reports only the conflicting rows', async () => {
    const conflicting = entry('conflicting');
    const agreeing = entry('agreeing');

    const conflicts = await findRegistryStorageConflicts([conflicting, agreeing], async (dir) =>
      dir === conflicting.storagePath
        ? { repoPath: conflicting.path, storagePath: '/external/conflicting' }
        : { repoPath: agreeing.path, storagePath: agreeing.storagePath },
    );

    expect(conflicts.map((conflict) => conflict.repo)).toEqual(['conflicting']);
  });
});

describe('readRegistry legacy-row reconciliation (T13a)', () => {
  let tmpHome: TestDBHandle;
  let savedGitnexusHome: string | undefined;

  beforeEach(async () => {
    tmpHome = await createTempDir('gitnexus-registry-conflict-home-');
    savedGitnexusHome = process.env.GITNEXUS_HOME;
    process.env.GITNEXUS_HOME = tmpHome.dbPath;
  });

  afterEach(async () => {
    if (savedGitnexusHome === undefined) delete process.env.GITNEXUS_HOME;
    else process.env.GITNEXUS_HOME = savedGitnexusHome;
    vi.restoreAllMocks();
    await tmpHome.cleanup();
  });

  it('backfills in memory, warns, and leaves the registry file untouched', async () => {
    const repoPath = path.join(tmpHome.dbPath, 'repo');
    const defaultPath = defaultStoragePath(repoPath);
    const actualPath = path.join(tmpHome.dbPath, 'external-slot');
    await fs.mkdir(defaultPath, { recursive: true });
    await fs.writeFile(
      path.join(defaultPath, 'gitnexus.json'),
      JSON.stringify({
        repoPath,
        storagePath: actualPath,
        lastCommit: 'abc1234',
        indexedAt: '2026-11-01T00:00:00.000Z',
      }),
    );
    const registryPath = path.join(tmpHome.dbPath, 'registry.json');
    await fs.writeFile(
      registryPath,
      JSON.stringify([
        {
          name: 'repo',
          path: repoPath,
          lastCommit: 'abc1234',
          indexedAt: '2026-11-01T00:00:00.000Z',
        },
      ]),
    );
    const before = await fs.readFile(registryPath);

    const capture = _captureLogger();
    try {
      const entries = await readRegistry();

      expect(entries).toHaveLength(1);
      expect(entries[0].storagePath).toBe(defaultPath);
      expect(capture.records()).toContainEqual(
        expect.objectContaining({
          msg: 'registry storagePath defaulted for a legacy row but the index metadata records a different storage path',
          repo: 'repo',
          defaultStoragePath: defaultPath,
          actualStoragePath: actualPath,
          source: 'meta',
        }),
      );
    } finally {
      capture.restore();
    }

    expect((await fs.readFile(registryPath)).equals(before)).toBe(true);
  });
});
