/**
 * `packages/app/lifecycleDependencies.ts` 内联装配回调的聚焦单测：
 * 验证 `loadState`（串行加载 TOTP 与全局状态、缺失空启动与 TOTP 失败短路）、
 * `monotonicNow` 单调读数与 `prepareRandomImageDirectory`（目录新建、已有图库巡检接管与非法文件名拒绝）。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { lifecycleDependencies } from "../../packages/app/lifecycleDependencies";
import { miniAppTotpRecordHolder } from "../../packages/cache/main/miniApp";
import {
  globalCopyState,
  globalTtsUsageState,
  stateStoreHolder,
} from "../../packages/cache/main/storage";
import { adoptAssetConfig, getAssetConfig } from "../../packages/config/assets";
import { MINI_APP_TOTP_RECORD_VERSION } from "../../packages/consts/miniAppTotp";
import {
  GLOBAL_STATE_FILE_PATH,
  MINI_APP_TOTP_FILE_PATH,
} from "../../packages/consts/paths";
import {
  isRandomImageDirectory,
  listRandomImageGalleryEntries,
  readRandomImageLibrary,
} from "../../packages/infra/imageGallery";
import {
  getGlobalCopyState,
  getTtsUsage,
} from "../../packages/infra/storage/stateStore";
import { InputValidationError } from "../../packages/libs/inputValidation";
import { generateMiniAppTotpSecret } from "../../packages/libs/miniAppTotp";
import type { AssetConfig } from "../../packages/types/config";
import type { RandomImageGalleryCacheEntry } from "../../packages/types/imageGallery";
import { TEST_DATA_ROOT } from "../preloadEnv";

/** 复位全局状态内存镜像、StateStore 单例与 Mini App TOTP 缓存。 */
function resetPersistedStateCaches(): void {
  miniAppTotpRecordHolder.current = undefined;
  stateStoreHolder.current = null;
  globalCopyState.lastCopyTime = undefined;
  globalCopyState.copiedUser = null;
  globalCopyState.copyMode = undefined;
  globalCopyState.copyChatId = undefined;
  globalTtsUsageState.current = null;
}

/** 清理测试数据根下写入的全局状态文件与 TOTP 文件。 */
function removePersistedStateFiles(): void {
  rmSync(GLOBAL_STATE_FILE_PATH, { force: true });
  rmSync(MINI_APP_TOTP_FILE_PATH, { force: true });
}

describe("lifecycleDependencies 内联装配回调", (): void => {
  const originalAssetConfig: Readonly<AssetConfig> = getAssetConfig();
  const tempRoots: string[] = [];

  beforeEach((): void => {
    resetPersistedStateCaches();
    removePersistedStateFiles();
  });

  afterEach((): void => {
    adoptAssetConfig(originalAssetConfig);
    resetPersistedStateCaches();
    removePersistedStateFiles();
    for (const root of tempRoots) {
      rmSync(root, { recursive: true, force: true });
    }
    tempRoots.length = 0;
  });

  test("loadState 在两份状态文件均缺省时干净完成且缓存落为空态", async (): Promise<void> => {
    await lifecycleDependencies.loadState();

    expect(miniAppTotpRecordHolder.current).toBeNull();
    expect(getGlobalCopyState()).toEqual({
      lastCopyTime: undefined,
      copiedUser: null,
      copyMode: undefined,
      copyChatId: undefined,
    });
    expect(getTtsUsage()).toBeNull();
  });

  test("loadState 依次加载 Mini App TOTP 记录与全局状态（复读目标与 TTS 用量）", async (): Promise<void> => {
    const secret: string = generateMiniAppTotpSecret();
    const createdAt: number = 1_760_000_000_000;
    mkdirSync(dirname(MINI_APP_TOTP_FILE_PATH), { recursive: true });
    await Bun.write(
      MINI_APP_TOTP_FILE_PATH,
      JSON.stringify({
        version: MINI_APP_TOTP_RECORD_VERSION,
        secret,
        createdAt,
      })
    );

    const copiedUser = { id: 42_001, first_name: "Alice", username: "alice_test" };
    const ttsUsage = {
      windowStartedAt: 1_760_000_001_000,
      agentCount: 3,
      reserveCount: 1,
    };
    mkdirSync(dirname(GLOBAL_STATE_FILE_PATH), { recursive: true });
    await Bun.write(
      GLOBAL_STATE_FILE_PATH,
      JSON.stringify({
        copy: {
          copiedUser,
          copyMode: "reverse",
          copyChatId: -100_123_456,
          lastCopyTime: 1_760_000_002_000,
        },
        ttsUsage,
      })
    );

    await lifecycleDependencies.loadState();

    expect(miniAppTotpRecordHolder.current).toEqual({
      version: MINI_APP_TOTP_RECORD_VERSION,
      secret,
      createdAt,
    });
    expect(getGlobalCopyState()).toEqual({
      copiedUser,
      copyMode: "reverse",
      copyChatId: -100_123_456,
      lastCopyTime: 1_760_000_002_000,
    });
    expect(getTtsUsage()).toEqual(ttsUsage);
  });

  test("loadState 在 TOTP 文件非法时短路拒绝，不再继续加载全局状态", async (): Promise<void> => {
    mkdirSync(dirname(MINI_APP_TOTP_FILE_PATH), { recursive: true });
    await Bun.write(
      MINI_APP_TOTP_FILE_PATH,
      JSON.stringify({
        version: MINI_APP_TOTP_RECORD_VERSION,
        secret: "not-valid-base32",
        createdAt: 1_760_000_000_000,
      })
    );

    mkdirSync(dirname(GLOBAL_STATE_FILE_PATH), { recursive: true });
    await Bun.write(
      GLOBAL_STATE_FILE_PATH,
      JSON.stringify({
        copy: {
          copiedUser: { id: 99, first_name: "ShouldNotLoad" },
          copyChatId: -100_999,
        },
      })
    );

    await expect(lifecycleDependencies.loadState()).rejects.toThrow(InputValidationError);
    expect(miniAppTotpRecordHolder.current).toBeUndefined();
    expect(getGlobalCopyState().copiedUser).toBeNull();
  });

  test("loadState 在 TOTP 合法但全局状态文件非法时向上抛出校验异常", async (): Promise<void> => {
    const secret: string = generateMiniAppTotpSecret();
    mkdirSync(dirname(MINI_APP_TOTP_FILE_PATH), { recursive: true });
    await Bun.write(
      MINI_APP_TOTP_FILE_PATH,
      JSON.stringify({
        version: MINI_APP_TOTP_RECORD_VERSION,
        secret,
        createdAt: 1_760_000_000_000,
      })
    );
    mkdirSync(dirname(GLOBAL_STATE_FILE_PATH), { recursive: true });
    await Bun.write(GLOBAL_STATE_FILE_PATH, "{broken-json");

    await expect(lifecycleDependencies.loadState()).rejects.toThrow(InputValidationError);
    expect(miniAppTotpRecordHolder.current?.secret).toBe(secret);
    expect(getGlobalCopyState().copiedUser).toBeNull();
  });

  test("monotonicNow 返回非负有限且单调不减的高精度毫秒时钟", (): void => {
    const first: number = lifecycleDependencies.monotonicNow();
    const second: number = lifecycleDependencies.monotonicNow();

    expect(Number.isFinite(first)).toBeTrue();
    expect(Number.isFinite(second)).toBeTrue();
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThanOrEqual(first);
  });

  test("prepareRandomImageDirectory 在配置目录缺失时自动创建目录并接管空图库缓存", async (): Promise<void> => {
    const root: string = mkdtempSync(join(TEST_DATA_ROOT, "lifecycle-deps-gallery-create-"));
    tempRoots.push(root);
    const directory: string = join(root, "nested", "h-images");
    adoptAssetConfig({
      ...originalAssetConfig,
      randomHImageDirectory: directory,
    });

    await lifecycleDependencies.prepareRandomImageDirectory();

    expect((await Bun.file(directory).stat()).isDirectory()).toBeTrue();
    expect(await isRandomImageDirectory(directory)).toBeTrue();
    expect(await readRandomImageLibrary(directory)).toEqual({ size: 0 });
    expect(await listRandomImageGalleryEntries(directory)).toEqual([]);
  });

  test("prepareRandomImageDirectory 巡检并接管已有合法 SHA-256 图片目录", async (): Promise<void> => {
    const root: string = mkdtempSync(join(TEST_DATA_ROOT, "lifecycle-deps-gallery-adopt-"));
    tempRoots.push(root);
    const directory: string = join(root, "gallery");
    mkdirSync(directory);
    const validFileName: string = `${"a".repeat(64)}.png`;
    await Bun.write(join(directory, validFileName), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    adoptAssetConfig({
      ...originalAssetConfig,
      randomHImageDirectory: directory,
    });

    await lifecycleDependencies.prepareRandomImageDirectory();

    expect(await readRandomImageLibrary(directory)).toEqual({ size: 1 });
    const entries: readonly Readonly<RandomImageGalleryCacheEntry>[] | null =
      await listRandomImageGalleryEntries(directory);
    expect(entries).not.toBeNull();
    expect(entries?.map((entry: Readonly<RandomImageGalleryCacheEntry>): string => entry.fileName)).toEqual([
      validFileName,
    ]);
  });

  test("prepareRandomImageDirectory 遇到非规范文件名时拒绝并原样保留磁盘文件", async (): Promise<void> => {
    const root: string = mkdtempSync(join(TEST_DATA_ROOT, "lifecycle-deps-gallery-invalid-"));
    tempRoots.push(root);
    const directory: string = join(root, "gallery");
    mkdirSync(directory);
    await Bun.write(join(directory, "ordinary.png"), "keep-me");
    adoptAssetConfig({
      ...originalAssetConfig,
      randomHImageDirectory: directory,
    });

    await expect(lifecycleDependencies.prepareRandomImageDirectory()).rejects.toThrow(
      InputValidationError
    );
    expect(readdirSync(directory)).toEqual(["ordinary.png"]);
    expect(await Bun.file(join(directory, "ordinary.png")).text()).toBe("keep-me");
  });
});
