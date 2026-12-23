import { afterEach, describe, expect, test } from "bun:test";
import { diskIOOperationCount, diskIOOperationTail } from
  "../../../packages/cache/workers/diskIO/recovery";
import { DISK_WORKER_MAX_QUEUED_OPERATIONS } from "../../../packages/consts/diskIO/business";
import { enqueueDiskIOOperation } from
  "../../../packages/workers/diskIO/operationQueue";

afterEach(() => {
  diskIOOperationTail.current = Promise.resolve();
  diskIOOperationCount.current = 0;
});

describe("Disk I/O Worker 异步操作队列", () => {
  test("高 churn 后只保留已结算尾节点，Worker 重建可恢复空队列", async () => {
    const operationCount: number = 20_000;
    let completed: number = 0;
    let last: Promise<void> = Promise.resolve();

    for (let index: number = 0; index < operationCount; index += 1) {
      await (last = enqueueDiskIOOperation((): void => {
        completed += 1;
      }));
    }

    await last;
    await expect(diskIOOperationTail.current).resolves.toBeUndefined();
    expect(completed).toBe(operationCount);
    expect(diskIOOperationCount.current).toBe(0);

    const rebuiltTail: Promise<void> = Promise.resolve();
    diskIOOperationTail.current = rebuiltTail;
    expect(diskIOOperationTail.current).toBe(rebuiltTail);
    await expect(diskIOOperationTail.current).resolves.toBeUndefined();
  });

  test("单项操作失败不毒化尾链，后续排队操作仍按序执行且队列计数归零", async () => {
    const executed: string[] = [];
    const failed: Promise<void> = enqueueDiskIOOperation((): never => {
      executed.push("first");
      throw new Error("boom");
    });
    const next: Promise<void> = enqueueDiskIOOperation((): void => {
      executed.push("second");
    });

    await expect(failed).rejects.toThrow("boom");
    await expect(next).resolves.toBeUndefined();
    await expect(diskIOOperationTail.current).resolves.toBeUndefined();
    expect(executed).toEqual(["first", "second"]);
    expect(diskIOOperationCount.current).toBe(0);
  });
});

test("未消费操作达到硬顶后拒收，排空后重新开放", async (): Promise<void> => {
  let release: (() => void) | undefined;
  const held: Promise<void> = new Promise<void>((resolve): void => { release = resolve; });
  let last: Promise<void> = enqueueDiskIOOperation((): Promise<void> => held);
  for (let index: number = 1; index < DISK_WORKER_MAX_QUEUED_OPERATIONS; index++) last = enqueueDiskIOOperation((): void => undefined);
  await expect(enqueueDiskIOOperation((): void => undefined)).rejects.toThrow("capacity");
  release!(); await last;
  await expect(enqueueDiskIOOperation((): void => undefined)).resolves.toBeUndefined();
});
