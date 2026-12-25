/**
 * 跨项目关联同步 worker 的 IPC 协议。
 * 仅声明跨进程消息形状，不包含运行时逻辑。
 */
import type { CrossRepoAssociationSummary } from './cross-repo-association.js';

/** 父进程 -> worker：同步单个仓库的跨项目关联。 */
export interface AssociateMessage {
  type: 'associate';
  id: number;
  repoId: string;
  repoPath: string;
}

export type AssociationWorkerRequest = AssociateMessage;

/** worker -> 父进程：同步成功。 */
export interface AssociationResultMessage {
  type: 'result';
  id: number;
  summary: CrossRepoAssociationSummary;
}

/** worker -> 父进程：同步失败。 */
export interface AssociationErrorMessage {
  type: 'error';
  id: number;
  message: string;
}

export type AssociationWorkerResponse = AssociationResultMessage | AssociationErrorMessage;
