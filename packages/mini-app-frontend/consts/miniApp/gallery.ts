/**
 * Mini App 前端随机图库分页、上传大小上限、本地 `CacheStorage` 协商缓存与附件下载回收常量。
 */

import { DAY_MS } from "../time";

/** 图库分页接口缺省每页返回的图片张数（10 张）。不变量：属于 `MINI_APP_GALLERY_PAGE_SIZE_OPTIONS` 档位；取值与 `packages/consts/miniApp/features.ts` 同名常量一致，由 `test/mini-app-frontend/frontendParity.test.ts` 核对。所属模块：`packages/mini-app-frontend/store/gallery.ts`。 */
export const MINI_APP_GALLERY_DEFAULT_PAGE_SIZE: number = 10;

/** 图库页面可选的每页张数档位（默认 10 张，可切换 15、20 张）。不变量：升序正整数只读数组，仅包含 10、15、20 三档。所属模块：`packages/mini-app-frontend/pages/GalleryPage.tsx`。 */
export const MINI_APP_GALLERY_PAGE_SIZE_OPTIONS: readonly number[] = [10, 15, 20];

/**
 * 图库预览缩略图与大图在组件内缓存的 `blob:` 对象 URL 上限条数，同时作为内存二进制协商缓存热层的条目数上限（64 条）。
 * 不变量：正整数；超出上限时按插入/访问顺序优先淘汰最旧的非当前可见条目（组件内调用 `URL.revokeObjectURL` 释放）。所属模块：`packages/mini-app-frontend/libs/useGalleryImageUrls.ts` 与 `packages/mini-app-frontend/libs/galleryImageCache.ts`。
 */
export const MINI_APP_GALLERY_BLOB_CACHE_MAX: number = 64;

/**
 * 前端图库内存二进制与 `ETag` 协商缓存热层的总字节上限（32 MiB）。
 * 不变量：正整数字节数，与 `MINI_APP_GALLERY_BLOB_CACHE_MAX` 共同约束内存热层容量；超出任一上限时按最久未访问顺序优先淘汰未钉住的非当前可见条目，避免原图大图无界占满 WebView 内存。
 * 所属模块：`packages/mini-app-frontend/libs/galleryImageCache.ts`。
 */
export const MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES: number = 32 * 1_024 * 1_024;

/**
 * 浏览器 `CacheStorage` 图库持久化协商缓存桶允许保留的受管条目数上限（256 条）。
 * 不变量：正整数且不小于 `MINI_APP_GALLERY_BLOB_CACHE_MAX`；写入超限时由后台单飞清扫、启动清扫时在同一次 `keys()` 扫描后，按 `keys()` 顺序淘汰最早的非钉住条目，防止持久化桶无界增长。
 * 所属模块：`packages/mini-app-frontend/libs/galleryImageCache.ts`。
 */
export const MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES: number = 256;

/**
 * 前端受保护图库二进制图片与 `ETag` 协商缓存的最长保留毫秒数（7 天 = `604_800_000` 毫秒）。
 * 不变量：正整数毫秒数；与服务端 `MINI_APP_GALLERY_FILE_CACHE_CONTROL` 的 `max-age=604800` 对齐，满 7 天后自动淘汰并强制全量重拉。
 * 所属模块：`packages/mini-app-frontend/libs/galleryImageCache.ts`。
 */
export const MINI_APP_GALLERY_CACHE_TTL_MS: number = 7 * DAY_MS;

/**
 * 前端图库持久化缓存清扫过期条目时每批并发检查的请求键数量上限（16 条）。
 * 不变量：正整数；用于通过 `Promise.allSettled` 有界分批核验 `CacheStorage` 写入时间戳，兼顾首屏吞吐与受限宿主并发稳定性。
 * 所属模块：`packages/mini-app-frontend/libs/galleryImageCache.ts`。
 */
export const MINI_APP_GALLERY_CACHE_PRUNE_BATCH_SIZE: number = 16;

/**
 * 浏览器标准 `CacheStorage` 中保存图库协商缓存条目的命名空间桶名。
 * 不变量：非空版本号后缀字符串；与 `?e=` 加密请求解耦，仅以标准化缓存键存储最近一次验证通过的图片二进制与 `ETag`。
 * 所属模块：`packages/mini-app-frontend/libs/galleryImageCache.ts`。
 */
export const MINI_APP_GALLERY_CACHE_NAME: string =
  "copy-ninja-mini-app-gallery-v1";

/**
 * 浏览器 `CacheStorage` 条目使用的虚拟 `https:` 键前缀（与真实网络 URL 与一次性 `?e=` 密文彻底隔离）。
 * 不变量：以 `"https://"` 开头且以 `"/"` 结尾，确保 `CacheStorage.match` / `put` / `delete` 在所有标准 WebView 中合法执行。
 * 所属模块：`packages/mini-app-frontend/libs/galleryImageCache.ts`。
 */
export const MINI_APP_GALLERY_CACHE_KEY_PREFIX: string =
  "https://mini-app.local/__gallery_cache__/";

/**
 * 写入 `CacheStorage` 条目响应头以记录本地缓存写入毫秒时间戳的自定义响应头名（小写）。
 * 不变量：仅存在于本地 `CacheStorage` 人工构造的 `Response` 中，不发往网络；用于判定 7 天绝对过期淘汰边界。
 * 所属模块：`packages/mini-app-frontend/libs/galleryImageCache.ts`。
 */
export const MINI_APP_GALLERY_CACHED_AT_HEADER: string =
  "x-mini-app-cached-at";

/**
 * 随机图库单张图片上传允许的最大字节数（10 MiB）。
 * 不变量：正整数；取值与 `packages/consts/imageGallery.ts` 同名常量一致，由 `test/mini-app-frontend/frontendParity.test.ts` 核对。所属模块：`packages/mini-app-frontend/store/gallery.ts`。
 */
export const RANDOM_IMAGE_MAX_BYTES: number = 10 * 1_024 * 1_024;

/**
 * 调用 Telegram WebApp 原生 `downloadFile` 弹窗等待回调的最大毫秒数（30 秒），防止宿主异常丢回调导致下载按钮永久卡死。
 * 不变量：正整数毫秒数。所属模块：`packages/mini-app-frontend/api/gallery.ts`。
 */
export const MINI_APP_NATIVE_DOWNLOAD_TIMEOUT_MS: number = 30_000;

/**
 * 不支持 Telegram 原生 `downloadFile` 时，图库附件以 `blob:` 对象 URL 经隐藏链接保存后，延迟释放该对象 URL 的毫秒数。
 * 不变量：正整数毫秒数，须留足浏览器开始读取下载内容的时间。所属模块：`packages/mini-app-frontend/api/gallery.ts`。
 */
export const MINI_APP_DOWNLOAD_OBJECT_URL_REVOKE_DELAY_MS: number = 60_000;
