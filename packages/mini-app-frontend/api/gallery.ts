import {
  MINI_APP_DOWNLOAD_OBJECT_URL_REVOKE_DELAY_MS,
  MINI_APP_NATIVE_DOWNLOAD_TIMEOUT_MS,
} from "../consts/miniApp/gallery";
import { MINI_APP_DOWNLOAD_TICKET_PARAM } from "../consts/miniAppCrypto";
import { throwIfAborted } from "../libs/abort";
import { buildMiniAppEnvelopeAad, encryptMiniAppBinary } from "../libs/crypto";
import {
  evictCachedMiniAppGalleryImage,
  readCachedMiniAppGalleryImage,
  writeCachedMiniAppGalleryImage,
} from "../libs/galleryImageCache";
import { asPayloadRecord } from "../libs/record";
import { getTelegramWebApp } from "../libs/telegram";
import type {
  CachedGalleryBinaryEntry,
  MiniAppGalleryDeleteResult,
  MiniAppGalleryDownloadTicketResponse,
  MiniAppGalleryPage,
  MiniAppGalleryUploadResult,
} from "../types/miniApp/gallery";
import type {
  MiniAppDownloadAnchorElement,
  TelegramWebApp,
  TelegramWindow,
} from "../types/miniApp/host";
import { throwMiniAppRecordError } from "./authError";
import {
  buildMiniAppAuthHeaders,
  decodeAndSyncEncryptedMiniAppResponse,
  miniAppFetchJson,
  prepareEncryptedMiniAppQueryRequest,
  resolveMiniAppSessionCryptoSnapshot,
} from "./request";
import type {
  MiniAppSessionCryptoSnapshot,
  PreparedEncryptedMiniAppQueryRequest,
} from "./request";

/**
 * 调用 `GET ./api/gallery` 按页码拉取当前配置的图库图片列表。
 * @param page 页码（从 1 开始）
 * @param pageSize 每页张数
 * @returns 图库分页结果
 */
export async function fetchMiniAppGallery(
  page: number,
  pageSize: number
): Promise<MiniAppGalleryPage> {
  return miniAppFetchJson(`./api/gallery?page=${page}&pageSize=${pageSize}`);
}

/**
 * 调用 `POST ./api/gallery/delete` 从图库目录删除指定文件名的单张图片，
 * 删除成功（`200`）或服务端以 `404` 返回 `notFound` 时同步驱逐前端本地 7 天协商缓存中的对应图片条目。
 *
 * @param fileName 待删除的图库图片文件名
 * @returns 结构化的删除结果
 */
export async function deleteMiniAppGalleryImageByName(
  fileName: string
): Promise<MiniAppGalleryDeleteResult> {
  try {
    const result: MiniAppGalleryDeleteResult =
      await miniAppFetchJson<MiniAppGalleryDeleteResult>(
        "./api/gallery/delete",
        {
          method: "POST",
          body: JSON.stringify({ fileName }),
        }
      );
    if (result.ok) {
      await evictCachedMiniAppGalleryImage(
        typeof result.fileName === "string" ? result.fileName : fileName
      );
    }
    return result;
  } catch (error: unknown) {
    const cause: Record<string, unknown> = asPayloadRecord(
      error instanceof Error ? error.cause : undefined
    );
    if (cause.outcome === "notFound") {
      await evictCachedMiniAppGalleryImage(
        typeof cause.fileName === "string" ? cause.fileName : fileName
      );
    }
    throw error;
  }
}

/**
 * 调用 `POST ./api/gallery/upload`，按现有 `/h_image add` 协议上传单张图片（使用当前会话 256-bit AES-GCM 密钥将原始图片字节加密为 `[12B IV || 密文+16B 标签]` 并绑定 `POST /api/gallery/upload:req` AAD；本地缺少会话密钥时拦截请求并触发重新认证；JSON 响应信封经会话密钥解密校验后再同步滑动续期）。
 * 响应体解密/轮换密钥解封失败或非 2xx 且未携带业务 `outcome` 时抛出 `Error`：命中会话失效、加密载荷失效、HTTP `401` 或访问拒绝状态码时先清除本地会话凭据并附加 `[代号] ` 前缀；若 `signal` 在加密、发包或解包期间中止则抛出 `AbortError`。
 *
 * @param bytes 待上传的图片原始字节
 * @param signal 可选 `AbortSignal`，用于切页或组件卸载时中止在途上传
 * @returns 结构化的上传入库结果
 */
export async function uploadMiniAppGalleryImageBytes(
  bytes: Uint8Array,
  signal?: AbortSignal
): Promise<MiniAppGalleryUploadResult> {
  throwIfAborted(signal);
  const { sentSessionToken, cryptoKeyAtSend }: MiniAppSessionCryptoSnapshot =
    await resolveMiniAppSessionCryptoSnapshot();
  throwIfAborted(signal);
  const encryptedBody: Uint8Array<ArrayBuffer> = await encryptMiniAppBinary(
    cryptoKeyAtSend,
    bytes,
    buildMiniAppEnvelopeAad("POST", "/api/gallery/upload", "req")
  );
  throwIfAborted(signal);
  const response: Response = await fetch("./api/gallery/upload", {
    method: "POST",
    headers: buildMiniAppAuthHeaders(
      true,
      "application/octet-stream",
      sentSessionToken
    ),
    body: encryptedBody,
    ...(signal !== undefined ? { signal } : {}),
  });
  throwIfAborted(signal);
  const payload: unknown = await decodeAndSyncEncryptedMiniAppResponse({
    response,
    cryptoKeyAtSend,
    sentSessionToken,
    additionalData: buildMiniAppEnvelopeAad("POST", "/api/gallery/upload", "res"),
  });
  throwIfAborted(signal);
  const record: Record<string, unknown> = asPayloadRecord(payload);
  if (typeof record.outcome === "string" && typeof record.message === "string") {
    return payload as MiniAppGalleryUploadResult;
  }
  if (!response.ok) {
    throwMiniAppRecordError(payload, response.status, sentSessionToken);
  }
  return { ok: false, outcome: "failed", message: "GALLERY_UPLOAD_FAILED" };
}

/**
 * 以已认证加密查询参数请求 `GET ./api/gallery/file?e=...` 拉取单张图库图片二进制流，
 * 并通过独立于 `?e=` 加密请求 URL 的本地 7 天持久化与内存 `ETag` 协商缓存实现跨会话增量复用：
 * - 先读取本地 7 天持久化/内存缓存，再校验并封装加密查询串与发出时的会话令牌快照（未解锁或会话过期时立即抛出 `[PASSWORD_REQUIRED]`，防止异步读缓存期间发生的令牌轮换导致发包携带过期密文）；
 * - 若本地存在未满 7 天且带 `ETag` 的缓存条目，则以 `cache: "no-store"` 附带 `If-None-Match` 向服务端复核鉴权与文件 `ETag`；
 * - 服务端返回 `304 Not Modified` 时直接复用本地缓存 `Blob` 生成 `blob:` URL（不刷新 7 天初始写入时刻，确保满 1 周后强制重拉）；
 * - 服务端返回 `200 OK` 时按响应 `ETag` 更新本地 `Blob` 缓存（响应缺失 `ETag` 时同步驱逐旧缓存）并返回新 `blob:` URL；返回 `404` 时立即驱逐陈旧缓存条目；
 * - 命中会话失效、加密载荷失效、HTTP `401` 或门禁访问拒绝状态码时按令牌一致性清除本地会话凭据且在消息前加 `[代号] ` 前缀；若 `signal` 在准备、读取缓存或等待响应落定期间中止，直接拒绝为 `AbortError`。
 *
 * @param fileName 图库图片文件名
 * @param signal 可选 `AbortSignal`，用于切页或组件卸载时取消在途请求
 * @returns 已就绪的 `blob:` 图片对象 URL
 */
export async function fetchMiniAppGalleryImageObjectUrl(
  fileName: string,
  signal?: AbortSignal
): Promise<string> {
  throwIfAborted(signal);
  const cachedEntry: Readonly<CachedGalleryBinaryEntry> | null =
    await readCachedMiniAppGalleryImage(fileName);
  throwIfAborted(signal);
  const rawQuery: string = `fileName=${encodeURIComponent(fileName)}`;
  const {
    outboundPath,
    sentSessionToken,
  }: PreparedEncryptedMiniAppQueryRequest =
    await prepareEncryptedMiniAppQueryRequest(
      "./api/gallery/file",
      rawQuery,
      "GET"
    );
  throwIfAborted(signal);
  const headers: Record<string, string> = buildMiniAppAuthHeaders(
    true,
    undefined,
    sentSessionToken
  );
  if (cachedEntry !== null) {
    headers["If-None-Match"] = cachedEntry.etag;
  }
  const response: Response = await fetch(outboundPath, {
    method: "GET",
    cache: "no-store",
    headers,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (response.status === 304 && cachedEntry !== null) {
    throwIfAborted(signal);
    return URL.createObjectURL(cachedEntry.blob);
  }
  if (!response.ok) {
    if (response.status === 404) {
      await evictCachedMiniAppGalleryImage(fileName);
    }
    const payload: unknown = await response.json().catch((): null => null);
    throwMiniAppRecordError(payload, response.status, sentSessionToken);
  }
  const blob: Blob = await response.blob();
  throwIfAborted(signal);
  const etag: string = response.headers.get("etag")?.trim() ?? "";
  if (etag.length > 0) {
    await writeCachedMiniAppGalleryImage({ fileName, blob, etag });
  } else if (cachedEntry !== null) {
    await evictCachedMiniAppGalleryImage(fileName);
  }
  throwIfAborted(signal);
  return URL.createObjectURL(blob);
}

/**
 * 在支持 Telegram 原生 `WebApp.downloadFile`（Bot API 8.0+）的环境中，
 * 先通过端到端加密的 `POST ./api/gallery/download-ticket` 向服务端申请一枚 60 秒单次消费下载票据，
 * 再组装仅含 `?ticket=<64-hex>` 的安全下载相对路径（不传递 `initData`、会话令牌或会话密钥）。
 *
 * @param fileName 待下载的图库图片文件名
 * @returns 带 `?ticket=` 的相对下载路径与服务端签发的安全下载文件名
 */
async function requestMiniAppGalleryTicketDownload(
  fileName: string
): Promise<Readonly<{ relativeUrl: string; downloadFileName: string }>> {
  const issued: MiniAppGalleryDownloadTicketResponse =
    await miniAppFetchJson<MiniAppGalleryDownloadTicketResponse>(
      "./api/gallery/download-ticket",
      {
        method: "POST",
        body: JSON.stringify({ fileName }),
      }
    );
  return {
    relativeUrl:
      `./api/gallery/download?${MINI_APP_DOWNLOAD_TICKET_PARAM}=` +
      `${encodeURIComponent(issued.ticket)}`,
    downloadFileName: issued.downloadFileName,
  };
}

/**
 * 以给定的目标文件名把图库图片保存至系统默认下载目录：
 * - 支持 Telegram 原生 `WebApp.downloadFile`（Bot API 8.0+）时，先通过 `POST ./api/gallery/download-ticket`
 *   获取 60 秒一次性下载票据（同步完成会话校验与滑动密钥轮换），再将不含会话凭据的 `?ticket=` URL 交给原生下载器；
 * - 否则以带请求头双层会话鉴权与 `?e=` 加密查询参数的 `GET ./api/gallery/download` 拉取原图字节，
 *   生成 `blob:` 对象 URL 经隐藏链接触发保存，并在 `MINI_APP_DOWNLOAD_OBJECT_URL_REVOKE_DELAY_MS` 后释放。
 *
 * @param fileName 待下载的图库图片文件名
 * @param downloadFileName 保存至本地的目标文件名
 * @param onResolvedFileName 可选回调：服务端签发下载票据后回传实际生效的下载文件名
 * @returns 用户确认或已触发保存时返回 `true`，在 Telegram 原生弹窗中取消时返回 `false`
 */
export async function downloadMiniAppGalleryImageByName(
  fileName: string,
  downloadFileName: string,
  onResolvedFileName?: (effectiveFileName: string) => void
): Promise<boolean> {
  const tgWindow: TelegramWindow = globalThis;
  const webApp: Readonly<TelegramWebApp> | undefined = getTelegramWebApp();
  const nativeDownloadFile: TelegramWebApp["downloadFile"] =
    typeof webApp?.downloadFile === "function" &&
    (typeof webApp.isVersionAtLeast !== "function" || webApp.isVersionAtLeast("8.0"))
      ? webApp.downloadFile
      : undefined;

  if (nativeDownloadFile !== undefined) {
    const ticketDownload: Readonly<{ relativeUrl: string; downloadFileName: string }> =
      await requestMiniAppGalleryTicketDownload(fileName);
    const baseHref: string | undefined = tgWindow.location?.href;
    const absoluteUrl: string =
      typeof baseHref === "string" && baseHref.length > 0
        ? new URL(ticketDownload.relativeUrl, baseHref).href
        : ticketDownload.relativeUrl;
    const effectiveFileName: string =
      ticketDownload.downloadFileName || downloadFileName;
    onResolvedFileName?.(effectiveFileName);
    return await new Promise<boolean>((resolve: (accepted: boolean) => void): void => {
      let settled: boolean = false;
      const finish = (accepted: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        resolve(accepted);
      };
      const timeoutId: ReturnType<typeof setTimeout> = setTimeout((): void => {
        finish(false);
      }, MINI_APP_NATIVE_DOWNLOAD_TIMEOUT_MS);
      timeoutId?.unref?.();
      try {
        nativeDownloadFile.call(
          webApp,
          { url: absoluteUrl, file_name: effectiveFileName },
          (accepted: boolean): void => {
            finish(accepted);
          }
        );
      } catch (_error: unknown) {
        finish(false);
      }
    });
  }

  const rawQuery: string = `fileName=${encodeURIComponent(fileName)}`;
  const {
    outboundPath,
    sentSessionToken,
  }: PreparedEncryptedMiniAppQueryRequest =
    await prepareEncryptedMiniAppQueryRequest(
      "./api/gallery/download",
      rawQuery,
      "GET"
    );
  const response: Response = await fetch(outboundPath, {
    method: "GET",
    headers: buildMiniAppAuthHeaders(true, undefined, sentSessionToken),
  });
  if (!response.ok) {
    const payload: unknown = await response.json().catch((): null => null);
    return throwMiniAppRecordError(payload, response.status, sentSessionToken);
  }
  const objectUrl: string = URL.createObjectURL(await response.blob());
  if (typeof tgWindow.document?.createElement === "function") {
    const anchor: MiniAppDownloadAnchorElement = tgWindow.document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = downloadFileName;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    tgWindow.document.body?.appendChild?.(anchor);
    anchor.click();
    anchor.remove();
  }
  const revokeTimer: ReturnType<typeof setTimeout> = setTimeout((): void => {
    URL.revokeObjectURL(objectUrl);
  }, MINI_APP_DOWNLOAD_OBJECT_URL_REVOKE_DELAY_MS);
  revokeTimer?.unref?.();
  return true;
}
