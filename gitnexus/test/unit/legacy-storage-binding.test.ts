import { describe, expect, it, vi } from 'vitest';
import {
  bindLegacyExternalStorage,
  type LegacyStorageBindingDeps,
} from '../../src/storage/legacy-storage-binding.js';
import {
  EXTERNAL_STORAGE_UNBOUND_REASON,
  type StorageInspection,
} from '../../src/storage/storage-resolver.js';

const STORAGE_PATH = '/external/repo-slot';

const inspection = (overrides: Partial<StorageInspection> = {}): StorageInspection => ({
  repoPath: '/repo',
  storagePath: STORAGE_PATH,
  state: 'unowned',
  hasCodeIndexDB: true,
  reason: EXTERNAL_STORAGE_UNBOUND_REASON,
  ...overrides,
});

const deps = (overrides: Partial<LegacyStorageBindingDeps> = {}): LegacyStorageBindingDeps => ({
  explicitRegisteredStoragePath: vi.fn(() => STORAGE_PATH),
  loadMeta: vi.fn(async () => ({ repoPath: '/repo' })),
  saveMeta: vi.fn(async () => undefined),
  ...overrides,
});

describe('bindLegacyExternalStorage', () => {
  it('writes storagePath when all strong evidence agrees (T08)', async () => {
    const bindingDeps = deps();

    const bound = await bindLegacyExternalStorage(inspection(), bindingDeps);

    expect(bound).toBe(true);
    expect(bindingDeps.saveMeta).toHaveBeenCalledTimes(1);
    expect(bindingDeps.saveMeta).toHaveBeenCalledWith(STORAGE_PATH, {
      repoPath: '/repo',
      storagePath: STORAGE_PATH,
    });
  });

  it('refuses when the registry records a different storage path (T09)', async () => {
    const bindingDeps = deps({
      explicitRegisteredStoragePath: vi.fn(() => '/external/other-slot'),
    });

    expect(await bindLegacyExternalStorage(inspection(), bindingDeps)).toBe(false);
    expect(bindingDeps.saveMeta).not.toHaveBeenCalled();
  });

  it('refuses when the registry has no explicit storage path', async () => {
    const bindingDeps = deps({ explicitRegisteredStoragePath: vi.fn(() => undefined) });

    expect(await bindLegacyExternalStorage(inspection(), bindingDeps)).toBe(false);
    expect(bindingDeps.saveMeta).not.toHaveBeenCalled();
  });

  it('refuses when the directory has no code index (T10)', async () => {
    const bindingDeps = deps();

    expect(
      await bindLegacyExternalStorage(inspection({ hasCodeIndexDB: false }), bindingDeps),
    ).toBe(false);
    expect(bindingDeps.saveMeta).not.toHaveBeenCalled();
  });

  it('never binds foreign storage', async () => {
    const bindingDeps = deps();

    expect(await bindLegacyExternalStorage(inspection({ state: 'foreign' }), bindingDeps)).toBe(
      false,
    );
    expect(bindingDeps.saveMeta).not.toHaveBeenCalled();
  });

  it('ignores other unowned reasons', async () => {
    const bindingDeps = deps();

    expect(
      await bindLegacyExternalStorage(
        inspection({ reason: 'some other ownership problem' }),
        bindingDeps,
      ),
    ).toBe(false);
    expect(bindingDeps.saveMeta).not.toHaveBeenCalled();
  });

  it('refuses when metadata is missing or already bound', async () => {
    for (const loadMeta of [
      async () => null,
      async () => ({ repoPath: '/repo', storagePath: STORAGE_PATH }),
    ]) {
      const bindingDeps = deps({ loadMeta });
      expect(await bindLegacyExternalStorage(inspection(), bindingDeps)).toBe(false);
      expect(bindingDeps.saveMeta).not.toHaveBeenCalled();
    }
  });

  it('surfaces a metadata write failure to the analyze launcher', async () => {
    const bindingDeps = deps({
      saveMeta: vi.fn(async () => {
        throw new Error('disk full');
      }),
    });

    await expect(bindLegacyExternalStorage(inspection(), bindingDeps)).rejects.toThrow(
      'disk full',
    );
  });
});
