/**
 * 跨项目关联同步 worker 的无副作用核心，便于单测。
 */
import type { CrossRepoAssociationInput, CrossRepoAssociationSummary } from './cross-repo-association.js';
import type {
  AssociateMessage,
  AssociationWorkerResponse,
} from './association-worker-protocol.js';

export type AssociationRunner = (
  input: CrossRepoAssociationInput,
) => Promise<CrossRepoAssociationSummary>;

export async function runAssociationWorkerRequest(
  message: AssociateMessage,
  run: AssociationRunner,
  send: (message: AssociationWorkerResponse) => void,
): Promise<void> {
  let response: AssociationWorkerResponse;
  try {
    const summary = await run({ repoId: message.repoId, repoPath: message.repoPath });
    response = { type: 'result', id: message.id, summary };
  } catch (error) {
    response = {
      type: 'error',
      id: message.id,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  send(response);
}
