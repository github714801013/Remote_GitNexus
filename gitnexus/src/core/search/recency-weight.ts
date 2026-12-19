/** 时间权重半衰期（天）：每过 90 天，时间加成减半。 */
export const RECENCY_HALF_LIFE_DAYS = 90;
/** 最新代码的最大加成比例（25%）。 */
export const RECENCY_MAX_BOOST = 0.25;
/** 一天的毫秒数，用于将时间戳差换算为天数。 */
export const MS_PER_DAY = 86_400_000;

/**
 * 计算文件时间加成因子：0.25 * 0.5^(ageDays / 90)。
 * 缺失或非法时间戳返回 0；未来时间按 ageDays=0 处理。
 */
export const recencyFactor = (
  lastCommitAt: number | null | undefined,
  now: number = Date.now(),
): number => {
  if (typeof lastCommitAt !== 'number' || !Number.isFinite(lastCommitAt) || lastCommitAt <= 0) {
    return 0;
  }
  if (!Number.isFinite(now)) return 0;
  const ageDays = Math.max(0, (now - lastCommitAt) / MS_PER_DAY);
  const recency = 0.5 ** (ageDays / RECENCY_HALF_LIFE_DAYS);
  return RECENCY_MAX_BOOST * recency;
};

/** 将时间因子乘入基础得分（baseScore * (1 + factor)）；非有限得分原样返回。 */
export const applyRecencyWeight = (
  baseScore: number,
  lastCommitAt: number | null | undefined,
  now: number = Date.now(),
): number => {
  if (!Number.isFinite(baseScore)) return baseScore;
  return baseScore * (1 + recencyFactor(lastCommitAt, now));
};
