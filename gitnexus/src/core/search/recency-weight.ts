export const RECENCY_HALF_LIFE_DAYS = 90;
export const RECENCY_MAX_BOOST = 0.25;
export const MS_PER_DAY = 86_400_000;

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

export const applyRecencyWeight = (
  baseScore: number,
  lastCommitAt: number | null | undefined,
  now: number = Date.now(),
): number => {
  if (!Number.isFinite(baseScore)) return baseScore;
  return baseScore * (1 + recencyFactor(lastCommitAt, now));
};
