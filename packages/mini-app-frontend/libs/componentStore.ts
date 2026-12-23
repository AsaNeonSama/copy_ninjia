import { useEffect, useState } from "react";
import type React from "react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand";

/**
 * 为当前组件实例持有稳定的 Zustand `StoreApi` 句柄（首次渲染时调用 `factory` 创建，组件卸载前保持同一引用）；
 * 若仓库状态实现 `dispose()`，组件卸载时自动调用以作废在途请求与挂起定时器。
 *
 * @param factory 仓库工厂（仅在首次渲染调用一次）
 * @returns 组件实例持有的状态仓库句柄
 */
export function useComponentStoreApi<T>(factory: () => StoreApi<T>): StoreApi<T> {
  const [store]: [StoreApi<T>, React.Dispatch<React.SetStateAction<StoreApi<T>>>] =
    useState<StoreApi<T>>(factory);
  useEffect((): (() => void) => {
    return (): void => {
      const current: unknown = store.getState();
      if (
        typeof current === "object" &&
        current !== null &&
        "dispose" in current &&
        typeof (current as { readonly dispose?: unknown }).dispose === "function"
      ) {
        (current as { readonly dispose: () => void }).dispose();
      }
    };
  }, [store]);
  return store;
}

/**
 * 为当前组件实例创建并订阅一个独占的 Zustand 仓库；需要按切片细粒度订阅时请结合 `useComponentStoreApi` 与 `useStore`。
 *
 * @param factory 仓库工厂（仅在首次渲染调用一次）
 * @returns 仓库当前完整状态
 */
export function useComponentStore<T>(factory: () => StoreApi<T>): T {
  const store: StoreApi<T> = useComponentStoreApi(factory);
  return useStore(store);
}
