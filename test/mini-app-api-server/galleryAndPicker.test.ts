/**
 * Mini App 服务端图库浏览/上传/删除/原图读取、原生选人器（Picker）握手与菜单按钮注册测试。
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "grammy/types";
import type {
  MiniAppGalleryDeleteResult,
  MiniAppGalleryPage,
  MiniAppGalleryUploadResult,
} from "../../packages/types/miniApp/gallery";
import type { MiniAppPickerResultEvent } from "../../packages/types/miniApp/identities";
import type { BundledMiniAppAssets } from "../../packages/types/miniApp/server";
import { imageFixture } from "../helpers/image";
import {
  installMiniAppTestDiskIOMock,
  resetMiniAppTestDiskIOState,
} from "../helpers/miniAppInitData";

installMiniAppTestDiskIOMock();

const { resetIdentityStorageCache } = await import(
  "../../packages/cache/main/identityStorage"
);
const {
  miniAppAuthSessions,
  miniAppBundledAssetsHolder,
} = await import("../../packages/cache/main/miniApp");
const { BOT_TOKEN, SUPER_ADMIN_USER_ID } = await import("../../packages/config/bot");
const { getAssetConfig } = await import("../../packages/config/assets");
const {
  MINI_APP_ASSET_CACHE_CONTROL,
  MINI_APP_BUNDLE_CACHE_CONTROL,
  MINI_APP_BUNDLE_VARY_HEADER_VALUE,
  MINI_APP_BUTTON_TEXT,
  MINI_APP_CSP_HEADER_VALUE,
  MINI_APP_GALLERY_DEFAULT_PAGE_SIZE,
  MINI_APP_GALLERY_FILE_CACHE_CONTROL,
  MINI_APP_GALLERY_FILE_VARY_HEADER_VALUE,
  MINI_APP_INIT_DATA_HEADER,
  MINI_APP_PAGE_GATE_COOKIE_NAME,
  MINI_APP_SESSION_HEADER,
  MINI_APP_X_FRAME_OPTIONS_VALUE,
} = await import("../../packages/consts/miniApp");
const { MINI_APP_INVALID_ENCRYPTED_PAYLOAD_CODE } = await import(
  "../../packages/consts/miniAppCrypto"
);
const {
  configureSuperAdminMenuButton,
  saveMiniAppPreparedKeyboardButton,
} = await import("../../packages/infra/telegram/actions/miniApp");
const {
  startMiniAppServer,
  stopMiniAppServer,
} = await import("../../packages/mini-app-api-server");
const { issueMiniAppAuthSession } = await import(
  "../../packages/mini-app-api-server/auth/sessionLifecycle"
);
const { prepareMiniAppPicker } = await import(
  "../../packages/mini-app-api-server/picker/prepare"
);
const { getMiniAppPickerResult } = await import(
  "../../packages/mini-app-api-server/picker/sessions"
);
const { handleMiniAppSharedMessage } = await import(
  "../../packages/mini-app-api-server/picker/sharedMessage"
);
const {
  createSuperAdminHeaders,
  dispatchMiniAppTestRequest: handleMiniAppHttpRequest,
  dispatchRawMiniAppTestRequest,
} = await import("../helpers/miniAppRequest");

const superAdminHeaders: () => Record<string, string> = createSuperAdminHeaders({
  botToken: BOT_TOKEN,
  superAdminUserId: SUPER_ADMIN_USER_ID,
  issueSession: issueMiniAppAuthSession,
  username: "super_admin",
});

afterEach(async (): Promise<void> => {
  await stopMiniAppServer();
  resetMiniAppTestDiskIOState();
  resetIdentityStorageCache();
  miniAppAuthSessions.clear();
});

describe("Mini App Picker, Gallery & Bun.serve integration", () => {
  test("prepareMiniAppPicker 与 handleMiniAppSharedMessage 支持好友/联系人与频道选择器导入", async () => {
    const prepUsers = await prepareMiniAppPicker({
      targetList: "whitelist",
      subjectKind: "users",
      api: {
        savePreparedKeyboardButton: async () => ({ id: "prep-btn-users-1" }),
      },
    });
    expect(prepUsers.ok).toBeTrue();
    if (!prepUsers.ok) throw new Error("expected prepared picker");

    const sharedUsersMsg: Message = {
      message_id: 10,
      date: 1_700_000_000,
      chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
      from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
      users_shared: {
        request_id: prepUsers.requestId,
        users: [
          {
            user_id: 77001,
            first_name: "Naruto",
            last_name: "Uzumaki",
            username: "naruto",
          },
        ],
      },
    };
    const eventUsers: Readonly<MiniAppPickerResultEvent> | null =
      await handleMiniAppSharedMessage(sharedUsersMsg);
    expect(eventUsers?.addedIds).toEqual([77001]);
    expect(eventUsers?.duplicateIds).toEqual([]);
    expect(getMiniAppPickerResult(prepUsers.requestId)?.addedIds).toEqual([77001]);

    const prepUsersDup = await prepareMiniAppPicker({
      targetList: "whitelist",
      subjectKind: "users",
      api: {
        savePreparedKeyboardButton: async () => ({ id: "prep-btn-users-dup" }),
      },
    });
    expect(prepUsersDup.ok).toBeTrue();
    if (!prepUsersDup.ok) throw new Error("expected prepared duplicate picker");
    const dupUsersEvent: Readonly<MiniAppPickerResultEvent> | null =
      await handleMiniAppSharedMessage({
        ...sharedUsersMsg,
        message_id: 14,
        users_shared: {
          request_id: prepUsersDup.requestId,
          users: [{ user_id: 77001, first_name: "Naruto" }],
        },
      });
    expect(dupUsersEvent?.addedIds).toEqual([]);
    expect(dupUsersEvent?.duplicateIds).toEqual([77001]);
    expect(dupUsersEvent?.summary).toBe("PICKER_IMPORT_DUPLICATE");

    const prepBlockWhitelisted = await prepareMiniAppPicker({
      targetList: "blocklist",
      subjectKind: "users",
      api: {
        savePreparedKeyboardButton: async () => ({ id: "prep-btn-block-wl" }),
      },
    });
    expect(prepBlockWhitelisted.ok).toBeTrue();
    if (!prepBlockWhitelisted.ok) throw new Error("expected prepared blocklist picker");
    const blockWhitelistedEvent: Readonly<MiniAppPickerResultEvent> | null =
      await handleMiniAppSharedMessage({
        ...sharedUsersMsg,
        message_id: 15,
        users_shared: {
          request_id: prepBlockWhitelisted.requestId,
          users: [{ user_id: 77001, first_name: "Naruto" }],
        },
      });
    expect(blockWhitelistedEvent?.addedIds).toEqual([]);
    expect(blockWhitelistedEvent?.duplicateIds).toEqual([]);
    expect(blockWhitelistedEvent?.skippedIds).toEqual([77001]);
    expect(blockWhitelistedEvent?.summary).toBe("IDENTITY_IN_WHITELIST");

    const prepChannel = await prepareMiniAppPicker({
      targetList: "blocklist",
      subjectKind: "channel",
      api: {
        savePreparedKeyboardButton: async () => ({ id: "prep-btn-channel-2" }),
      },
    });
    expect(prepChannel.ok).toBeTrue();
    if (!prepChannel.ok) throw new Error("expected prepared channel picker");

    const mismatchedUsersOnChannelSession: Message = {
      message_id: 12,
      date: 1_700_000_002,
      chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
      from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
      users_shared: {
        request_id: prepChannel.requestId,
        users: [{ user_id: 77009, first_name: "WrongKind" }],
      },
    };
    expect(await handleMiniAppSharedMessage(mismatchedUsersOnChannelSession)).toBeNull();

    const nonPrivateSharedMsg: Message = {
      message_id: 13,
      date: 1_700_000_003,
      chat: { id: -100123, type: "supergroup", title: "Group" },
      from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
      chat_shared: {
        request_id: prepChannel.requestId,
        chat_id: -10077002,
      },
    };
    expect(await handleMiniAppSharedMessage(nonPrivateSharedMsg)).toBeNull();

    const sharedChannelMsg: Message = {
      message_id: 11,
      date: 1_700_000_001,
      chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
      from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
      chat_shared: {
        request_id: prepChannel.requestId,
        chat_id: -10077002,
        title: "Spam Channel",
        username: "spam_ch",
      },
    };
    const eventChannel: Readonly<MiniAppPickerResultEvent> | null =
      await handleMiniAppSharedMessage(sharedChannelMsg);
    expect(eventChannel?.addedIds).toEqual([-10077002]);
  });

  test("图库 API 支持目录缺失处理、按 SHA-256 与图片协议上传入库及受保护预览读取", async () => {
    const galleryDir: string = getAssetConfig().randomHImageDirectory;
    rmSync(galleryDir, { recursive: true, force: true });

    const missingDirRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery?page=1&pageSize=${MINI_APP_GALLERY_DEFAULT_PAGE_SIZE}`,
        {
          headers: superAdminHeaders(),
        }
      )
    );
    expect(missingDirRes.status).toBe(200);
    const missingDirBody: MiniAppGalleryPage =
      (await missingDirRes.json()) as MiniAppGalleryPage;
    expect(missingDirBody.exists).toBeFalse();
    expect(missingDirBody.total).toBe(0);
    expect(missingDirBody.items).toEqual([]);

    const validPng: Uint8Array = await new Bun.Image(imageFixture(8, 8)).png().bytes();
    const uploadMissingDirRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery/upload", {
        method: "POST",
        headers: superAdminHeaders(),
        body: validPng,
      })
    );
    expect(uploadMissingDirRes.status).toBe(400);
    const uploadMissingDirBody: MiniAppGalleryUploadResult =
      (await uploadMissingDirRes.json()) as MiniAppGalleryUploadResult;
    expect(uploadMissingDirBody.outcome).toBe("missingDirectory");

    mkdirSync(galleryDir, { recursive: true });

    const emptyUploadRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery/upload", {
        method: "POST",
        headers: superAdminHeaders(),
        body: new Uint8Array(0),
      })
    );
    expect(emptyUploadRes.status).toBe(400);
    expect(
      ((await emptyUploadRes.json()) as MiniAppGalleryUploadResult).outcome
    ).toBe("empty");

    const invalidFormatRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery/upload", {
        method: "POST",
        headers: superAdminHeaders(),
        body: new Uint8Array([1, 2, 3, 4]),
      })
    );
    expect(invalidFormatRes.status).toBe(400);
    expect(
      ((await invalidFormatRes.json()) as MiniAppGalleryUploadResult).outcome
    ).toBe("unsupportedFormat");

    const skewedPng: Uint8Array = await new Bun.Image(imageFixture(2_100, 100))
      .png()
      .bytes();
    const invalidDimRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery/upload", {
        method: "POST",
        headers: superAdminHeaders(),
        body: skewedPng,
      })
    );
    expect(invalidDimRes.status).toBe(400);
    expect(
      ((await invalidDimRes.json()) as MiniAppGalleryUploadResult).outcome
    ).toBe("invalidDimensions");

    const addRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery/upload", {
        method: "POST",
        headers: superAdminHeaders(),
        body: validPng,
      })
    );
    expect(addRes.status).toBe(200);
    const addBody: MiniAppGalleryUploadResult =
      (await addRes.json()) as MiniAppGalleryUploadResult;
    expect(addBody.ok).toBeTrue();
    expect(addBody.outcome).toBe("added");
    const expectedFileName: string = `${Bun.SHA256.hash(validPng, "hex")}.png`;
    expect(addBody.fileName).toBe(expectedFileName);

    const dupRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery/upload", {
        method: "POST",
        headers: superAdminHeaders(),
        body: validPng,
      })
    );
    expect(dupRes.status).toBe(200);
    const dupBody: MiniAppGalleryUploadResult =
      (await dupRes.json()) as MiniAppGalleryUploadResult;
    expect(dupBody.ok).toBeTrue();
    expect(dupBody.outcome).toBe("existing");
    expect(dupBody.fileName).toBe(expectedFileName);

    const listRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery?page=1&pageSize=${MINI_APP_GALLERY_DEFAULT_PAGE_SIZE}`,
        {
          headers: superAdminHeaders(),
        }
      )
    );
    expect(listRes.status).toBe(200);
    const listBody: MiniAppGalleryPage =
      (await listRes.json()) as MiniAppGalleryPage;
    expect(listBody.exists).toBeTrue();
    expect(listBody.total).toBe(1);
    expect(listBody.items[0]?.fileName).toBe(expectedFileName);
    expect(listBody.items[0]?.mimeType).toBe("image/png");

    const secondPng: Uint8Array = await new Bun.Image(imageFixture(12, 12)).png().bytes();
    const secondFileName: string = `${Bun.SHA256.hash(secondPng, "hex")}.png`;
    await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery/upload", {
        method: "POST",
        headers: superAdminHeaders(),
        body: secondPng,
      })
    );
    const page1Res: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery?page=1&pageSize=1", {
        headers: superAdminHeaders(),
      })
    );
    const page1Body: MiniAppGalleryPage =
      (await page1Res.json()) as MiniAppGalleryPage;
    expect(page1Body.total).toBe(2);
    expect(page1Body.totalPages).toBe(2);
    expect(page1Body.items.map((item): string => item.fileName)).toEqual([
      secondFileName,
    ]);
    const page2Res: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery?page=2&pageSize=1", {
        headers: superAdminHeaders(),
      })
    );
    const page2Body: MiniAppGalleryPage =
      (await page2Res.json()) as MiniAppGalleryPage;
    expect(page2Body.items.map((item): string => item.fileName)).toEqual([
      expectedFileName,
    ]);

    const headers: Record<string, string> = superAdminHeaders();
    const initData: string = headers[MINI_APP_INIT_DATA_HEADER]!;
    const sessionToken: string = headers[MINI_APP_SESSION_HEADER]!;
    const encodedFileName: string = encodeURIComponent(expectedFileName);
    const queryOnJsonRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/status?initData=${encodeURIComponent(initData)}&session=${encodeURIComponent(sessionToken)}`
      )
    );
    expect(queryOnJsonRes.status).toBe(401);

    const navigateFileRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`,
        {
          headers: {
            ...headers,
            "sec-fetch-dest": "document",
            "sec-fetch-mode": "navigate",
          },
        }
      )
    );
    expect(navigateFileRes.status).toBe(403);

    const imgDestFileRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`,
        {
          headers: {
            ...headers,
            "sec-fetch-dest": "image",
            "sec-fetch-mode": "no-cors",
          },
        }
      )
    );
    expect(imgDestFileRes.status).toBe(403);

    const tokenOnlyFileRes: Response = await dispatchRawMiniAppTestRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?token=${"a".repeat(64)}&fileName=${encodedFileName}`
      )
    );
    expect(tokenOnlyFileRes.status).toBe(401);

    const queryAuthFileRes: Response = await dispatchRawMiniAppTestRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?initData=${encodeURIComponent(initData)}&session=${encodeURIComponent(sessionToken)}&fileName=${encodedFileName}`
      )
    );
    expect(queryAuthFileRes.status).toBe(401);

    const plainQueryFileRes: Response = await dispatchRawMiniAppTestRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`,
        { headers }
      )
    );
    expect(plainQueryFileRes.status).toBe(400);
    expect(((await plainQueryFileRes.json()) as { readonly error: string }).error).toBe(
      MINI_APP_INVALID_ENCRYPTED_PAYLOAD_CODE
    );

    const fileRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`,
        { headers }
      )
    );
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get("Content-Type")).toBe("image/png");
    expect(fileRes.headers.get("Cache-Control")).toBe(MINI_APP_GALLERY_FILE_CACHE_CONTROL);
    expect(fileRes.headers.get("CDN-Cache-Control")).toBe("no-store");
    expect(fileRes.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
    expect(fileRes.headers.get("Vary")).toBe(MINI_APP_GALLERY_FILE_VARY_HEADER_VALUE);
    const imageEtag: string | null = fileRes.headers.get("ETag");
    expect(imageEtag !== null && imageEtag.length > 0).toBeTrue();
    const fetchedBytes: Uint8Array = await fileRes.bytes();
    expect(fetchedBytes).toEqual(validPng);

    const cachedImageRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`,
        { headers: { ...headers, "if-none-match": imageEtag! } }
      )
    );
    expect(cachedImageRes.status).toBe(304);
    expect(cachedImageRes.headers.get("Content-Type")).toBeNull();
    expect(cachedImageRes.headers.get("Content-Length")).toBeNull();
    expect(cachedImageRes.headers.get("Cache-Control")).toBe(
      MINI_APP_GALLERY_FILE_CACHE_CONTROL
    );
    expect(cachedImageRes.headers.get("CDN-Cache-Control")).toBe("no-store");
    expect(cachedImageRes.headers.get("Cloudflare-CDN-Cache-Control")).toBe(
      "no-store"
    );
    expect(cachedImageRes.headers.get("Vary")).toBe(
      MINI_APP_GALLERY_FILE_VARY_HEADER_VALUE
    );
    expect(cachedImageRes.headers.get("ETag")).toBe(imageEtag);

    const weakEtagCachedRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`,
        { headers: { ...headers, "if-none-match": `W/${imageEtag!}` } }
      )
    );
    expect(weakEtagCachedRes.status).toBe(304);

    const multiEtagCachedRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`,
        { headers: { ...headers, "if-none-match": `"stale-tag", W/${imageEtag!}` } }
      )
    );
    expect(multiEtagCachedRes.status).toBe(304);
    expect(multiEtagCachedRes.headers.get("Content-Type")).toBeNull();
    expect(multiEtagCachedRes.headers.get("Content-Length")).toBeNull();

    const quotedCommaMatchRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`,
        { headers: { ...headers, "if-none-match": `"x,y", W/${imageEtag!}` } }
      )
    );
    expect(quotedCommaMatchRes.status).toBe(304);

    const quotedCommaMissRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`,
        { headers: { ...headers, "if-none-match": `"mismatch, ${imageEtag!}"` } }
      )
    );
    expect(quotedCommaMissRes.status).toBe(200);
    await quotedCommaMissRes.arrayBuffer();

    const galleryFilePath: string = join(
      getAssetConfig().randomHImageDirectory,
      expectedFileName
    );
    const nextMtimeSec: number =
      Math.floor((await Bun.file(galleryFilePath).stat()).mtimeMs / 1_000) + 120;
    utimesSync(galleryFilePath, nextMtimeSec, nextMtimeSec);
    const staleAfterTouchRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`,
        { headers: { ...headers, "if-none-match": imageEtag! } }
      )
    );
    expect(staleAfterTouchRes.status).toBe(200);
    const updatedEtag: string | null = staleAfterTouchRes.headers.get("ETag");
    expect(updatedEtag !== null && updatedEtag !== imageEtag).toBeTrue();

    const unauthCachedImageRes: Response = await handleMiniAppHttpRequest(
      new Request(`http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`, {
        headers: { "if-none-match": imageEtag! },
      })
    );
    expect(unauthCachedImageRes.status).toBe(401);
    expect(unauthCachedImageRes.headers.get("Cache-Control")).toContain("no-store");

    const invalidTokenImageRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}&token=${"0".repeat(64)}`,
        { headers: { "if-none-match": imageEtag! } }
      )
    );
    expect(invalidTokenImageRes.status).toBe(401);

    const headImageRes: Response = await handleMiniAppHttpRequest(
      new Request(`http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`, {
        method: "HEAD",
        headers,
      })
    );
    expect(headImageRes.status).toBe(200);
    expect(headImageRes.headers.get("Content-Type")).toBe("image/png");
    expect(headImageRes.headers.get("Content-Length")).toBe(
      String(validPng.byteLength)
    );
    expect(headImageRes.headers.get("Cache-Control")).toBe(
      MINI_APP_GALLERY_FILE_CACHE_CONTROL
    );
    expect(headImageRes.headers.get("CDN-Cache-Control")).toBe("no-store");
    expect(headImageRes.headers.get("Cloudflare-CDN-Cache-Control")).toBe(
      "no-store"
    );
    expect(headImageRes.headers.get("Vary")).toBe(
      MINI_APP_GALLERY_FILE_VARY_HEADER_VALUE
    );
    expect(await headImageRes.bytes()).toEqual(new Uint8Array(0));

    const faviconRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/favicon.ico", {
        headers: {
          "sec-fetch-dest": "document",
          "sec-fetch-mode": "navigate",
        },
      })
    );
    expect(faviconRes.status).toBe(200);
    expect(faviconRes.headers.get("Content-Type")).toBe("image/x-icon");
    expect(faviconRes.headers.get("Cache-Control")).toBe(
      MINI_APP_ASSET_CACHE_CONTROL
    );
    const faviconEtag: string | null = faviconRes.headers.get("ETag");
    expect(faviconEtag !== null && faviconEtag.length > 0).toBeTrue();

    const headFaviconRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/favicon.ico", { method: "HEAD" })
    );
    expect(headFaviconRes.status).toBe(200);
    expect(await headFaviconRes.bytes()).toEqual(new Uint8Array(0));

    const favicon304Res: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/favicon.ico", {
        headers: { "if-none-match": faviconEtag! },
      })
    );
    expect(favicon304Res.status).toBe(304);

    const traversalRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery/file?fileName=..%2Fsecret.png", {
        headers,
      })
    );
    expect(traversalRes.status).toBe(404);

    const unauthDownloadRes: Response = await handleMiniAppHttpRequest(
      new Request(`http://127.0.0.1:3000/api/gallery/download?fileName=${encodedFileName}`)
    );
    expect(unauthDownloadRes.status).toBe(401);

    const noSessionDownloadRes: Response = await handleMiniAppHttpRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/download?fileName=${encodedFileName}&token=${"a".repeat(64)}`,
        {
          headers: {
            [MINI_APP_INIT_DATA_HEADER]: initData,
          },
        }
      )
    );
    expect(noSessionDownloadRes.status).toBe(401);

    const plainDownloadRes: Response = await dispatchRawMiniAppTestRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/download?fileName=${encodedFileName}`,
        { headers }
      )
    );
    expect(plainDownloadRes.status).toBe(400);
    expect(((await plainDownloadRes.json()) as { readonly error: string }).error).toBe(
      MINI_APP_INVALID_ENCRYPTED_PAYLOAD_CODE
    );

    const downloadRes: Response = await handleMiniAppHttpRequest(
      new Request(`http://127.0.0.1:3000/api/gallery/download?fileName=${encodedFileName}`, {
        headers,
      })
    );
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get("Content-Type")).toBe("image/png");
    expect(downloadRes.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="\d+\.png"$/u
    );
    expect(await downloadRes.bytes()).toEqual(validPng);

    // 不允许通过 ?token= / ?initData= / ?session= 查询参数访问 /api/gallery/download。
    const querySessionDownloadRes: Response = await dispatchRawMiniAppTestRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/download?fileName=${encodedFileName}&token=${"a".repeat(64)}&session=${encodeURIComponent(sessionToken)}`
      )
    );
    expect(querySessionDownloadRes.status).toBe(401);

    const missingDownloadRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery/download?fileName=..%2Fsecret.png", {
        headers,
      })
    );
    expect(missingDownloadRes.status).toBe(404);

    const invalidDeleteRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery/delete", {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ fileName: "../evil.png" }),
      })
    );
    expect(invalidDeleteRes.status).toBe(400);
    expect(
      ((await invalidDeleteRes.json()) as MiniAppGalleryDeleteResult).outcome
    ).toBe("invalidFileName");

    const removedDeleteRouteRes: Response = await handleMiniAppHttpRequest(
      new Request(`http://127.0.0.1:3000/api/gallery/file?fileName=${encodedFileName}`, {
        method: "DELETE",
        headers,
      })
    );
    expect(removedDeleteRouteRes.status).toBe(404);

    const deleteRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery/delete", {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ fileName: expectedFileName }),
      })
    );
    expect(deleteRes.status).toBe(200);
    const deleteBody: MiniAppGalleryDeleteResult =
      (await deleteRes.json()) as MiniAppGalleryDeleteResult;
    expect(deleteBody.ok).toBeTrue();
    expect(deleteBody.outcome).toBe("deleted");
    expect(deleteBody.fileName).toBe(expectedFileName);

    const deleteAgainRes: Response = await handleMiniAppHttpRequest(
      new Request("http://127.0.0.1:3000/api/gallery/delete", {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ fileName: expectedFileName }),
      })
    );
    expect(deleteAgainRes.status).toBe(404);
    expect(
      ((await deleteAgainRes.json()) as MiniAppGalleryDeleteResult).outcome
    ).toBe("notFound");

    rmSync(galleryDir, { recursive: true, force: true });
  });

  test("Bun.serve 原生路由服务可启动并响应 /healthz 与门禁单页路由（未授权返回 reject.html，超管门禁通过后返回完整入口与打包产物）", async () => {
    const server = startMiniAppServer({
      url: "https://miniapp.example.com",
      host: "127.0.0.1",
      port: 0,
      password: "test-mini-app-password",
    });
    expect(server).not.toBeNull();
    const port: number = server!.port ?? 0;
    expect(port).toBeGreaterThan(0);

    const healthRes: Response = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    const unauthBundleRes: Response = await fetch(`http://127.0.0.1:${port}/_bundle`);
    expect(unauthBundleRes.status).toBe(404);

    const unauthHtmlRes: Response = await fetch(`http://127.0.0.1:${port}/`);
    expect(unauthHtmlRes.status).toBe(200);
    expect(unauthHtmlRes.headers.get("Content-Security-Policy")).toBe(
      MINI_APP_CSP_HEADER_VALUE
    );
    expect(unauthHtmlRes.headers.get("X-Frame-Options")).toBe(
      MINI_APP_X_FRAME_OPTIONS_VALUE
    );
    const unauthHtmlText: string = await unauthHtmlRes.text();
    expect(unauthHtmlText).toContain("cf-error-page");
    expect(unauthHtmlText).toContain('data-code="MISSING_INIT_DATA"');
    expect(unauthHtmlText).not.toContain('id="root"');
    expect(unauthHtmlText).not.toContain("./chunk-");

    const htmlRes: Response = await fetch(`http://127.0.0.1:${port}/`, {
      headers: superAdminHeaders(),
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("Content-Security-Policy")).toBe(
      MINI_APP_CSP_HEADER_VALUE
    );
    expect(htmlRes.headers.get("X-Frame-Options")).toBe(
      MINI_APP_X_FRAME_OPTIONS_VALUE
    );
    const setCookie: string | null = htmlRes.headers.get("set-cookie");
    expect(setCookie).not.toBeNull();
    expect(setCookie!).toContain(`${MINI_APP_PAGE_GATE_COOKIE_NAME}=`);
    const gateCookiePair: string = setCookie!.split(";")[0]!;
    const htmlText: string = await htmlRes.text();
    expect(htmlText).toContain('id="root"');
    expect(htmlText).not.toContain("./main.tsx");

    const bundledRoot: Readonly<BundledMiniAppAssets> | null =
      miniAppBundledAssetsHolder.current;
    expect(bundledRoot).not.toBeNull();
    expect(bundledRoot!.assets.size).toBeGreaterThanOrEqual(3);
    for (const assetPath of bundledRoot!.assets.keys()) {
      const unauthAssetRes: Response = await fetch(
        new URL(`.${assetPath}`, `http://127.0.0.1:${port}/`)
      );
      expect(unauthAssetRes.status).toBe(401);

      const rootAssetRes: Response = await fetch(
        new URL(`.${assetPath}`, `http://127.0.0.1:${port}/`),
        { headers: { Cookie: gateCookiePair } }
      );
      expect(rootAssetRes.status).toBe(200);
    }

    const rootFetchSpy = spyOn(globalThis, "fetch");
    try {
      const unknownRootRes: Response = await handleMiniAppHttpRequest(
        new Request(`http://127.0.0.1:${port}/unknown-scanner-path`)
      );
      expect(unknownRootRes.status).toBe(404);
      expect(rootFetchSpy).not.toHaveBeenCalled();
    } finally {
      rootFetchSpy.mockRestore();
    }

    let capturedMenuButtonText: string | undefined;
    const menuOk: boolean = await configureSuperAdminMenuButton({
      superAdminUserId: SUPER_ADMIN_USER_ID,
      buttonText: MINI_APP_BUTTON_TEXT,
      webAppUrl: "https://miniapp.example.com",
      api: {
        setChatMenuButton: async (payload) => {
          if (payload?.menu_button?.type === "web_app") {
            capturedMenuButtonText = payload.menu_button.text;
          }
          return true;
        },
      },
    });
    expect(menuOk).toBeTrue();
    expect(capturedMenuButtonText).toBe(MINI_APP_BUTTON_TEXT);

    const prepBtnId: string | undefined = await saveMiniAppPreparedKeyboardButton({
      userId: SUPER_ADMIN_USER_ID,
      button: {
        text: "选择联系人",
        request_users: {
          request_id: 42,
        },
      },
      api: {
        savePreparedKeyboardButton: async () => ({ id: "btn-42" }),
      },
    });
    expect(prepBtnId).toBe("btn-42");
  });

  test("mini_app.url 带子路径时入口 HTML 本地资源引用均改为相对路径，根路径与子路径打包产物均经门禁校验并支持私有协商缓存与 If-None-Match 304", async () => {
    const server = startMiniAppServer({
      url: "https://miniapp.example.com/sub",
      host: "127.0.0.1",
      port: 0,
      password: "test-mini-app-password",
    });
    expect(server).not.toBeNull();
    const port: number = server!.port ?? 0;
    expect(port).toBeGreaterThan(0);

    const coldSubRes: Response = await fetch(`http://127.0.0.1:${port}/sub/`);
    expect(coldSubRes.status).toBe(200);
    const coldSubText: string = await coldSubRes.text();
    expect(coldSubText).toContain("cf-error-page");
    expect(coldSubText).not.toContain('id="root"');
    expect(coldSubText).not.toContain("./chunk-");

    const precheckRes: Response = await fetch(
      `http://127.0.0.1:${port}/sub/api/auth/precheck`,
      { headers: superAdminHeaders() }
    );
    expect(precheckRes.status).toBe(200);
    const gateCookiePair: string = precheckRes.headers
      .get("set-cookie")!
      .split(";")[0]!;

    const subHtmlRes: Response = await fetch(`http://127.0.0.1:${port}/sub/`, {
      headers: { Cookie: gateCookiePair },
    });
    expect(subHtmlRes.status).toBe(200);
    const subHtmlText: string = await subHtmlRes.text();
    expect(subHtmlText).toContain('id="root"');

    const bundled: Readonly<BundledMiniAppAssets> | null =
      miniAppBundledAssetsHolder.current;
    expect(bundled).not.toBeNull();
    expect(bundled!.assets.size).toBeGreaterThanOrEqual(3);

    const attrRefs: string[] = Array.from(
      subHtmlText.matchAll(/(?:src|href)="([^"]+)"/gu),
      (match: RegExpExecArray): string => match[1] ?? ""
    );
    const localRefs: string[] = attrRefs.filter(
      (ref: string): boolean => !ref.startsWith("https://") && !ref.startsWith("http://")
    );
    expect(localRefs.length).toBe(bundled!.assets.size);
    for (const ref of localRefs) {
      expect(ref.startsWith("./")).toBeTrue();
    }

    for (const assetPath of bundled!.assets.keys()) {
      const unauthSubAssetRes: Response = await fetch(
        `http://127.0.0.1:${port}/sub${assetPath}`
      );
      expect(unauthSubAssetRes.status).toBe(401);

      const rootAssetRes: Response = await fetch(
        `http://127.0.0.1:${port}${assetPath}`,
        { headers: { Cookie: gateCookiePair } }
      );
      expect(rootAssetRes.status).toBe(200);
      const rootBytes: Uint8Array = await rootAssetRes.bytes();

      const subAssetRes: Response = await fetch(
        `http://127.0.0.1:${port}/sub${assetPath}`,
        { headers: { Cookie: gateCookiePair } }
      );
      expect(subAssetRes.status).toBe(200);
      expect(subAssetRes.headers.get("cache-control")).toBe(
        MINI_APP_BUNDLE_CACHE_CONTROL
      );
      expect(subAssetRes.headers.get("cdn-cache-control")).toBe("no-store");
      expect(subAssetRes.headers.get("vary")).toBe(
        MINI_APP_BUNDLE_VARY_HEADER_VALUE
      );
      const subBytes: Uint8Array = await subAssetRes.bytes();
      expect(subBytes).toEqual(rootBytes);

      const etag: string | null = subAssetRes.headers.get("etag");
      expect(etag !== null && etag.length > 0).toBeTrue();
      const notModifiedRes: Response = await fetch(
        `http://127.0.0.1:${port}/sub${assetPath}`,
        { headers: { Cookie: gateCookiePair, "If-None-Match": etag! } }
      );
      expect(notModifiedRes.status).toBe(304);

      const headSubAssetRes: Response = await fetch(
        `http://127.0.0.1:${port}/sub${assetPath}`,
        { method: "HEAD", headers: { Cookie: gateCookiePair } }
      );
      expect(headSubAssetRes.status).toBe(200);
      expect(await headSubAssetRes.bytes()).toEqual(new Uint8Array(0));
    }

    const unauthUnknownAssetRes: Response = await fetch(
      `http://127.0.0.1:${port}/sub/chunk-unknown.js`
    );
    expect(unauthUnknownAssetRes.status).toBe(401);

    const unknownAssetRes: Response = await fetch(
      `http://127.0.0.1:${port}/sub/chunk-unknown.js`,
      { headers: { Cookie: gateCookiePair } }
    );
    expect(unknownAssetRes.status).toBe(404);

    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      const apiRes: Response = await handleMiniAppHttpRequest(
        new Request("http://127.0.0.1:3000/sub/api/gallery/file?fileName=a.png")
      );
      expect(apiRes.status).toBe(401);
      const unprefixedUnknownRes: Response = await handleMiniAppHttpRequest(
        new Request("http://127.0.0.1:3000/unknown-unprefixed-path")
      );
      expect(unprefixedUnknownRes.status).toBe(404);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
