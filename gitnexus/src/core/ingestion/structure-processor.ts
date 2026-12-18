import { generateId } from '../../lib/utils.js';
import { EdgeConfidence } from 'gitnexus-shared';
import type { GraphNode, GraphRelationship } from 'gitnexus-shared';
import { KnowledgeGraph } from '../graph/types.js';

export const processStructure = (
  graph: KnowledgeGraph,
  paths: string[],
  fileTimes?: ReadonlyMap<string, number>,
) => {
  paths.forEach((path) => {
    const parts = path.split('/');
    let currentPath = '';
    let parentId = '';

    parts.forEach((part, index) => {
      const isFile = index === parts.length - 1;
      const label = isFile ? 'File' : 'Folder';

      currentPath = currentPath ? `${currentPath}/${part}` : part;

      const nodeId = generateId(label, currentPath);

      const properties: GraphNode['properties'] = {
        name: part,
        filePath: currentPath,
      };
      if (isFile) {
        const lastCommitAt = fileTimes?.get(currentPath.replace(/\\/g, '/'));
        if (
          typeof lastCommitAt === 'number' &&
          Number.isFinite(lastCommitAt) &&
          lastCommitAt > 0
        ) {
          properties.lastCommitAt = lastCommitAt;
        }
      }
      const node: GraphNode = {
        id: nodeId,
        label: label,
        properties,
      };
      graph.addNode(node);

      if (parentId) {
        const relId = generateId('CONTAINS', `${parentId}->${nodeId}`);

        const relationship: GraphRelationship = {
          id: relId,
          type: 'CONTAINS',
          sourceId: parentId,
          targetId: nodeId,
          confidence: EdgeConfidence.directoryContainment,
          reason: '',
        };

        graph.addRelationship(relationship);
      }

      parentId = nodeId;
    });
  });
};
