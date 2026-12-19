/** Neo4j 组关联错误脱敏：去除密码、连接 URI 凭据、认证头与 token 等敏感信息。 */
export const sanitizeNeo4jErrorMessage = (err: unknown): string => {
  let message = err instanceof Error ? err.message : String(err);
  const configuredPassword = process.env.GITNEXUS_NEO4J_PASSWORD;
  if (configuredPassword) {
    message = message.split(configuredPassword).join('[redacted]');
  }
  message = message.replace(
    /((?:bolt|neo4j)(?:\+s)?:\/\/)[^/\s@]+@/gi,
    '$1[redacted]@',
  );
  message = message.replace(/\bAuthorization\s*[:=]\s*[^\r\n,;]+/gi, 'Authorization: [redacted]');
  message = message.replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [redacted]');
  message = message.replace(
    /\b(password|passwd|pwd|token|secret|api[_-]?key|access[_-]?token)\b\s*[:=]\s*["']?[^"'\s,;]+/gi,
    '$1=[redacted]',
  );
  const sanitized = message.trim();
  return sanitized || 'unknown Neo4j error';
};

/** 构造脱敏后的 Error，可用于日志或 `cause`，保留堆栈安全且不泄露原始消息。 */
export const sanitizeNeo4jError = (err: unknown): Error =>
  new Error(sanitizeNeo4jErrorMessage(err));
