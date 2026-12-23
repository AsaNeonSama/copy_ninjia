import { readFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { join } from "node:path";
import {
  BOT_STATUS_MICROSECONDS_PER_SECOND,
  BOT_STATUS_PERCENT_SCALE,
} from "../consts/botStatus";
import type { BotProcessStatus } from "../types/botStatus";

/** `calculateHostOtherMemoryBytes` 的纯计算与可注入读取依赖输入。 */
export interface CalculateHostOtherMemoryOptions {
  /** 当前 Bot 进程已占用的物理内存字节数。 */
  readonly currentProcessBytes: number;
  /** 当前生效的机器或容器内存总上限字节数。 */
  readonly memoryLimitBytes: number;
  /** 操作系统平台标识（默认 `process.platform`）。 */
  readonly platform?: NodeJS.Platform;
  /** `process.constrainedMemory()` 返回的约束内存字节数。 */
  readonly constrainedMemoryBytes: number;
  /** 宿主机总物理内存字节数（`os.totalmem()`）。 */
  readonly totalMemoryBytes: number;
  /** 宿主机空闲物理内存字节数（`os.freemem()`）。 */
  readonly freeMemoryBytes: number;
  /** 同步读取系统虚拟文本文件的只读回调；默认使用 `readFileSync(path, "utf8")`。 */
  readonly readTextFile?: (path: string) => string;
}

/** calculateBotProcessStatus 的原始采样输入。 */
export interface CalculateBotProcessStatusOptions {
  /** 进程已运行的秒数。 */
  readonly uptimeSeconds: number;
  /** 进程累计用户态 CPU 时间（微秒）。 */
  readonly cpuUserMicroseconds: number;
  /** 进程累计内核态 CPU 时间（微秒）。 */
  readonly cpuSystemMicroseconds: number;
  /** 当前可用的逻辑 CPU 核心数。 */
  readonly availableCpuCount: number;
  /** Bun 原生采样的进程物理内存占用字节数；无法采样时为 null。 */
  readonly memoryFootprintBytes: number | null;
  /** 容器或 cgroup 限制的内存上限字节数；无限制时为 0。 */
  readonly constrainedMemoryBytes: number;
  /** 宿主机总物理内存字节数。 */
  readonly totalMemoryBytes: number;
}

/**
 * 将非有限或小于等于 0 的数值归零。
 * @param value 待归一的数值。
 * @returns 大于 0 的有限数返回原值，否则返回 0。
 */
function finiteNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 把一次同步采样换算成有限的展示值。CPU 使用运行期累计值；
 * 多 Worker 消耗按可用逻辑核归一，结果表达可用算力中的平均份额。
 * @param options 进程运行时间、CPU 与内存的原始采样输入。
 * @returns 归一化后的进程状态指标。
 */
export function calculateBotProcessStatus({
  uptimeSeconds,
  cpuUserMicroseconds,
  cpuSystemMicroseconds,
  availableCpuCount,
  memoryFootprintBytes,
  constrainedMemoryBytes,
  totalMemoryBytes,
}: CalculateBotProcessStatusOptions): BotProcessStatus {
  const safeUptimeSeconds: number = finiteNonNegative(uptimeSeconds);
  const safeCpuCount: number = Math.max(1, Math.floor(finiteNonNegative(availableCpuCount)));
  const cpuMicroseconds: number = finiteNonNegative(cpuUserMicroseconds) +
    finiteNonNegative(cpuSystemMicroseconds);
  const elapsedCpuCapacity: number = safeUptimeSeconds *
    BOT_STATUS_MICROSECONDS_PER_SECOND * safeCpuCount;
  const averageCpuPercent: number = elapsedCpuCapacity === 0
    ? 0
    : Math.min(
      BOT_STATUS_PERCENT_SCALE,
      cpuMicroseconds / elapsedCpuCapacity * BOT_STATUS_PERCENT_SCALE
    );
  const safeMemoryBytes: number | null = memoryFootprintBytes !== null &&
    Number.isFinite(memoryFootprintBytes) && memoryFootprintBytes >= 0
    ? memoryFootprintBytes : null;
  const constrainedBytes: number = finiteNonNegative(constrainedMemoryBytes);
  const memoryLimitBytes: number = constrainedBytes > 0
    ? constrainedBytes
    : finiteNonNegative(totalMemoryBytes);
  const memoryPercent: number = memoryLimitBytes === 0 || safeMemoryBytes === null
    ? 0
    : safeMemoryBytes / memoryLimitBytes * BOT_STATUS_PERCENT_SCALE;
  return {
    uptimeSeconds: safeUptimeSeconds,
    averageCpuPercent,
    availableCpuCount: safeCpuCount,
    memoryFootprintBytes: safeMemoryBytes,
    memoryLimitBytes,
    memoryPercent,
  };
}

/**
 * 同步读取进程指标与 Bun 原生当前内存占用；无法采样时保留 null，不创建后台采样。
 * @returns 当前进程的 CPU、内存与运行时长状态快照。
 */
export function readBotProcessStatus(): BotProcessStatus {
  const cpuUsage: NodeJS.CpuUsage = process.cpuUsage();
  return calculateBotProcessStatus({
    uptimeSeconds: process.uptime(),
    cpuUserMicroseconds: cpuUsage.user,
    cpuSystemMicroseconds: cpuUsage.system,
    availableCpuCount: navigator.hardwareConcurrency,
    memoryFootprintBytes: Bun.unsafe.memoryFootprint() ?? null,
    constrainedMemoryBytes: process.constrainedMemory(),
    totalMemoryBytes: totalmem(),
  });
}

/** Linux cgroup v2 层级内存限额与当前用量的探测结果。 */
interface CgroupV2MemoryUsage {
  /** 是否在当前进程的 cgroup v2 祖先链中检测到有限 `memory.max` 约束。 */
  readonly constrained: boolean;
  /** 对应约束目录的 `memory.current` 字节数；未受约束或不可读时为 `null`。 */
  readonly usedBytes: number | null;
  /** 祖先链中最紧的有限 `memory.max` 字节数；未受约束时为 `0`。 */
  readonly limitBytes: number;
}

/**
 * 严格解析十进制非负安全整数字节数（拒绝 `"max"` 与非法文本）。
 * @param raw 原始文本。
 * @returns 非负安全整数，非法时返回 `null`。
 */
function parseDecimalByteCount(raw: string): number | null {
  const trimmed: string = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const bytes: number = Number(trimmed);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}

/**
 * 解析 `/proc/self/cgroup` 中的 unified cgroup v2 相对路径，并返回从当前目录逐级向上至
 * `/sys/fs/cgroup`（含）的目录列表。路径非法或不含 unified 行时返回空列表。
 * @param readTextFile 同步文本读取函数。
 * @returns 待检查的 cgroup v2 目录列表（从最内层到根）。
 */
function resolveCgroupV2AncestorDirs(readTextFile: (path: string) => string): readonly string[] {
  let content: string;
  try {
    content = readTextFile("/proc/self/cgroup");
  } catch {
    return [];
  }
  const match: RegExpExecArray | null = /^0::([^\r\n]*)$/m.exec(content);
  if (match === null) return [];
  const rawRelPath: string = match[1]!.trim();
  if (!rawRelPath.startsWith("/") || rawRelPath.includes("\0")) return [];
  const segments: string[] = rawRelPath === "/" ? [] : rawRelPath.slice(1).split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return [];
  }
  const dirs: string[] = [];
  for (let depth: number = segments.length; depth >= 0; depth -= 1) {
    dirs.push(depth === 0 ? "/sys/fs/cgroup" : join("/sys/fs/cgroup", ...segments.slice(0, depth)));
  }
  return dirs;
}

/**
 * 探测 Linux 进程所属 cgroup v2 层级是否存在有限 `memory.max` 限额，并读取该最紧约束目录的 `memory.current`。
 * @param readTextFile 同步文本读取函数。
 * @returns cgroup v2 约束与当前用量探测结果。
 */
function readCgroupV2ConstrainedUsage(readTextFile: (path: string) => string): CgroupV2MemoryUsage {
  const dirs: readonly string[] = resolveCgroupV2AncestorDirs(readTextFile);
  let constrainingDir: string | null = null;
  let tightestLimit: number = 0;
  for (const dir of dirs) {
    try {
      const limitBytes: number | null = parseDecimalByteCount(readTextFile(join(dir, "memory.max")));
      if (limitBytes !== null && limitBytes > 0 && (constrainingDir === null || limitBytes < tightestLimit)) {
        constrainingDir = dir;
        tightestLimit = limitBytes;
      }
    } catch {
      // 忽略当前层级的不可读或缺失 `memory.max`，继续向上追溯祖先 cgroup。
    }
  }
  if (constrainingDir === null) {
    return { constrained: false, usedBytes: null, limitBytes: 0 };
  }
  try {
    const usedBytes: number | null = parseDecimalByteCount(
      readTextFile(join(constrainingDir, "memory.current"))
    );
    return { constrained: true, usedBytes, limitBytes: tightestLimit };
  } catch {
    return { constrained: true, usedBytes: null, limitBytes: tightestLimit };
  }
}

/**
 * 在无容器限额的 Linux 宿主机上优先读取 `/proc/meminfo` 的 `MemAvailable` 字节数，
 * 避免将可回收 page cache 误计为其他进程占用；不可读时返回 `null`。
 * @param readTextFile 同步文本读取函数。
 * @returns 可用内存字节数，或不可读时的 `null`。
 */
function readLinuxMemAvailableBytes(readTextFile: (path: string) => string): number | null {
  try {
    const text: string = readTextFile("/proc/meminfo");
    const match: RegExpExecArray | null = /^MemAvailable:\s*(\d+)\s*kB$/m.exec(text);
    if (match === null) return null;
    const bytes: number = Number(match[1]) * 1_024;
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * 默认的同步 UTF-8 文件读取函数。
 * @param path 待读取的文件绝对路径。
 * @returns UTF-8 解码后的文件文本内容。
 */
function defaultReadTextFile(path: string): string {
  return readFileSync(path, "utf8");
}

/**
 * 根据采集到的进程、容器与宿主机内存指标计算其他进程已用物理内存字节数：
 * - Linux 下优先按 `/proc/self/cgroup` 向上解析 cgroup v2 有限 `memory.max` 约束并读取对应目录 `memory.current`；
 * - 若未命中 cgroup v2 限额但运行环境报告了严格小于宿主机总内存的约束上限（如 cgroup v1），保守返回 `0` 而不混减宿主机指标；
 * - 无容器限额时在 Linux 优先使用 `/proc/meminfo` 的 `MemAvailable`（剔除可回收 page cache），其余环境回退 `totalMemoryBytes - freeMemoryBytes`。
 * @param options 进程、容器、宿主机内存指标与可选文件读取依赖。
 * @returns 归一化后的其他进程内存占用字节数（保证非负且与当前进程之和不超过总上限）。
 */
export function calculateHostOtherMemoryBytes({
  currentProcessBytes,
  memoryLimitBytes,
  platform = process.platform,
  constrainedMemoryBytes,
  totalMemoryBytes,
  freeMemoryBytes,
  readTextFile = defaultReadTextFile,
}: CalculateHostOtherMemoryOptions): number {
  const safeCurrentBytes: number = finiteNonNegative(currentProcessBytes);
  const explicitLimitBytes: number = finiteNonNegative(memoryLimitBytes);
  const hostTotalBytes: number = finiteNonNegative(totalMemoryBytes);
  const constrainedBytes: number = finiteNonNegative(constrainedMemoryBytes);

  if (platform === "linux") {
    const cgroupV2: CgroupV2MemoryUsage = readCgroupV2ConstrainedUsage(readTextFile);
    if (cgroupV2.constrained) {
      if (cgroupV2.usedBytes === null) return 0;
      const safeLimitBytes: number =
        explicitLimitBytes > 0 ? explicitLimitBytes : cgroupV2.limitBytes;
      const clampedUsedBytes: number = Math.min(
        safeLimitBytes,
        Math.max(safeCurrentBytes, cgroupV2.usedBytes)
      );
      return Math.max(0, clampedUsedBytes - safeCurrentBytes);
    }
  }

  // Bun 在无容器限额的 Linux 宿主机上可能令 `process.constrainedMemory()` 返回 `os.totalmem()`，
  // 因此仅当约束值严格小于宿主机物理内存（或宿主机总量为 0）时才视为外部容器限额。
  const isExternalConstrained: boolean =
    constrainedBytes > 0 && (hostTotalBytes === 0 || constrainedBytes < hostTotalBytes);
  if (isExternalConstrained) return 0;

  const availableBytes: number =
    (platform === "linux" ? readLinuxMemAvailableBytes(readTextFile) : null) ??
    finiteNonNegative(freeMemoryBytes);
  const hostUsedBytes: number = Math.max(0, hostTotalBytes - availableBytes);
  const safeLimitBytes: number =
    explicitLimitBytes > 0 ? explicitLimitBytes : hostTotalBytes;
  const clampedSystemUsedBytes: number = Math.min(
    safeLimitBytes,
    Math.max(safeCurrentBytes, hostUsedBytes)
  );
  return Math.max(0, clampedSystemUsedBytes - safeCurrentBytes);
}

/**
 * 同步计算当前机器或容器内除本 Bot 进程外的其他进程已用物理内存字节数。
 * @param currentProcessBytes 当前 Bot 进程已占用的物理内存字节数。
 * @param memoryLimitBytes 当前生效的机器或容器内存总上限字节数。
 * @returns 归一化后的其他进程内存占用字节数（保证非负且与当前进程之和不超过总上限）。
 */
export function readHostOtherMemoryBytes(
  currentProcessBytes: number,
  memoryLimitBytes: number
): number {
  return calculateHostOtherMemoryBytes({
    currentProcessBytes,
    memoryLimitBytes,
    platform: process.platform,
    constrainedMemoryBytes: process.constrainedMemory(),
    totalMemoryBytes: totalmem(),
    freeMemoryBytes: freemem(),
  });
}
