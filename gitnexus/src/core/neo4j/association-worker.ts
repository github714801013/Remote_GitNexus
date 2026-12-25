/**
 * 跨项目关联同步 worker — fork 子进程入口。
 *
 * 只负责同步解析与 Neo4j 写入，不承载 HTTP/MCP 查询，
 * 避免关联同步的文件扫描阻塞查询进程事件循环。
 * 先注册 IPC 生命周期事件，再按需加载同步依赖，
 * 确保父进程在 worker 启动期间断开时也能及时退出。
 */
import type { AssociateMessage } from './association-worker-protocol.js';
import { runAssociationWorkerRequest } from './association-worker-core.js';

if (typeof process.send === 'function') {
  process.on('disconnect', () => process.exit(0));
  process.on('message', (message: AssociateMessage) => {
    if (message?.type !== 'associate') return;
    void (async () => {
      const { runCrossRepoAssociation } = await import('./cross-repo-association.js');
      await runAssociationWorkerRequest(message, runCrossRepoAssociation, (response) => {
        process.send?.(response);
      });
    })().catch(() => {
      // IPC 通道已关闭或结果无法回传时退出，由父进程按失败重试。
      process.exit(1);
    });
  });
}
