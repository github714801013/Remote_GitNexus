import { describe, expect, it } from 'vitest';
import {
  classifyStaleness,
  resolveIndexDescriptor,
  toStalenessInfo,
  type MetadataConflict,
} from '../../src/core/staleness-descriptor.js';
import type { IndexedRef } from '../../src/core/staleness-status.js';

const REGISTRY_REF: IndexedRef = {
  branch: 'main',
  lastCommit: 'R'.repeat(40),
  indexedAt: '2026-11-01T00:00:00.000Z',
};
const META_REF: IndexedRef = {
  branch: 'feature-x',
  lastCommit: 'M'.repeat(40),
  indexedAt: '2026-11-02T00:00:00.000Z',
};

describe('resolveIndexDescriptor', () => {
  it('uses the index metadata and reports the registry side on conflict (T01)', () => {
    const resolved = resolveIndexDescriptor(REGISTRY_REF, META_REF);

    expect(resolved.descriptor).toEqual(META_REF);
    expect(resolved.metadataConflict).toEqual({
      registryLastCommit: REGISTRY_REF.lastCommit,
      registryBranch: REGISTRY_REF.branch,
      registryIndexedAt: REGISTRY_REF.indexedAt,
    } satisfies MetadataConflict);
  });

  it('falls back to the registry descriptor when no metadata exists', () => {
    for (const metaRef of [null, undefined]) {
      expect(resolveIndexDescriptor(REGISTRY_REF, metaRef)).toEqual({
        descriptor: REGISTRY_REF,
      });
    }
  });

  it('reports no conflict when both records describe the same index', () => {
    expect(resolveIndexDescriptor(REGISTRY_REF, { ...REGISTRY_REF })).toEqual({
      descriptor: REGISTRY_REF,
    });
  });

  it('treats a branch recorded by only one side as unknown, not as a conflict', () => {
    const withoutBranch = { ...META_REF, branch: undefined };
    const registryWithBranch = { ...META_REF, branch: 'feature-x' };

    expect(resolveIndexDescriptor(withoutBranch, registryWithBranch)).toEqual({
      descriptor: registryWithBranch,
    });
  });

  it('falls back per field when legacy metadata omits commits or timestamps', () => {
    // 旧格式 meta 只有部分字段：缺失字段必须保留 registry 的已知值。
    expect(resolveIndexDescriptor(REGISTRY_REF, { branch: 'main' })).toEqual({
      descriptor: REGISTRY_REF,
    });

    const resolved = resolveIndexDescriptor(REGISTRY_REF, { branch: 'feature-x' });
    expect(resolved.descriptor).toEqual({
      branch: 'feature-x',
      lastCommit: REGISTRY_REF.lastCommit,
      indexedAt: REGISTRY_REF.indexedAt,
    });
    expect(resolved.metadataConflict).toEqual({
      registryLastCommit: REGISTRY_REF.lastCommit,
      registryBranch: REGISTRY_REF.branch,
      registryIndexedAt: REGISTRY_REF.indexedAt,
    } satisfies MetadataConflict);
  });
});

describe('classifyStaleness', () => {
  it('reports branch mismatch as diverged and keeps the HEAD-only count (T02)', () => {
    expect(
      classifyStaleness({
        indexedOnly: 0,
        headOnly: 1,
        indexBranch: 'feature-a',
        headBranch: 'main',
      }),
    ).toEqual({
      status: 'diverged',
      isStale: true,
      commitsBehind: 1,
      branchMismatch: true,
    });
  });

  it('reports a branch mismatch with counts on both sides (T02)', () => {
    expect(
      classifyStaleness({
        indexedOnly: 4,
        headOnly: 2,
        indexBranch: 'feature-a',
        headBranch: 'main',
      }),
    ).toEqual({
      status: 'diverged',
      isStale: true,
      commitsBehind: 2,
      commitsIndexedOnly: 4,
      branchMismatch: true,
    });
  });

  it.each([
    { name: 'legacy index without a branch', indexBranch: undefined, headBranch: 'main' },
    { name: 'detached HEAD', indexBranch: 'feature-a', headBranch: undefined },
  ])('falls back to counts when $name (T02a/T02b)', ({ indexBranch, headBranch }) => {
    expect(
      classifyStaleness({ indexedOnly: 0, headOnly: 1, indexBranch, headBranch }),
    ).toEqual({
      status: 'behind',
      isStale: true,
      commitsBehind: 1,
    });
  });

  it('reports both-side counts as diverged and keeps the left count (T03)', () => {
    expect(classifyStaleness({ indexedOnly: 2, headOnly: 3 })).toEqual({
      status: 'diverged',
      isStale: true,
      commitsBehind: 3,
      commitsIndexedOnly: 2,
    });
  });

  it('keeps a plain behind answer without an indexed-only count (T04)', () => {
    expect(classifyStaleness({ indexedOnly: 0, headOnly: 2 })).toEqual({
      status: 'behind',
      isStale: true,
      commitsBehind: 2,
    });
  });

  it('keeps a current answer unchanged (T05)', () => {
    expect(classifyStaleness({ indexedOnly: 0, headOnly: 0 })).toEqual({
      status: 'current',
      isStale: false,
      commitsBehind: 0,
    });
  });

  it('keeps the rollback answer when only the index side has commits', () => {
    expect(classifyStaleness({ indexedOnly: 3, headOnly: 0 })).toEqual({
      status: 'diverged',
      isStale: true,
      commitsBehind: 0,
      commitsIndexedOnly: 3,
    });
  });
});

describe('toStalenessInfo', () => {
  it('adds the hint and branch fields only when the caller supplies them', () => {
    const current = classifyStaleness({ indexedOnly: 0, headOnly: 0 });

    expect(toStalenessInfo(current)).toEqual({
      isStale: false,
      commitsBehind: 0,
      status: 'current',
    });
    expect(
      toStalenessInfo(
        {
          status: 'diverged',
          isStale: true,
          commitsBehind: 1,
          branchMismatch: true,
        },
        { hint: 'branch mismatch', indexBranch: 'feature-a', headBranch: 'main' },
      ),
    ).toEqual({
      isStale: true,
      commitsBehind: 1,
      status: 'diverged',
      branchMismatch: true,
      hint: 'branch mismatch',
      indexBranch: 'feature-a',
      headBranch: 'main',
    });
  });
});
