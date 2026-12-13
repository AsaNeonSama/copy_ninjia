/**
 * Mini App 前端预检与登录门禁测试共用的全局环境夹具：每个测试前快照并替换 `sessionStorage`、`indexedDB`、
 * `fetch`（经 `wrapEncryptedTestFetch` 转发到 `precheckTestEnvironment.handler`，未设置时返回 404），注入测试 Ed25519
 * 验签公钥并重置根 store；测试后还原全部全局属性、系统时钟、待用握手与验签公钥。
 */

import { setSystemTime } from "bun:test";
import { clearMiniAppSessionToken } from "../../../packages/mini-app-frontend/libs/credentials";
import { clearPendingMiniAppAuthHandshake } from "../../../packages/mini-app-frontend/libs/handshakeCrypto";
import { setMiniAppServerSigningPublicKeyForTest } from "../../../packages/mini-app-frontend/libs/signingKey";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../../packages/mini-app-frontend/store/app";
import {
  createInMemoryIdbFactory,
  TEST_RUNTIME_SIGNING_KEY_PAIR,
  wrapEncryptedTestFetch,
} from "./encryptedFetchMock";

/** 测试用内存 `sessionStorage` 最小接口。 */
export interface MemoryStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void;
}

/** 当前测试安装的可变夹具状态。 */
export interface PrecheckTestEnvironment {
  /** 由 `fetch` 替身转发的请求处理器；为 `null` 时返回 `404`。 */
  handler: (() => Response | Promise<Response>) | null;
  /** 当前测试安装到 `globalThis.sessionStorage` 的内存存储。 */
  sessionStore: MemoryStorage;
}

/**
 * 创建一个基于 `Map` 的内存 `sessionStorage` 替身。
 *
 * @returns 内存存储
 */
export function createMemoryStorage(): MemoryStorage {
  const map: Map<string, string> = new Map<string, string>();
  return {
    getItem: (key: string): string | null => map.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      map.set(key, value);
    },
    removeItem: (key: string): void => {
      map.delete(key);
    },
  };
}

const SNAPSHOTTED_KEYS: readonly string[] = [
  "sessionStorage",
  "indexedDB",
  "Telegram",
  "location",
  "fetch",
];
const savedDescriptors: Map<string, PropertyDescriptor | undefined> = new Map<
  string,
  PropertyDescriptor | undefined
>();

/** 当前测试的夹具状态（由 `installPrecheckTestEnvironment` 每测试重置）。 */
export const precheckTestEnvironment: PrecheckTestEnvironment = {
  handler: null,
  sessionStore: createMemoryStorage(),
};

/** 快照全局属性并安装本夹具的 `sessionStorage`、`indexedDB`、`fetch` 替身与测试验签公钥（供 `beforeEach` 使用）。 */
export function installPrecheckTestEnvironment(): void {
  savedDescriptors.clear();
  for (const key of SNAPSHOTTED_KEYS) {
    savedDescriptors.set(key, Reflect.getOwnPropertyDescriptor(globalThis, key));
  }
  precheckTestEnvironment.handler = null;
  precheckTestEnvironment.sessionStore = createMemoryStorage();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: precheckTestEnvironment.sessionStore,
  });
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: createInMemoryIdbFactory(),
  });
  setMiniAppServerSigningPublicKeyForTest(TEST_RUNTIME_SIGNING_KEY_PAIR.publicKeyBase64);
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: wrapEncryptedTestFetch((): Response | Promise<Response> => {
      if (precheckTestEnvironment.handler !== null) {
        return precheckTestEnvironment.handler();
      }
      return Response.json({ error: "unhandled" }, { status: 404 });
    }),
  });
  clearMiniAppSessionToken();
  resetMiniAppStoreForTest();
  useMiniAppStore.getState().setLanguage("zh");
}

/** 还原系统时钟、待用握手、验签公钥、根 store 与全部快照的全局属性（供 `afterEach` 使用）。 */
export function restorePrecheckTestEnvironment(): void {
  setSystemTime();
  clearPendingMiniAppAuthHandshake();
  setMiniAppServerSigningPublicKeyForTest(null);
  resetMiniAppStoreForTest();
  clearMiniAppSessionToken();
  for (const key of SNAPSHOTTED_KEYS) {
    const desc: PropertyDescriptor | undefined = savedDescriptors.get(key);
    if (desc !== undefined) {
      Object.defineProperty(globalThis, key, desc);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  }
  savedDescriptors.clear();
}
