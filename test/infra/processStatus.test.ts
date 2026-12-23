import { describe, expect, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";
import {
  calculateBotProcessStatus,
  calculateHostOtherMemoryBytes,
  readBotProcessStatus,
} from "../../packages/infra/processStatus";
import type { BotProcessStatus } from "../../packages/types/botStatus";

describe("Bot 本机进程状态", () => {
  test("CPU 按可用逻辑核归一，内存优先使用容器约束", () => {
    const status: BotProcessStatus = calculateBotProcessStatus({
      uptimeSeconds: 3_600,
      cpuUserMicroseconds: 3_000_000_000,
      cpuSystemMicroseconds: 600_000_000,
      availableCpuCount: 4,
      memoryFootprintBytes: 512 * 1_024 * 1_024,
      constrainedMemoryBytes: 8 * 1_024 * 1_024 * 1_024,
      totalMemoryBytes: 16 * 1_024 * 1_024 * 1_024,
    });

    expect(status.averageCpuPercent).toBe(25);
    expect(status.memoryLimitBytes).toBe(8 * 1_024 * 1_024 * 1_024);
    expect(status.memoryPercent).toBe(6.25);
  });

  test("没有容器约束时回退物理内存，异常采样不产生 NaN 或零核", () => {
    const status: BotProcessStatus = calculateBotProcessStatus({
      uptimeSeconds: Number.NaN,
      cpuUserMicroseconds: Number.POSITIVE_INFINITY,
      cpuSystemMicroseconds: -1,
      availableCpuCount: 0,
      memoryFootprintBytes: -1,
      constrainedMemoryBytes: 0,
      totalMemoryBytes: 4_096,
    });

    expect(status).toEqual({
      uptimeSeconds: 0,
      averageCpuPercent: 0,
      availableCpuCount: 1,
      memoryFootprintBytes: null,
      memoryLimitBytes: 4_096,
      memoryPercent: 0,
    });
  });

  test("当前 Bun 的同步采样返回有限且非负的进程指标", () => {
    const status: BotProcessStatus = readBotProcessStatus();
    for (const value of Object.values(status)) {
      if (value === null) continue;
      expect(Number.isFinite(value)).toBeTrue();
      expect(value).toBeGreaterThanOrEqual(0);
    }
    expect(status.availableCpuCount).toBe(
      Math.max(1, Math.floor(navigator.hardwareConcurrency))
    );
    expect(status.memoryLimitBytes).toBeGreaterThan(0);
  });

  test("每次读取 Bun 当前进程占用，后续采样可以下降", () => {
    const memory: Mock<typeof Bun.unsafe.memoryFootprint> = spyOn(Bun.unsafe, "memoryFootprint")
      .mockReturnValueOnce(8_192).mockReturnValueOnce(4_096);
    const rss: Mock<typeof process.memoryUsage.rss> = spyOn(process.memoryUsage, "rss").mockImplementation((): never => {
      throw new Error("RSS must not be queried for bot status.");
    });
    try {
      expect(readBotProcessStatus().memoryFootprintBytes).toBe(8_192);
      expect(readBotProcessStatus().memoryFootprintBytes).toBe(4_096);
      expect(memory).toHaveBeenCalledTimes(2);
      expect(rss).not.toHaveBeenCalled();
    } finally {
      memory.mockRestore();
      rss.mockRestore();
    }
  });

  test("原生占用不可用时返回 null，不转换成零或读取 RSS", () => {
    const memory: Mock<typeof Bun.unsafe.memoryFootprint> = spyOn(Bun.unsafe, "memoryFootprint").mockReturnValue(undefined);
    const rss: Mock<typeof process.memoryUsage.rss> = spyOn(process.memoryUsage, "rss").mockImplementation((): never => {
      throw new Error("RSS fallback must not be queried for bot status.");
    });
    try {
      const status: BotProcessStatus = readBotProcessStatus();
      expect(status.memoryFootprintBytes).toBeNull();
      expect(status.memoryPercent).toBe(0);
      expect(rss).not.toHaveBeenCalled();
    } finally {
      memory.mockRestore();
      rss.mockRestore();
    }
  });

  test("无容器限额的 Linux 宿主机即使 constrainedMemory 等于 totalmem 也读取 /proc/meminfo MemAvailable", () => {
    const gib: number = 1_024 * 1_024 * 1_024;
    const files: Readonly<Record<string, string>> = {
      "/proc/self/cgroup": "0::/user.slice/user-0.slice/session-1.scope\n",
      "/sys/fs/cgroup/user.slice/user-0.slice/session-1.scope/memory.max": "max\n",
      "/sys/fs/cgroup/user.slice/user-0.slice/memory.max": "max\n",
      "/sys/fs/cgroup/user.slice/memory.max": "max\n",
      "/proc/meminfo": "MemTotal:        8388608 kB\nMemFree:         1048576 kB\nMemAvailable:    5242880 kB\n",
    };
    const otherBytes: number = calculateHostOtherMemoryBytes({
      currentProcessBytes: 512 * 1_024 * 1_024,
      memoryLimitBytes: 8 * gib,
      platform: "linux",
      constrainedMemoryBytes: 8 * gib,
      totalMemoryBytes: 8 * gib,
      freeMemoryBytes: 1 * gib,
      readTextFile: (path: string): string => {
        const text: string | undefined = files[path];
        if (text === undefined) throw new Error(`ENOENT: ${path}`);
        return text;
      },
    });
    // 8 GiB total - 5 GiB MemAvailable = 3 GiB host used; minus 0.5 GiB current = 2.5 GiB other
    expect(otherBytes).toBe(2.5 * gib);
  });

  test("Linux cgroup v2 嵌套目录存在有限 memory.max 时读取对应最紧约束目录的 memory.current", () => {
    const mib: number = 1_024 * 1_024;
    const files: Readonly<Record<string, string>> = {
      "/proc/self/cgroup": "0::/system.slice/copy-ninjia.service\n",
      "/sys/fs/cgroup/system.slice/copy-ninjia.service/memory.max": String(1_024 * mib),
      "/sys/fs/cgroup/system.slice/copy-ninjia.service/memory.current": String(600 * mib),
      "/sys/fs/cgroup/system.slice/memory.max": String(2_048 * mib),
      "/sys/fs/cgroup/system.slice/memory.current": String(900 * mib),
    };
    const otherBytes: number = calculateHostOtherMemoryBytes({
      currentProcessBytes: 200 * mib,
      memoryLimitBytes: Number.POSITIVE_INFINITY,
      platform: "linux",
      constrainedMemoryBytes: 1_024 * mib,
      totalMemoryBytes: 8_192 * mib,
      freeMemoryBytes: 4_096 * mib,
      readTextFile: (path: string): string => {
        const text: string | undefined = files[path];
        if (text === undefined) throw new Error(`ENOENT: ${path}`);
        return text;
      },
    });
    expect(otherBytes).toBe(400 * mib);
  });

  test("非 cgroup v2 外部容器限额（constrainedMemory < totalmem）且无 cgroup v2 用量时保守返回 0", () => {
    const gib: number = 1_024 * 1_024 * 1_024;
    const otherBytes: number = calculateHostOtherMemoryBytes({
      currentProcessBytes: 256 * 1_024 * 1_024,
      memoryLimitBytes: 2 * gib,
      platform: "linux",
      constrainedMemoryBytes: 2 * gib,
      totalMemoryBytes: 8 * gib,
      freeMemoryBytes: 1 * gib,
      readTextFile: (): string => {
        throw new Error("ENOENT");
      },
    });
    expect(otherBytes).toBe(0);
  });
});
