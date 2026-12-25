import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createAssociationWorkerClient } from '../../src/core/neo4j/association-worker-client.js';
import { runAssociationWorkerRequest } from '../../src/core/neo4j/association-worker-core.js';
import type { AssociationWorkerResponse } from '../../src/core/neo4j/association-worker-protocol.js';

const summary = {
  repoId: 'dev-a',
  providerRoutes: 2,
  callers: 3,
  edges: 4,
  candidates: 1,
  updatedAt: '2026-12-24T00:00:00.000Z',
};

function createChild() {
  return Object.assign(new EventEmitter(), {
    send: vi.fn(() => true),
    kill: vi.fn(() => true),
    ref: vi.fn(),
    unref: vi.fn(),
    channel: { ref: vi.fn(), unref: vi.fn() },
  });
}

describe('association worker client', () => {
  it('forks a dedicated worker once and serializes jobs over IPC', async () => {
    const child = createChild();
    const forkWorker = vi.fn((_workerPath: string, _execArgv: string[]) => child as any);
    const client = createAssociationWorkerClient({ forkWorker });

    const first = client.run({ repoId: 'dev-a', repoPath: '/repos/a' });
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(forkWorker.mock.calls[0][0]).toMatch(/association-worker\.(ts|js)$/);
    expect(child.send).toHaveBeenCalledWith({
      type: 'associate',
      id: 1,
      repoId: 'dev-a',
      repoPath: '/repos/a',
    });
    expect(child.ref).toHaveBeenCalledTimes(1);
    expect(child.channel.ref).toHaveBeenCalledTimes(1);
    child.emit('message', { type: 'result', id: 1, summary });
    await expect(first).resolves.toEqual(summary);
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(child.channel.unref).toHaveBeenCalledTimes(1);

    const second = client.run({ repoId: 'dev-b', repoPath: '/repos/b' });
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(child.send).toHaveBeenLastCalledWith({
      type: 'associate',
      id: 2,
      repoId: 'dev-b',
      repoPath: '/repos/b',
    });
    expect(child.ref).toHaveBeenCalledTimes(2);
    child.emit('message', { type: 'result', id: 2, summary: { ...summary, repoId: 'dev-b' } });
    await expect(second).resolves.toMatchObject({ repoId: 'dev-b' });
  });

  it('rejects worker-reported errors without restarting the worker', async () => {
    const child = createChild();
    const forkWorker = vi.fn((_workerPath: string, _execArgv: string[]) => child as any);
    const client = createAssociationWorkerClient({ forkWorker });

    const pending = client.run({ repoId: 'dev-a', repoPath: '/repos/a' });
    child.emit('message', { type: 'error', id: 1, message: 'boom' });
    await expect(pending).rejects.toThrow('boom');

    const next = client.run({ repoId: 'dev-a', repoPath: '/repos/a' });
    expect(forkWorker).toHaveBeenCalledTimes(1);
    child.emit('message', { type: 'result', id: 2, summary });
    await expect(next).resolves.toEqual(summary);
  });

  it('rejects the pending job and respawns after the worker exits', async () => {
    const firstChild = createChild();
    const secondChild = createChild();
    const forkWorker = vi
      .fn()
      .mockReturnValueOnce(firstChild as any)
      .mockReturnValueOnce(secondChild as any);
    const client = createAssociationWorkerClient({ forkWorker });

    const pending = client.run({ repoId: 'dev-a', repoPath: '/repos/a' });
    firstChild.emit('exit', 1, null);
    await expect(pending).rejects.toThrow(/worker 已退出/);

    const next = client.run({ repoId: 'dev-a', repoPath: '/repos/a' });
    expect(forkWorker).toHaveBeenCalledTimes(2);
    secondChild.emit('message', { type: 'result', id: 2, summary });
    await expect(next).resolves.toEqual(summary);
  });

  it('stops an idle worker with kill', async () => {
    const child = createChild();
    const client = createAssociationWorkerClient({ forkWorker: vi.fn(() => child as any) });
    const pending = client.run({ repoId: 'dev-a', repoPath: '/repos/a' });
    child.emit('message', { type: 'result', id: 1, summary });
    await pending;

    await client.stop();
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it('times out a hung job, rejects pending, and kills the worker', async () => {
    vi.useFakeTimers();
    try {
      const child = createChild();
      const client = createAssociationWorkerClient({
        forkWorker: vi.fn((_workerPath: string, _execArgv: string[]) => child as any),
        jobTimeoutMs: 100,
      });
      const pending = client.run({ repoId: 'dev-a', repoPath: '/repos/a' });
      const assertion = expect(pending).rejects.toThrow(/未返回/);
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
      expect(child.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop rejects an active job and kills the worker immediately', async () => {
    const child = createChild();
    const client = createAssociationWorkerClient({ forkWorker: vi.fn(() => child as any) });
    const pending = client.run({ repoId: 'dev-a', repoPath: '/repos/a' });
    await client.stop();
    await expect(pending).rejects.toThrow(/已停止/);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });
});

describe('association worker core', () => {
  it('maps success and failure into IPC responses', async () => {
    const responses: AssociationWorkerResponse[] = [];
    await runAssociationWorkerRequest(
      { type: 'associate', id: 7, repoId: 'dev-a', repoPath: '/repos/a' },
      async (input) => {
        expect(input).toEqual({ repoId: 'dev-a', repoPath: '/repos/a' });
        return summary;
      },
      (response) => responses.push(response),
    );
    expect(responses).toEqual([{ type: 'result', id: 7, summary }]);

    await runAssociationWorkerRequest(
      { type: 'associate', id: 8, repoId: 'dev-b', repoPath: '/repos/b' },
      async () => {
        throw new Error('boom');
      },
      (response) => responses.push(response),
    );
    expect(responses[1]).toEqual({ type: 'error', id: 8, message: 'boom' });
  });
});
