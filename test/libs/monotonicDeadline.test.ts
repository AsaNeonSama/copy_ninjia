import { describe, expect, test } from "bun:test";
import {
  budgetWithinDeadline,
  createMonotonicDeadline,
  remainingMonotonicTime,
} from "../../packages/libs/monotonicDeadline";

describe("monotonic deadline", () => {
  test("只读取注入的单调时钟，墙钟回拨不会增加预算", () => {
    let monotonicTime: number = 1_000;
    let wallTime: number = 500_000;
    const clock = (): number => monotonicTime;
    const deadline: number = createMonotonicDeadline(100, clock);

    wallTime -= 300_000;
    monotonicTime += 40;

    expect(wallTime).toBe(200_000);
    expect(remainingMonotonicTime(deadline, clock)).toBe(60);
    monotonicTime += 60;
    expect(remainingMonotonicTime(deadline, clock)).toBe(0);
  });

  test("零预算与负预算立即到期，到期后剩余值稳定为零", () => {
    let monotonicTime: number = 10;
    const clock = (): number => monotonicTime;
    const zeroDeadline: number = createMonotonicDeadline(0, clock);
    const negativeDeadline: number = createMonotonicDeadline(-1, clock);

    expect(remainingMonotonicTime(zeroDeadline, clock)).toBe(0);
    expect(remainingMonotonicTime(negativeDeadline, clock)).toBe(0);
    monotonicTime += 1_000;
    expect(remainingMonotonicTime(zeroDeadline, clock)).toBe(0);
    expect(remainingMonotonicTime(negativeDeadline, clock)).toBe(0);
  });

  test("分段预算取自身预算与总截止剩余时间的较小值，剩余时间向下取整", () => {
    let monotonicTime: number = 1_000;
    const clock = (): number => monotonicTime;
    const deadline: number = createMonotonicDeadline(100, clock);

    expect(budgetWithinDeadline(30, deadline, clock)).toBe(30);
    monotonicTime += 79.5;
    expect(budgetWithinDeadline(30, deadline, clock)).toBe(20);
    monotonicTime += 50;
    expect(budgetWithinDeadline(30, deadline, clock)).toBe(0);
  });
});
