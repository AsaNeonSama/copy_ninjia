import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as realBoundedBatch from "../../packages/libs/boundedSettledBatch";
import type {
  BoundedBatchExecution,
  BoundedBatchResult,
  RunBoundedSettledBatchOptions,
} from "../../packages/libs/boundedSettledBatch";
import {
  randomImageDirectoryCache,
  randomImageDirectoryLoads,
  randomImageFileMutationQueues,
  randomImageGalleryCache,
  randomImageGalleryLoads,
} from "../../packages/cache/main/hImage";
import type {
  RandomImageDirectoryCache,
  RandomImageGalleryCache,
  StoreRandomImageResult,
} from "../../packages/types/imageGallery";

const realBoundedBatchSnapshot = { ...realBoundedBatch };
const realRunBoundedSettledBatch: typeof realBoundedBatch.runBoundedSettledBatch =
  realBoundedBatchSnapshot.runBoundedSettledBatch;
let batchHook: (<T, R>(
  options: RunBoundedSettledBatchOptions<T, R>
) => Promise<BoundedBatchResult<T, R>[]>) | null = null;
mock.module("../../packages/libs/boundedSettledBatch", () => ({
  ...realBoundedBatchSnapshot,
  runBoundedSettledBatch: <T, R>(
    options: RunBoundedSettledBatchOptions<T, R>
  ): Promise<BoundedBatchResult<T, R>[]> =>
    batchHook !== null ? batchHook(options) : realRunBoundedSettledBatch(options),
}));

const {
  adoptRandomImageDirectory,
  deleteRandomImageFile,
  inspectRandomImageDirectory,
  storeRandomImage,
} = await import("../../packages/infra/imageGallery");
const {
  readOrLoadRandomImageCache,
  readOrLoadRandomImageGalleryCache,
  recordCachedRandomImage,
  removeCachedRandomImageName,
} = await import("../../packages/infra/imageGallery/cache");

const JPEG: Uint8Array = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const PNG: Uint8Array = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const roots: string[] = [];

function temporaryRoot(): string {
  const root: string = mkdtempSync(join(tmpdir(), "copy-ninjia-image-concurrency-"));
  roots.push(root);
  return root;
}

function currentDirectoryCache(): RandomImageDirectoryCache | null {
  return randomImageDirectoryCache.current;
}

function currentGalleryCache(): RandomImageGalleryCache | null {
  return randomImageGalleryCache.current;
}

function directoryCacheNames(): string[] | null {
  return randomImageDirectoryCache.current?.names ?? null;
}

function galleryCacheNames(): string[] | null {
  return randomImageGalleryCache.current?.entries.map((entry): string => entry.fileName) ?? null;
}

async function prepareRandomImageDir(directory: string): Promise<void> {
  adoptRandomImageDirectory(directory, await inspectRandomImageDirectory(directory));
}

afterEach(() => {
  batchHook = null;
  randomImageDirectoryCache.current = null;
  randomImageGalleryCache.current = null;
  randomImageDirectoryLoads.clear();
  randomImageGalleryLoads.clear();
  randomImageFileMutationQueues.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("imageGallery 冷缓存并发加载、代际失效与同目标串行收图/删图", () => {
  test("同目录并发冷读字典序缓存与图库缓存均合并为单次 singleflight 扫描", async () => {
    const root: string = temporaryRoot();
    await Bun.write(join(root, "a.png"), PNG);
    await Bun.write(join(root, "b.jpg"), JPEG);

    const dirLoad1 = readOrLoadRandomImageCache(root);
    const dirLoad2 = readOrLoadRandomImageCache(root);
    expect(randomImageDirectoryLoads.size).toBe(1);
    const [dirA, dirB] = await Promise.allSettled([dirLoad1, dirLoad2]);
    expect(dirA.status).toBe("fulfilled");
    expect(dirB.status).toBe("fulfilled");
    if (dirA.status === "fulfilled" && dirB.status === "fulfilled") {
      expect(dirA.value).toBe(dirB.value);
      expect(dirA.value.names).toEqual(["a.png", "b.jpg"]);
    }
    expect(randomImageDirectoryLoads.size).toBe(0);

    let galleryBatchCalls: number = 0;
    const galleryGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const galleryPaused: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    batchHook = <T, R>(options: RunBoundedSettledBatchOptions<T, R>): Promise<BoundedBatchResult<T, R>[]> => {
      galleryBatchCalls += 1;
      return realRunBoundedSettledBatch({
        ...options,
        execute: async (execution: BoundedBatchExecution<T>): Promise<R> => {
          if (execution.index === 0) {
            galleryPaused.resolve();
            await galleryGate.promise;
          }
          return options.execute(execution);
        },
      });
    };

    const galLoad1 = readOrLoadRandomImageGalleryCache(root);
    const galLoad2 = readOrLoadRandomImageGalleryCache(root);
    await galleryPaused.promise;
    expect(galleryBatchCalls).toBe(1);
    expect(randomImageGalleryLoads.size).toBe(1);
    galleryGate.resolve();
    const [galA, galB] = await Promise.allSettled([galLoad1, galLoad2]);
    expect(galA.status).toBe("fulfilled");
    expect(galB.status).toBe("fulfilled");
    if (galA.status === "fulfilled" && galB.status === "fulfilled") {
      expect(galA.value).toBe(galB.value);
      expect(galA.value.entries.map((entry): string => entry.fileName).sort()).toEqual(["a.png", "b.jpg"]);
    }
    expect(randomImageGalleryLoads.size).toBe(0);
  });

  test("冷缓存目录枚举后与文件探测期间插入上传或删除，旧扫描结果作废并重读至与最终目录一致", async () => {
    const root: string = temporaryRoot();
    const staging: string = temporaryRoot();
    const existingName: string = `${Bun.SHA256.hash(PNG, "hex")}.png`;
    const uploadedName: string = `${Bun.SHA256.hash(JPEG, "hex")}.jpg`;
    await Bun.write(join(root, existingName), PNG);
    await Bun.write(join(staging, uploadedName), JPEG);

    // 1. 字典序冷加载挂起在 readdir 期间并发落盘并推进代际（此时双缓存均为 null），旧扫描必须作废重读。
    const loadingDir = readOrLoadRandomImageCache(root);
    cpSync(join(staging, uploadedName), join(root, uploadedName));
    await recordCachedRandomImage(root, uploadedName);
    const dirCache = await loadingDir;
    expect(dirCache.names).toEqual([existingName, uploadedName].sort());

    // 2. 字典序冷加载期间并发删除（双缓存均为 null），旧扫描必须作废重读。
    randomImageDirectoryCache.current = null;
    const loadingDirAfterDelete = readOrLoadRandomImageCache(root);
    rmSync(join(root, uploadedName));
    removeCachedRandomImageName(root, uploadedName);
    expect((await loadingDirAfterDelete).names).toEqual([existingName]);

    // 3. 图库冷加载：在 readdir 之后、lstat 探测期间并发上传新图并删除旧图，最终两份缓存与目录一致。
    randomImageGalleryCache.current = null;
    let galleryBatchCount: number = 0;
    const statPaused: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const statGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    batchHook = <T, R>(options: RunBoundedSettledBatchOptions<T, R>): Promise<BoundedBatchResult<T, R>[]> => {
      galleryBatchCount += 1;
      const currentBatch: number = galleryBatchCount;
      return realRunBoundedSettledBatch({
        ...options,
        execute: async (execution: BoundedBatchExecution<T>): Promise<R> => {
          const result: R = await options.execute(execution);
          if (currentBatch === 1 && execution.index === 0) {
            statPaused.resolve();
            await statGate.promise;
          }
          return result;
        },
      });
    };

    const loadingGallery = readOrLoadRandomImageGalleryCache(root);
    await statPaused.promise;
    expect(await storeRandomImage(root, JPEG)).toEqual({ status: "stored", fileName: uploadedName });
    expect(await deleteRandomImageFile(root, existingName)).toBeTrue();
    statGate.resolve();

    const galleryCache = await loadingGallery;
    expect(galleryBatchCount).toBe(2);
    expect(galleryCache.entries.map((entry): string => entry.fileName)).toEqual([uploadedName]);
    expect(directoryCacheNames()).toEqual([uploadedName]);
    expect(readdirSync(root)).toEqual([uploadedName]);
  });

  test("冷加载在途时执行 adoptRandomImageDirectory，旧扫描不会覆盖已接管的双缓存", async () => {
    const root: string = temporaryRoot();
    const first: string = `${"a".repeat(64)}.png`;
    const second: string = `${"b".repeat(64)}.png`;
    await Bun.write(join(root, first), PNG);
    await Bun.write(join(root, second), JPEG);
    const fullInspection = await inspectRandomImageDirectory(root);

    // 1. 字典序冷加载挂起在 readdir 期间同步接管完整快照，旧扫描不得覆写。
    rmSync(join(root, second));
    const coldDirLoad = readOrLoadRandomImageCache(root);
    adoptRandomImageDirectory(root, fullInspection);
    const dirResult = await coldDirLoad;
    expect(dirResult.names).toEqual([first, second]);
    expect(randomImageDirectoryCache.current?.names).toEqual([first, second]);

    // 2. 图库冷加载挂起在 lstat 期间接管完整快照，旧扫描不得覆写。
    randomImageDirectoryCache.current = null;
    randomImageGalleryCache.current = null;
    const galleryPaused: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const galleryGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    batchHook = <T, R>(options: RunBoundedSettledBatchOptions<T, R>): Promise<BoundedBatchResult<T, R>[]> =>
      realRunBoundedSettledBatch({
        ...options,
        execute: async (execution: BoundedBatchExecution<T>): Promise<R> => {
          if (execution.index === 0) {
            galleryPaused.resolve();
            await galleryGate.promise;
          }
          return options.execute(execution);
        },
      });

    const coldGalleryLoad = readOrLoadRandomImageGalleryCache(root);
    await galleryPaused.promise;

    adoptRandomImageDirectory(root, fullInspection);
    expect(directoryCacheNames()).toEqual([first, second]);

    galleryGate.resolve();
    const galleryResult = await coldGalleryLoad;
    expect(galleryResult.entries.map((entry): string => entry.fileName).sort()).toEqual([first, second]);
    expect(directoryCacheNames()).toEqual([first, second]);
    expect(galleryCacheNames()?.sort()).toEqual([first, second]);
  });

  test("冷加载旧目录在途时热重载 adoptRandomImageDirectory 切换至新目录，旧扫描仅返回本地快照而不覆写新目录双缓存", async () => {
    const dirA: string = temporaryRoot();
    const dirB: string = temporaryRoot();
    const fileA: string = `${"a".repeat(64)}.png`;
    const fileB: string = `${"b".repeat(64)}.jpg`;
    await Bun.write(join(dirA, fileA), PNG);
    await Bun.write(join(dirB, fileB), JPEG);
    const inspectionB = await inspectRandomImageDirectory(dirB);

    // 1. 字典序冷加载 dirA 在途时热重载切换到 dirB：返回 dirA 本地快照，单例双缓存保持 dirB。
    const coldDirA = readOrLoadRandomImageCache(dirA);
    adoptRandomImageDirectory(dirB, inspectionB);
    const snapshotDirA = await coldDirA;
    expect(snapshotDirA).toEqual({ directory: dirA, names: [fileA] });
    expect(randomImageDirectoryCache.current).toEqual({ directory: dirB, names: [fileB] });
    expect(randomImageGalleryCache.current?.directory).toBe(dirB);
    expect(galleryCacheNames()).toEqual([fileB]);

    // 2. 图库冷加载 dirA 挂起在 lstat 阶段时热重载切换到 dirB：返回 dirA 本地快照，单例双缓存保持 dirB。
    randomImageDirectoryCache.current = null;
    randomImageGalleryCache.current = null;
    let dirAGalleryBatchCount: number = 0;
    const galleryPaused: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const galleryGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    batchHook = <T, R>(options: RunBoundedSettledBatchOptions<T, R>): Promise<BoundedBatchResult<T, R>[]> => {
      dirAGalleryBatchCount += 1;
      const currentBatch: number = dirAGalleryBatchCount;
      return realRunBoundedSettledBatch({
        ...options,
        execute: async (execution: BoundedBatchExecution<T>): Promise<R> => {
          if (currentBatch === 1 && execution.index === 0) {
            galleryPaused.resolve();
            await galleryGate.promise;
          }
          return options.execute(execution);
        },
      });
    };

    const coldGalleryA = readOrLoadRandomImageGalleryCache(dirA);
    await galleryPaused.promise;
    adoptRandomImageDirectory(dirB, inspectionB);
    galleryGate.resolve();

    const snapshotGalleryA = await coldGalleryA;
    expect(snapshotGalleryA.directory).toBe(dirA);
    expect(snapshotGalleryA.entries.map((entry): string => entry.fileName)).toEqual([fileA]);
    expect(currentDirectoryCache()).toEqual({ directory: dirB, names: [fileB] });
    expect(currentGalleryCache()?.directory).toBe(dirB);
    expect(galleryCacheNames()).toEqual([fileB]);
  });

  test("并发保存相同 SHA-256 图片只返回一次 stored 其余为 existing，不同目录同名文件互不阻塞", async () => {
    const rootA: string = temporaryRoot();
    const rootB: string = temporaryRoot();
    await prepareRandomImageDir(rootA);
    const expectedName: string = `${Bun.SHA256.hash(JPEG, "hex")}.jpg`;

    const settled = await Promise.allSettled([
      storeRandomImage(rootA, JPEG),
      storeRandomImage(rootA, JPEG),
      storeRandomImage(rootA, JPEG),
      storeRandomImage(rootA, JPEG),
    ]);
    const results: StoreRandomImageResult[] = settled.map((item): StoreRandomImageResult => {
      if (item.status !== "fulfilled") throw item.reason;
      return item.value;
    });
    expect(results.filter((item): boolean => item.status === "stored")).toEqual([
      { status: "stored", fileName: expectedName },
    ]);
    expect(results.filter((item): boolean => item.status === "existing")).toHaveLength(3);
    expect(readdirSync(rootA)).toEqual([expectedName]);
    expect(randomImageDirectoryCache.current?.names).toEqual([expectedName]);
    expect(galleryCacheNames()).toEqual([expectedName]);
    expect(randomImageFileMutationQueues.size).toBe(0);

    // 不同目录同名文件并行写入：rootA 写入悬停时，rootB 仍可立即完成。
    const targetBName: string = `${Bun.SHA256.hash(PNG, "hex")}.png`;
    const rootAGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const rootAStarted: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const realWrite: typeof Bun.write = Bun.write;
    const writeSpy = spyOn(Bun, "write").mockImplementation(
      (async (path: string, data: Uint8Array): Promise<number> => {
        if (path.startsWith(rootA)) {
          rootAStarted.resolve();
          await rootAGate.promise;
        }
        return realWrite(path, data);
      }) as typeof Bun.write
    );
    try {
      const storeA = storeRandomImage(rootA, PNG);
      await rootAStarted.promise;
      expect(await storeRandomImage(rootB, PNG)).toEqual({ status: "stored", fileName: targetBName });
      rootAGate.resolve();
      expect(await storeA).toEqual({ status: "stored", fileName: targetBName });
    } finally {
      rootAGate.resolve();
      writeSpy.mockRestore();
    }
  });

  test("同目标写入失败或遇到同名非普通文件时清理临时文件并释放串行队列，随后重试与同目标删除串行一致", async () => {
    const root: string = temporaryRoot();
    await prepareRandomImageDir(root);
    const expectedName: string = `${Bun.SHA256.hash(PNG, "hex")}.png`;
    const realWrite: typeof Bun.write = Bun.write;
    let failOnce: boolean = true;
    const writeSpy = spyOn(Bun, "write").mockImplementation(
      (async (path: string, data: Uint8Array): Promise<number> => {
        if (failOnce) {
          failOnce = false;
          await realWrite(path, data);
          throw Object.assign(new Error("simulated disk full"), { code: "ENOSPC" });
        }
        return realWrite(path, data);
      }) as typeof Bun.write
    );
    try {
      await expect(storeRandomImage(root, PNG)).rejects.toMatchObject({ code: "ENOSPC" });
      expect(readdirSync(root)).toEqual([]);
      expect(randomImageDirectoryCache.current?.names).toEqual([]);
      expect(randomImageFileMutationQueues.size).toBe(0);

      // 队列已释放，重试与并发删除严格按提交顺序串行，磁盘与双缓存保持一致。
      const storePromise = storeRandomImage(root, PNG);
      const deletePromise = deleteRandomImageFile(root, expectedName);
      const [stored, deleted] = await Promise.allSettled([storePromise, deletePromise]);
      expect(stored).toEqual({ status: "fulfilled", value: { status: "stored", fileName: expectedName } });
      expect(deleted).toEqual({ status: "fulfilled", value: true });
      expect(readdirSync(root)).toEqual([]);
      expect(randomImageDirectoryCache.current?.names).toEqual([]);
      expect(galleryCacheNames()).toEqual([]);
      expect(randomImageFileMutationQueues.size).toBe(0);

      // 同名非普通文件占用时报错并释放队列，移除占用后可再次写入。
      const externalFile: string = join(temporaryRoot(), "ext.png");
      await Bun.write(externalFile, PNG);
      symlinkSync(externalFile, join(root, expectedName));
      await expect(storeRandomImage(root, PNG)).rejects.toThrow("non-regular file");
      expect(randomImageFileMutationQueues.size).toBe(0);

      rmSync(join(root, expectedName));
      expect(await storeRandomImage(root, PNG)).toEqual({ status: "stored", fileName: expectedName });
      expect(randomImageDirectoryCache.current?.names).toEqual([expectedName]);
      expect(galleryCacheNames()).toEqual([expectedName]);
    } finally {
      writeSpy.mockRestore();
    }
  });
});
