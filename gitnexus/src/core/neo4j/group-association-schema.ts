/**
 * Neo4j 组关联 schema 与共享错误文案。
 * 该模块不引入 bridge-db 等原生依赖，供 schema 装配与存储模块共同引用。
 */
/** 组关联节点唯一约束语句，按组区分命名空间。 */
export const GROUP_ASSOCIATION_CONSTRAINTS: string[] = [
  'CREATE CONSTRAINT gitnexus_Group_groupName IF NOT EXISTS FOR (n:`Group`) REQUIRE n.groupName IS UNIQUE',
  'CREATE CONSTRAINT gitnexus_RepoSnapshot_group_repoPath IF NOT EXISTS FOR (n:`RepoSnapshot`) REQUIRE (n.groupName, n.repoPath) IS UNIQUE',
  'CREATE CONSTRAINT gitnexus_Service_group_id IF NOT EXISTS FOR (n:`Service`) REQUIRE (n.groupName, n.id) IS UNIQUE',
  'CREATE CONSTRAINT gitnexus_Contract_group_id IF NOT EXISTS FOR (n:`Contract`) REQUIRE (n.groupName, n.id) IS UNIQUE',
];

/** 组关联契约查询索引语句。 */
export const GROUP_ASSOCIATION_INDEXES: string[] = [
  'CREATE INDEX gitnexus_Contract_group_repo IF NOT EXISTS FOR (n:`Contract`) ON (n.groupName, n.repo)',
  'CREATE INDEX gitnexus_Contract_group_contractId IF NOT EXISTS FOR (n:`Contract`) ON (n.groupName, n.contractId)',
  'CREATE INDEX gitnexus_Contract_group_symbolUid IF NOT EXISTS FOR (n:`Contract`) ON (n.groupName, n.symbolUid)',
];

/** 组未同步到 Neo4j 时的统一错误文案。 */
export const NO_GROUP_ASSOCIATION_ERROR = (groupName: string): string =>
  `No Neo4j group association for group "${groupName}". Run group_sync first.`;
