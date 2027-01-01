/** owner: main。`/h_image` 命令限流状态与图库目录缓存（packages/commands/hImage.ts、packages/infra/imageGallery/）。 */

import { H_IMAGE_RATE_LIMIT_MAX_CALLS_PER_WINDOW } from "../../consts/hImage";
import { createKeyedSerialTaskRunner } from "../../libs/keyedSerialTaskRunner";
import type { KeyedSerialTaskRunner } from "../../libs/keyedSerialTaskRunner";
import { TimestampDeque } from "../../libs/timestampDeque";
import type {
  RandomImageDirectoryCache,
  RandomImageGalleryCache,
} from "../../types/imageGallery";

/**
 * `/h_image` 全局滑动窗口调用时间戳队列（窗口长度 H_IMAGE_RATE_LIMIT_WINDOW_MS）：每次判定时先淘汰滑出窗口的队首时间戳，未满额时写入当前时间戳。
 * 容量固定为 H_IMAGE_RATE_LIMIT_MAX_CALLS_PER_WINDOW；进程重启后从空队列开始。
 */
export const recentHImageCallTimestamps: TimestampDeque =
  new TimestampDeque(H_IMAGE_RATE_LIMIT_MAX_CALLS_PER_WINDOW);

/**
 * 随机图库目录的字典序文件名缓存 holder（供启动校验、`/h_image` 与定时任务抽图、`readRandomImageLibrary` 计数使用）。
 * - 填充：启动或热重载生效阶段经 `inspectRandomImageDirectory` 扫描后由 `adoptRandomImageDirectory` 按字典序升序填充；访问未缓存目录时在首次读取时
 *   按 `readdir` + 字典序升序填充。
 * - 清理与更新：`storeRandomImage` 入库或核对已存在图片时二分插入 `names`；`deleteRandomImageFile` 删除图片，或
 *   `storeRandomImage`、`pickRandomImage`、`statRandomImageFile` 探测到文件消失或非普通文件时二分移除；
 *   `isRandomImageDirectory`、`pickRandomImage`、`listRandomImageGalleryEntries` 探测到目录缺失或切换目录时置 `null` 或替换。
 * - 重建：主线程独占内存状态，不涉及 Worker；进程重启后由启动阶段 `inspectRandomImageDirectory` + `adoptRandomImageDirectory` 重建。
 * - 容量与清理策略：容量等于当前图库目录内有效图片文件数，随图库增删同步维护。
 */
export const randomImageDirectoryCache: {
  current: RandomImageDirectoryCache | null;
} = {
  current: null,
};

/**
 * Mini App 图库分页专用的按修改时间降序缓存 holder（供 `listRandomImageGalleryEntries` / `listMiniAppGalleryPage` 分页读取）。
 * - 填充：启动或热重载生效阶段经 `inspectRandomImageDirectory` 扫描后由 `adoptRandomImageDirectory` 按从新到老（降序）填充；访问未缓存目录时
 *   在首次调用 `listRandomImageGalleryEntries` 时按 `readdir` + `lstat` 修改时间降序填充。
 * - 清理与更新：`storeRandomImage` 新增或补齐图片时按修改时间降序二分插入 `entries`（新写入图片排在同修改时间已有项之前）；
 *   `deleteRandomImageFile` 删除图片，或 `storeRandomImage`、`pickRandomImage`、`statRandomImageFile` 探测到文件消失或非普通文件时
 *   从 `entries` 移除；探测到目录缺失或切换目录时置 `null` 或替换。
 * - 重建：主线程独占内存状态，不涉及 Worker；进程重启后由启动阶段 `inspectRandomImageDirectory` + `adoptRandomImageDirectory` 或首次分页请求重建。
 * - 容量与清理策略：容量等于当前图库目录内有效图片文件数，随图库增删同步维护。
 */
export const randomImageGalleryCache: {
  current: RandomImageGalleryCache | null;
} = {
  current: null,
};

/**
 * 随机图库目录状态变更的单调递增代际号（供 `packages/infra/imageGallery/cache.ts` 与 `inspection.ts` 判定冷加载快照是否过期）。
 * - 填充与推进：每次新增、删除、目录清空或 `adoptRandomImageDirectory` 接管目录时递增（无论当前双缓存是否已加载）。
 * - 清理与重建：主线程独占标量 holder，不淘汰；进程重启后从 0 开始。
 */
export const randomImageCacheGeneration: { current: number } = { current: 0 };

/**
 * 按图库目录路径索引的在途字典序缓存冷加载 singleflight 表（`packages/infra/imageGallery/cache.ts` 读写）。
 * - 填充：目录冷加载开始时写入对应目录的加载 Promise，同目录并发冷读共享同一加载任务。
 * - 清理：加载任务结算（成功或失败）后在 `finally` 中仅当槽位仍指向自身时删除。
 * - 容量与重建：容量等于当前并发冷加载的不同图库目录数（运行期通常不超过 1），不设淘汰；进程重启后从空表开始。
 */
export const randomImageDirectoryLoads: Map<string, Promise<RandomImageDirectoryCache>> = new Map();

/**
 * 按图库目录路径索引的在途 Mini App 图库缓存冷加载 singleflight 表（`packages/infra/imageGallery/cache.ts` 读写）。
 * - 填充：图库缓存冷加载开始时写入对应目录的加载 Promise，同目录并发冷读共享同一加载任务。
 * - 清理：加载任务结算（成功或失败）后在 `finally` 中仅当槽位仍指向自身时删除。
 * - 容量与重建：容量等于当前并发冷加载的不同图库目录数（运行期通常不超过 1），不设淘汰；进程重启后从空表开始。
 */
export const randomImageGalleryLoads: Map<string, Promise<RandomImageGalleryCache>> = new Map();

/**
 * 按随机图库目标文件路径（`join(directory, fileName)`）索引的串行尾链表（`packages/infra/imageGallery/operations.ts` 经 `randomImageFileMutationRunner` 读写）。
 * - 填充：同目标文件的保存或删除任务入队时写入。
 * - 清理：任务结算后自动删除空闲键，失败不阻塞同目标后续重试。
 * - 容量与重建：容量等于当前并发变更的不同目标文件数，不设淘汰；进程重启后从空表开始。
 */
export const randomImageFileMutationQueues: Map<string, Promise<void>> = new Map();

/**
 * `randomImageFileMutationQueues` 上的逐目标文件串行执行器单例：模块加载时创建并绑定尾链表，
 * 任务入队填充与结算清理由底层表承担，不淘汰，进程重启后随模块重新创建。
 */
export const randomImageFileMutationRunner: KeyedSerialTaskRunner<string> =
  createKeyedSerialTaskRunner(randomImageFileMutationQueues);
