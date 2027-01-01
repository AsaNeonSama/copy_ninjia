import { createStore } from "zustand";
import type { StoreApi } from "zustand";
import { classifyMiniAppAuthError } from "../api/authError";
import {
  deleteMiniAppGalleryImageByName,
  downloadMiniAppGalleryImageByName,
  fetchMiniAppGallery,
  uploadMiniAppGalleryImageBytes,
} from "../api/gallery";
import {
  MINI_APP_GALLERY_DEFAULT_PAGE_SIZE,
  RANDOM_IMAGE_MAX_BYTES,
} from "../consts/miniApp/gallery";
import { extractServerNoticeParams, getMiniAppTranslations } from "../i18n";
import type { MiniAppTranslations } from "../i18n";
import { errorMessage } from "../libs/errorMessage";
import {
  buildMiniAppGalleryDownloadFileName,
  shortenGalleryFileName,
  truncateDisplayText,
} from "../libs/formatters";
import { waitMinimumLoadingDuration } from "../libs/loading";
import { createSequencedLoader } from "../libs/storeRequestHelpers";
import type { SequencedLoader } from "../libs/storeRequestHelpers";
import type {
  MiniAppGalleryDeleteResult,
  MiniAppGalleryItem,
  MiniAppGalleryPage,
  MiniAppGalleryUploadResult,
} from "../types/miniApp/gallery";
import { isMiniAppGateClosed, notifyMiniAppIfAuthError, useMiniAppStore } from "./app";
import type { MiniAppUiStoreState } from "./app";

/** `GalleryPage` 图库管理的状态与动作接口。 */
export interface MiniAppGalleryStoreState {
  /** 最近一次成功拉取的图库分页。 */
  readonly galleryPage: MiniAppGalleryPage | null;
  /** 当前页码。 */
  readonly page: number;
  /** 每页张数。 */
  readonly pageSize: number;
  /** 是否正在加载图库分页。 */
  readonly loading: boolean;
  /** 是否正在上传。 */
  readonly uploading: boolean;
  /** 正在删除的文件名（无删除时为 `null`）。 */
  readonly deletingFileName: string | null;
  /** 正在下载的文件名（无下载时为 `null`）。 */
  readonly downloadingFileName: string | null;
  /** 批量上传进度文案（未上传时为 `null`）。 */
  readonly uploadStatusText: string | null;
  /** 当前展开大图预览的图片（未预览时为 `null`）。 */
  readonly previewItem: Readonly<MiniAppGalleryItem> | null;
  /** 当前批次已完成加载动画的缩略图文件名表。 */
  readonly loadedImages: Readonly<Record<string, boolean>>;
  /** 缩略图批次号：每次成功加载分页递增，作为缩略图节点 key 前缀并丢弃旧批次的加载回调。 */
  readonly batchEpoch: number;
  /** 大图预览是否已完成加载动画。 */
  readonly previewLoaded: boolean;

  /**
   * 拉取指定页图片列表（缺省沿用当前页码与每页张数），保证骨架屏最短展示时长且只采纳最后一次请求结果。
   * 成功后递增缩略图批次号、清空 `loadedImages` 并一次性提交分页数据与加载完成态，返回 `true`；被后发请求覆盖或失败时返回 `false`。
   */
  readonly loadGallery: (targetPage?: number, targetPageSize?: number) => Promise<boolean>;
  /** 缩略图加载完成或失败时调用：属于当前批次的文件名合并入队，在骨架屏最短展示时长后按批次一次性写入已加载表。 */
  readonly markThumbLoaded: (fileName: string, epoch: number) => void;
  /** 预览图加载完成或失败时调用：属于当前预览周期时在骨架屏最短展示时长后标记为已加载。 */
  readonly markPreviewLoaded: () => void;
  /**
   * 设置或关闭大图预览：选中新图时开启新的预览加载周期并重置 `previewLoaded`；关闭时保留 `previewLoaded` 供收起过渡动画展示。
   */
  readonly setPreviewItem: (item: Readonly<MiniAppGalleryItem> | null) => void;
  /** 切换页码并加载该页（关闭大图预览）。 */
  readonly changePage: (page: number) => void;
  /** 切换每页张数并回到第 1 页（关闭大图预览，由组件按新张数重新加载）。 */
  readonly changePageSize: (pageSize: number) => void;
  /** 下载指定图片到系统默认下载目录，确认后以 Toast 回报。 */
  readonly downloadImage: (fileName: string) => Promise<void>;
  /** 卸载组件时作废在途加载、中止在途批量上传并推进批次动画序号。 */
  readonly dispose: () => void;
  /** 确认后删除指定图片并重载当前页；仅在重载成功且鉴权门禁未关闭时提示删除结果。 */
  readonly deleteImage: (fileName: string) => Promise<void>;
  /** 逐张上传选中图片并汇总结果（空文件与超 10 MiB 文件在本地即拦截报错，新增入库或目录缺失时回到第 1 页重载，重载失败或鉴权门禁已关闭时不提示汇总结果）；遇鉴权失败（会话失效或锁定）立即中止并交由全局通知处理。 */
  readonly uploadFiles: (files: readonly File[]) => Promise<void>;
}

/** 一个 `GalleryPage` 实例独占的状态仓库。 */
export type MiniAppGalleryStore = StoreApi<MiniAppGalleryStoreState>;

/**
 * 创建 `GalleryPage` 的状态仓库；组件挂载时创建、卸载即丢弃，生命周期与组件实例一致。
 *
 * @returns 新的图库管理仓库
 */
export function createGalleryStore(): MiniAppGalleryStore {
  return createStore<MiniAppGalleryStoreState>()(
    (
      set: (partial: Partial<MiniAppGalleryStoreState>) => void,
      get: () => MiniAppGalleryStoreState
    ): MiniAppGalleryStoreState => {
      const galleryLoader: Readonly<SequencedLoader> = createSequencedLoader(
        notifyMiniAppIfAuthError
      );
      let currentBatchEpoch: number = 0;
      const seenThumbFiles: Set<string> = new Set<string>();
      const queuedThumbFiles: Set<string> = new Set<string>();
      let thumbFlushEpoch: number = -1;
      let previewEpoch: number = 0;
      let settledPreviewEpoch: number = -1;
      let pageRenderAt: number = Date.now();
      let previewRenderAt: number = Date.now();
      let uploadEpoch: number = 0;
      let uploadAbortController: AbortController | null = null;

      const isUploadActive = (
        batchEpochId: number,
        controller: AbortController
      ): boolean => batchEpochId === uploadEpoch && !controller.signal.aborted;

      return {
        galleryPage: null,
        page: 1,
        pageSize: MINI_APP_GALLERY_DEFAULT_PAGE_SIZE,
        loading: true,
        uploading: false,
        deletingFileName: null,
        downloadingFileName: null,
        uploadStatusText: null,
        previewItem: null,
        loadedImages: {},
        batchEpoch: 0,
        previewLoaded: false,

        loadGallery: async (targetPage?: number, targetPageSize?: number): Promise<boolean> => {
          const reqPage: number = targetPage ?? get().page;
          const reqSize: number = targetPageSize ?? get().pageSize;
          return await galleryLoader.run<MiniAppGalleryPage>({
            onStart: (): void => {
              set({ loading: true });
            },
            fetcher: (): Promise<MiniAppGalleryPage> =>
              fetchMiniAppGallery(reqPage, reqSize),
            onSuccess: (result: MiniAppGalleryPage): void => {
              const nextEpoch: number = currentBatchEpoch + 1;
              currentBatchEpoch = nextEpoch;
              seenThumbFiles.clear();
              queuedThumbFiles.clear();
              thumbFlushEpoch = -1;
              pageRenderAt = Date.now();
              set({
                batchEpoch: nextEpoch,
                loadedImages: {},
                galleryPage: result,
                page: result.page,
                loading: false,
              });
            },
            onError: (error: unknown): void => {
              set({ loading: false });
              const message: string = errorMessage(error);
              useMiniAppStore.getState().notify(message, "info", error);
            },
          });
        },

        markThumbLoaded: (fileName: string, epoch: number): void => {
          if (currentBatchEpoch !== epoch || seenThumbFiles.has(fileName)) {
            return;
          }
          seenThumbFiles.add(fileName);
          queuedThumbFiles.add(fileName);
          if (thumbFlushEpoch === epoch) {
            return;
          }
          thumbFlushEpoch = epoch;
          void (async (): Promise<void> => {
            await waitMinimumLoadingDuration(pageRenderAt);
            if (currentBatchEpoch !== epoch) {
              return;
            }
            thumbFlushEpoch = -1;
            const nextLoaded: Record<string, boolean> = { ...get().loadedImages };
            for (const name of queuedThumbFiles) {
              nextLoaded[name] = true;
            }
            queuedThumbFiles.clear();
            set({ loadedImages: nextLoaded });
          })();
        },

        markPreviewLoaded: (): void => {
          const epoch: number = previewEpoch;
          if (settledPreviewEpoch === epoch) {
            return;
          }
          settledPreviewEpoch = epoch;
          void (async (): Promise<void> => {
            await waitMinimumLoadingDuration(previewRenderAt);
            if (previewEpoch !== epoch) {
              return;
            }
            set({ previewLoaded: true });
          })();
        },

        setPreviewItem: (item: Readonly<MiniAppGalleryItem> | null): void => {
          previewEpoch += 1;
          if (item === null) {
            settledPreviewEpoch = previewEpoch;
            set({ previewItem: null });
            return;
          }
          settledPreviewEpoch = -1;
          previewRenderAt = Date.now();
          set({ previewItem: item, previewLoaded: false });
        },

        changePage: (page: number): void => {
          previewEpoch += 1;
          settledPreviewEpoch = previewEpoch;
          set({ previewItem: null, page });
          void get().loadGallery(page, get().pageSize);
        },

        changePageSize: (pageSize: number): void => {
          previewEpoch += 1;
          settledPreviewEpoch = previewEpoch;
          set({ previewItem: null, page: 1, pageSize });
        },

        downloadImage: async (fileName: string): Promise<void> => {
          if (get().downloadingFileName !== null) return;
          const t: Readonly<MiniAppTranslations> =
            getMiniAppTranslations(useMiniAppStore.getState().language);
          set({ downloadingFileName: fileName });
          try {
            let resolvedFileName: string = buildMiniAppGalleryDownloadFileName(fileName);
            const accepted: boolean = await downloadMiniAppGalleryImageByName(
              fileName,
              resolvedFileName,
              (serverFileName: string): void => {
                if (serverFileName.length > 0) {
                  resolvedFileName = serverFileName;
                }
              }
            );
            if (accepted) {
              useMiniAppStore.getState().notify(t.gallery.downloadedToast(resolvedFileName));
            }
          } catch (error: unknown) {
            const message: string = errorMessage(error);
            useMiniAppStore.getState().notify(message, "info", error);
          } finally {
            set({ downloadingFileName: null });
          }
        },

        deleteImage: async (fileName: string): Promise<void> => {
          if (get().deletingFileName !== null) return;
          const app: MiniAppUiStoreState = useMiniAppStore.getState();
          const t: Readonly<MiniAppTranslations> = getMiniAppTranslations(app.language);
          const shortName: string = shortenGalleryFileName(fileName);
          if (!(await app.requestConfirm(t.gallery.confirmDeleteImage(shortName), "danger"))) {
            return;
          }
          if (get().deletingFileName !== null) return;
          set({ deletingFileName: fileName });
          try {
            const result: MiniAppGalleryDeleteResult =
              await deleteMiniAppGalleryImageByName(fileName);
            if (result.ok) {
              if (get().previewItem?.fileName === fileName) {
                previewEpoch += 1;
                settledPreviewEpoch = previewEpoch;
                set({ previewItem: null });
              }
              const reloaded: boolean = await get().loadGallery(get().page, get().pageSize);
              if (reloaded) {
                await waitMinimumLoadingDuration(pageRenderAt);
                if (!isMiniAppGateClosed()) {
                  useMiniAppStore.getState().notify(t.gallery.deletedToast(shortName));
                }
              }
            } else {
              useMiniAppStore.getState().notify(result.message, "danger", result);
            }
          } catch (error: unknown) {
            const message: string = errorMessage(error);
            useMiniAppStore.getState().notify(message, "danger", error);
          } finally {
            set({ deletingFileName: null });
          }
        },

        uploadFiles: async (files: readonly File[]): Promise<void> => {
          if (files.length === 0 || get().uploading) {
            return;
          }
          const batchEpochId: number = ++uploadEpoch;
          const controller: AbortController = new AbortController();
          uploadAbortController = controller;
          set({ uploading: true });
          let added: number = 0;
          let existing: number = 0;
          let failed: number = 0;
          let sawMissingDirectory: boolean = false;
          let lastResult: MiniAppGalleryUploadResult | null = null;
          let firstFailureMessage: string | null = null;
          let firstFailureMeta: unknown = undefined;

          try {
            for (let i: number = 0; i < files.length; i++) {
              if (!isUploadActive(batchEpochId, controller)) {
                return;
              }
              const file: File | undefined = files[i];
              if (file === undefined) continue;
              set({
                uploadStatusText:
                  `(${i + 1}/${files.length}) ${truncateDisplayText(shortenGalleryFileName(file.name), 20)}…`,
              });
              try {
                let result: MiniAppGalleryUploadResult;
                if (file.size === 0) {
                  result = {
                    ok: false,
                    outcome: "empty",
                    message: "GALLERY_IMAGE_EMPTY",
                  };
                } else if (file.size > RANDOM_IMAGE_MAX_BYTES) {
                  result = {
                    ok: false,
                    outcome: "tooLarge",
                    message: "GALLERY_IMAGE_TOO_LARGE",
                  };
                } else {
                  const buffer: ArrayBuffer = await file.arrayBuffer();
                  if (!isUploadActive(batchEpochId, controller)) {
                    return;
                  }
                  const bytes: Uint8Array = new Uint8Array(buffer);
                  result = await uploadMiniAppGalleryImageBytes(
                    bytes,
                    controller.signal
                  );
                  if (!isUploadActive(batchEpochId, controller)) {
                    return;
                  }
                }
                lastResult = result;
                if (result.outcome === "added") {
                  added++;
                } else if (result.outcome === "existing") {
                  existing++;
                } else {
                  failed++;
                  if (result.outcome === "missingDirectory") {
                    sawMissingDirectory = true;
                  }
                  if (firstFailureMessage === null) {
                    firstFailureMessage = result.message;
                    firstFailureMeta = result;
                  }
                }
              } catch (error: unknown) {
                if (!isUploadActive(batchEpochId, controller)) {
                  notifyMiniAppIfAuthError(error);
                  return;
                }
                const errText: string = errorMessage(error);
                if (classifyMiniAppAuthError(errText, error) !== null) {
                  throw error;
                }
                failed++;
                if (firstFailureMessage === null) {
                  firstFailureMessage = errText;
                  firstFailureMeta = error;
                }
              }
            }

            if (!isUploadActive(batchEpochId, controller)) {
              return;
            }

            let reloaded: boolean = true;
            if (added > 0 || sawMissingDirectory) {
              set({ uploadStatusText: null });
              reloaded = await get().loadGallery(1, get().pageSize);
              if (!isUploadActive(batchEpochId, controller)) {
                return;
              }
              if (reloaded) {
                await waitMinimumLoadingDuration(pageRenderAt);
              }
            } else {
              set({ uploadStatusText: null });
            }

            if (!isUploadActive(batchEpochId, controller)) {
              return;
            }
            if (!reloaded) {
              return;
            }
            if (isMiniAppGateClosed()) {
              return;
            }
            const app: MiniAppUiStoreState = useMiniAppStore.getState();
            if (files.length === 1) {
              if (lastResult?.ok === true) {
                app.notify(lastResult.message, "info", lastResult);
              } else if (firstFailureMessage !== null) {
                app.notify(firstFailureMessage, "warning", firstFailureMeta);
              }
            } else {
              const summaryText: string = `+${added} · =${existing} · !${failed}`;
              if (failed === 0) {
                app.notify(summaryText);
              } else {
                let reasonText: string = "";
                if (firstFailureMessage !== null) {
                  reasonText = getMiniAppTranslations(app.language).serverNotice(
                    firstFailureMessage,
                    extractServerNoticeParams(firstFailureMeta)
                  );
                }
                app.notify(
                  reasonText.length > 0
                    ? `${summaryText} · ${reasonText}`
                    : summaryText,
                  "warning",
                  firstFailureMeta
                );
              }
            }
          } catch (error: unknown) {
            if (!isUploadActive(batchEpochId, controller)) {
              notifyMiniAppIfAuthError(error);
              return;
            }
            useMiniAppStore.getState().notify(errorMessage(error), "warning", error);
          } finally {
            if (uploadAbortController === controller) {
              uploadAbortController = null;
            }
            if (batchEpochId === uploadEpoch) {
              set({ uploading: false, uploadStatusText: null });
            }
          }
        },

        dispose: (): void => {
          galleryLoader.invalidate();
          currentBatchEpoch += 1;
          previewEpoch += 1;
          settledPreviewEpoch = previewEpoch;
          uploadEpoch += 1;
          uploadAbortController?.abort();
          uploadAbortController = null;
          seenThumbFiles.clear();
          queuedThumbFiles.clear();
          thumbFlushEpoch = -1;
          if (get().uploading || get().uploadStatusText !== null) {
            set({ uploading: false, uploadStatusText: null });
          }
        },
      };
    }
  );
}
