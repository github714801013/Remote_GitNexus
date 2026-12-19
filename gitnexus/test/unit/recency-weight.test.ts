import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RECENCY_HALF_LIFE_DAYS,
  RECENCY_MAX_BOOST,
  MS_PER_DAY,
  recencyFactor,
  applyRecencyWeight,
} from '../../src/core/search/recency-weight.js';

const NOW = Date.UTC(2026, 5, 1, 0, 0, 0);
const DAY = 86_400_000;
const expectedFactor = (ageDays: number): number => 0.25 * 0.5 ** (ageDays / 90);

describe('代码版本时间权重纯函数', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('导出规格约定的常量', () => {
    expect(RECENCY_HALF_LIFE_DAYS).toBe(90);
    expect(RECENCY_MAX_BOOST).toBe(0.25);
    expect(MS_PER_DAY).toBe(86_400_000);
  });

  it.each([
    ['缺失 undefined', undefined],
    ['null', null],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['0', 0],
    ['负数', -1],
  ])('非法 lastCommitAt（%s）返回因子 0 并保持中性', (_label, value) => {
    expect(recencyFactor(value as any, NOW)).toBe(0);
    expect(applyRecencyWeight(0.5, value as any, NOW)).toBe(0.5);
  });

  it.each([0, 90, 180, 365])('ageDays=%i 时严格符合 0.25 * 0.5^(ageDays/90)', (ageDays) => {
    const lastCommitAt = NOW - ageDays * DAY;
    expect(recencyFactor(lastCommitAt, NOW)).toBeCloseTo(expectedFactor(ageDays), 12);
    expect(applyRecencyWeight(0.8, lastCommitAt, NOW)).toBeCloseTo(
      0.8 * (1 + expectedFactor(ageDays)),
      12,
    );
  });

  it('未来时间将 ageDays 钳制为 0，乘数上限为 1.25', () => {
    const future = NOW + 30 * DAY;
    expect(recencyFactor(future, NOW)).toBe(0.25);
    expect(applyRecencyWeight(1, future, NOW)).toBe(1.25);
  });

  it('相同时间戳与极端时间不产生 NaN/Infinity', () => {
    expect(recencyFactor(NOW, NOW)).toBe(0.25);
    expect(Number.isFinite(applyRecencyWeight(0.3, NOW, NOW))).toBe(true);
    expect(recencyFactor(1, NOW)).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(recencyFactor(1, NOW))).toBe(true);
    expect(recencyFactor(Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER)).toBe(0.25);
    expect(recencyFactor(NOW, Number.NaN)).toBe(0);
    expect(recencyFactor(NOW, Number.POSITIVE_INFINITY)).toBe(0);
    expect(Number.isFinite(applyRecencyWeight(0.7, 1, NOW))).toBe(true);
  });

  it('baseScore 非有限时原样返回，不叠加时间因子', () => {
    const lastCommitAt = NOW - 10 * DAY;
    expect(applyRecencyWeight(Number.NaN, lastCommitAt, NOW)).toBeNaN();
    expect(applyRecencyWeight(Number.POSITIVE_INFINITY, lastCommitAt, NOW)).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(applyRecencyWeight(Number.NEGATIVE_INFINITY, lastCommitAt, NOW)).toBe(
      Number.NEGATIVE_INFINITY,
    );
  });

  it('now 可选，省略时使用当前时钟', () => {
    const fixedNow = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    expect(recencyFactor(fixedNow - 90 * DAY)).toBeCloseTo(0.125, 12);
  });
});
