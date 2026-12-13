import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { loggerStub } from "../helpers/loggerMock";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import * as realFsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { InstanceLockOptions } from "../../packages/infra/storage/instanceLock";
import type { ProcessIdentity } from "../../packages/types/storage";

/**
 * guard 协议的 candidate 用 link() 直接发布成 bot.lock.guard，没有 rename 兜底。
 * 这里注入可观测的文件句柄，断言数据与目录项都在 link() 之前落盘。
 */
const operations: string[] = [];
const openNames = new Map<number, string>();
const fdFiles = new WeakMap<Bun.BunFile, number>();
const realBunFile = Bun.file;
let bunFileOverride: ((path: unknown, file: Bun.BunFile) => Bun.BunFile | undefined) | undefined;
Bun.file = ((path: any, options?: any): any => {
  const file = realBunFile(path, options);
  if (typeof path === "number") fdFiles.set(file, path);
  if (bunFileOverride !== undefined) {
    const overridden = bunFileOverride(path, file);
    if (overridden !== undefined) return overridden;
  }
  return file;
}) as typeof Bun.file;
const realBunWrite = Bun.write;
Bun.write = (async (target: any, input: any, options?: any): Promise<number> => {
  const fd: number | undefined = fdFiles.get(target);
  if (fd !== undefined && openNames.has(fd)) {
    operations.push(`write:${openNames.get(fd)}`);
  }
  return realBunWrite(target, input, options);
}) as typeof Bun.write;
afterAll((): void => {
  Bun.write = realBunWrite;
  Bun.file = realBunFile;
});

// mock.module 会就地改写 node:fs/promises 的命名空间对象；真实实现在打桩之前快照下来。
const realFs = { ...realFsPromises };
const realOpen = realFs.open;
const realLink = realFs.link;
let failCandidateSync: boolean = false;
let failCandidateDirectorySync: boolean = false;

mock.module("../../packages/infra/logger", () => ({
  logger: loggerStub({ error: mock((..._args: unknown[]): void => {}) }),
}));

mock.module("node:fs/promises", () => ({
  ...realFs,
  open: async (path: unknown, flags: unknown, mode?: unknown) => {
    const handle = await realOpen(path as string, flags as string, mode as number | undefined);
    const name: string = basename(String(path));
    openNames.set(handle.fd, name);
    return {
      fd: handle.fd,
      sync: async (): Promise<void> => {
        operations.push(`sync:${name}`);
        if (failCandidateSync && name.startsWith("bot.lock.guard.candidate.")) {
          throw new Error("injected candidate fsync failure");
        }
        if (
          failCandidateDirectorySync &&
          name === basename(testDir) &&
          operations.some((entry) => entry.startsWith("close:bot.lock.guard.candidate."))
        ) {
          throw new Error("injected candidate directory fsync failure");
        }
        await handle.sync();
      },
      close: async (): Promise<void> => {
        operations.push(`close:${name}`);
        openNames.delete(handle.fd);
        await handle.close();
      },
    };
  },
  link: async (existingPath: unknown, newPath: unknown): Promise<void> => {
    operations.push(`link:${basename(String(newPath))}`);
    await realLink(existingPath as string, newPath as string);
  },
}));

const {
  acquireSingleInstanceLock,
  parseLinuxProcessStat,
  readLinuxProcessIdentity,
  releaseSingleInstanceLock,
} = await import("../../packages/infra/storage/instanceLock");

const TOKEN = "123456789:test-secret-durability";
const BOOT_ID = "11111111-1111-4111-8111-111111111111";
let testDir: string;
let lockFilePath: string;

function lockOptions(): InstanceLockOptions {
  const current: ProcessIdentity = { pid: process.pid, startTimeTicks: "4242", bootId: BOOT_ID };
  return {
    currentIdentity: current,
    readProcessIdentity: async (pid: number) => (pid === process.pid ? current : null),
  };
}

beforeEach(() => {
  operations.length = 0;
  failCandidateSync = false;
  failCandidateDirectorySync = false;
  bunFileOverride = undefined;
  testDir = mkdtempSync(join(tmpdir(), "storage-lock-durability-"));
  lockFilePath = join(testDir, "bot.lock");
});

afterEach(async () => {
  failCandidateSync = false;
  failCandidateDirectorySync = false;
  bunFileOverride = undefined;
  await releaseSingleInstanceLock(TOKEN, lockFilePath, lockOptions());
  rmSync(testDir, { recursive: true, force: true });
});

function guardCandidates(): string[] {
  return readdirSync(testDir).filter((entry) => entry.startsWith("bot.lock.guard.candidate."));
}

describe("bot.lock.guard 发布前的持久化", () => {
  test("candidate 的数据与目录项都在 link() 之前落盘", async () => {
    await acquireSingleInstanceLock(TOKEN, lockFilePath, lockOptions());

    const guardCandidate: string[] = operations.filter((entry) => entry.includes("bot.lock.guard.candidate."));
    const candidateWrite: number = operations.findIndex((entry) => entry.startsWith("write:bot.lock.guard.candidate."));
    const candidateSync: number = operations.findIndex((entry) => entry.startsWith("sync:bot.lock.guard.candidate."));
    const candidateClose: number = operations.findIndex((entry) => entry.startsWith("close:bot.lock.guard.candidate."));
    // 数据根 preflight 自己也会 fsync 一次根目录；只看 candidate 关闭之后的那次。
    const directorySync: number = operations.indexOf(`sync:${basename(testDir)}`, candidateClose);
    const guardLink: number = operations.indexOf("link:bot.lock.guard");

    expect(guardCandidate.length).toBeGreaterThan(0);
    expect(guardLink).toBeGreaterThanOrEqual(0);
    // 写 -> fsync 文件 -> close -> fsync 父目录 -> 才允许发布 guard。
    expect(candidateWrite).toBeGreaterThanOrEqual(0);
    expect(candidateSync).toBeGreaterThan(candidateWrite);
    expect(candidateClose).toBeGreaterThan(candidateSync);
    expect(directorySync).toBeGreaterThan(candidateClose);
    expect(guardLink).toBeGreaterThan(directorySync);
  });

  test("candidate 文件 fsync 失败时不遗留辅助文件", async () => {
    failCandidateSync = true;

    await expect(acquireSingleInstanceLock(TOKEN, lockFilePath, lockOptions()))
      .rejects.toThrow("injected candidate fsync failure");

    expect(guardCandidates()).toEqual([]);
  });

  test("candidate 目录 fsync 失败时不遗留辅助文件", async () => {
    failCandidateDirectorySync = true;

    await expect(acquireSingleInstanceLock(TOKEN, lockFilePath, lockOptions()))
      .rejects.toThrow("injected candidate directory fsync failure");

    expect(guardCandidates()).toEqual([]);
  });
});

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

describe("单实例锁 fail-closed 校验与竞态/错误边界", () => {
  test("parseLinuxProcessStat 拒绝缺失括号或尾随空格的畸形 /proc stat", () => {
    for (const malformed of [
      "(comm) S 1 2 3",
      "123 (unclosed S 1 2 3",
      "123 (comm)S 1 2 3",
      "123 (comm) S 1 2 3",
    ]) {
      expect(() => parseLinuxProcessStat(malformed)).toThrow("Invalid Linux /proc process stat format.");
    }
  });

  test("进程身份校验拒绝非法三元组，readLinuxProcessIdentity 透传非 ENOENT 错误", async () => {
    await expect(acquireSingleInstanceLock(TOKEN, lockFilePath, {
      currentIdentity: { pid: process.pid, startTimeTicks: "01", bootId: BOOT_ID },
      readProcessIdentity: async () => null,
    })).rejects.toThrow("Process identity reader returned an invalid Linux process identity.");

    await expect(acquireSingleInstanceLock(TOKEN, lockFilePath, {
      currentIdentity: { pid: process.pid, startTimeTicks: "42", bootId: "not-a-uuid" },
      readProcessIdentity: async () => null,
    })).rejects.toThrow("Process identity reader returned an invalid Linux process identity.");

    const probePid: number = 999_991;
    const probePath: string = `/proc/${probePid}/stat`;
    bunFileOverride = (path: unknown): Bun.BunFile | undefined => {
      if (path !== probePath) return undefined;
      return {
        text: async (): Promise<string> => {
          throw errnoError("EACCES", "permission denied on /proc stat");
        },
      } as unknown as Bun.BunFile;
    };
    await expect(readLinuxProcessIdentity(probePid)).rejects.toThrow("permission denied on /proc stat");
  });

  test("readBotLockRecord 与 deleteBotLock 正确区分 ENOENT 与真实 I/O 失败", async () => {
    // readBotLockRecord 遇到非 ENOENT 读取失败时 fail-closed 向上抛出。
    bunFileOverride = (path: unknown): Bun.BunFile | undefined => {
      if (path !== lockFilePath) return undefined;
      return {
        text: async (): Promise<string> => {
          throw errnoError("EIO", "lock read failed");
        },
      } as unknown as Bun.BunFile;
    };
    await expect(acquireSingleInstanceLock(TOKEN, lockFilePath, lockOptions()))
      .rejects.toThrow("lock read failed");

    // 先正常获取锁，再验证 releaseSingleInstanceLock 的 deleteBotLock 对 ENOENT 忽略、对非 ENOENT 抛出。
    bunFileOverride = undefined;
    await acquireSingleInstanceLock(TOKEN, lockFilePath, lockOptions());

    bunFileOverride = (path: unknown, file: Bun.BunFile): Bun.BunFile | undefined => {
      if (path !== lockFilePath) return undefined;
      return {
        text: (): Promise<string> => file.text(),
        delete: async (): Promise<void> => {
          throw errnoError("ENOENT", "already deleted");
        },
      } as unknown as Bun.BunFile;
    };
    await expect(releaseSingleInstanceLock(TOKEN, lockFilePath, lockOptions())).resolves.toBeUndefined();

    bunFileOverride = (path: unknown, file: Bun.BunFile): Bun.BunFile | undefined => {
      if (path !== lockFilePath) return undefined;
      return {
        text: (): Promise<string> => file.text(),
        delete: async (): Promise<void> => {
          throw errnoError("EACCES", "lock delete denied");
        },
      } as unknown as Bun.BunFile;
    };
    await expect(releaseSingleInstanceLock(TOKEN, lockFilePath, lockOptions()))
      .rejects.toThrow("lock delete denied");
  });

  test("guard 恢复二次核验遇到 ENOENT 竞态重试成功，非 ENOENT 失败透传并清理辅助文件", async () => {
    const guardPath: string = `${lockFilePath}.guard`;
    const staleGuard: string = `v2:999998:123:${BOOT_ID}`;

    // 场景一：首次读到 stale guard，进入 recovery 后二次重读遇到 ENOENT（另一进程刚删掉 guard），循环重试并成功取锁。
    await Bun.write(guardPath, staleGuard);
    let guardReads: number = 0;
    bunFileOverride = (path: unknown, file: Bun.BunFile): Bun.BunFile | undefined => {
      if (path !== guardPath) return undefined;
      return {
        text: async (): Promise<string> => {
          guardReads++;
          if (guardReads === 2) {
            await realBunFile(guardPath).delete().catch((): undefined => undefined);
            throw errnoError("ENOENT", "guard vanished during recovery");
          }
          return file.text();
        },
        delete: (): Promise<void> => file.delete(),
      } as unknown as Bun.BunFile;
    };
    await expect(acquireSingleInstanceLock(TOKEN, lockFilePath, lockOptions())).resolves.toBeUndefined();
    expect(guardReads).toBeGreaterThanOrEqual(2);

    // 场景二：进入 recovery 后二次重读遇到非 ENOENT I/O 错误，fail-closed 抛出且不留 recovery/candidate。
    bunFileOverride = undefined;
    await Bun.write(guardPath, staleGuard);
    guardReads = 0;
    bunFileOverride = (path: unknown, file: Bun.BunFile): Bun.BunFile | undefined => {
      if (path !== guardPath) return undefined;
      return {
        text: async (): Promise<string> => {
          guardReads++;
          if (guardReads === 2) throw errnoError("EIO", "guard re-read failed");
          return file.text();
        },
        delete: (): Promise<void> => file.delete(),
      } as unknown as Bun.BunFile;
    };
    await expect(acquireSingleInstanceLock(TOKEN, lockFilePath, lockOptions()))
      .rejects.toThrow("guard re-read failed");
    expect(guardCandidates()).toEqual([]);
    expect(await realBunFile(`${guardPath}.recovery`).exists()).toBeFalse();
    bunFileOverride = undefined;
    await realBunFile(guardPath).delete().catch((): undefined => undefined);
  });

  test("releasePidFileLock 忽略 guard 已消失的 ENOENT，透传非 ENOENT 错误", async () => {
    const guardPath: string = `${lockFilePath}.guard`;

    bunFileOverride = (path: unknown, file: Bun.BunFile): Bun.BunFile | undefined => {
      if (path !== guardPath) return undefined;
      return {
        text: async (): Promise<string> => {
          await realBunFile(guardPath).delete().catch((): undefined => undefined);
          throw errnoError("ENOENT", "guard vanished before release");
        },
        delete: (): Promise<void> => file.delete(),
      } as unknown as Bun.BunFile;
    };
    await expect(acquireSingleInstanceLock(TOKEN, lockFilePath, lockOptions())).resolves.toBeUndefined();

    bunFileOverride = (path: unknown, file: Bun.BunFile): Bun.BunFile | undefined => {
      if (path !== guardPath) return undefined;
      return {
        text: (): Promise<string> => file.text(),
        delete: async (): Promise<void> => {
          throw errnoError("EIO", "guard delete failed");
        },
      } as unknown as Bun.BunFile;
    };
    await expect(acquireSingleInstanceLock(TOKEN, lockFilePath, lockOptions()))
      .rejects.toThrow("guard delete failed");
    bunFileOverride = undefined;
    await realBunFile(guardPath).delete().catch((): undefined => undefined);
  });
});
