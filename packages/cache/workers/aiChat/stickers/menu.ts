/** owner: workers/aiChat。贴纸包菜单记忆化状态（packages/workers/aiChat/ai/tools/stickers.ts）。 */

import type { AiToolDefinition } from "../../../../types/aiChat/provider";
import type { StickerPackCandidate } from "../../../../types/stickers/tools";

/** 单份贴纸包菜单对应的只读工具定义缓存项。 */
export interface CachedStickerMenuToolDefinitions {
  /** 写入缓存时该菜单在 `stickerMenuCache` 中的修订号；脱离缓存的独立菜单为 `null`。 */
  readonly revision: number | null;
  /** `view_sticker_pack` 工具的只读声明。 */
  readonly view: Readonly<AiToolDefinition>;
  /** `send_sticker` 工具的只读声明。 */
  readonly send: Readonly<AiToolDefinition>;
}

/**
 * 菜单输入的单调修订号。
 * 填充与更新：贴纸集合写入、目录 hydrate、目录剪枝或整包移除、对账结算及配置重载时调用 invalidateStickerMenu 递增。
 * 清理与重建：Worker 崩溃重启后从零开始；容量：固定为单个数值 holder，不设淘汰。
 */
export const stickerMenuRevision: { current: number } = { current: 0 };

/**
 * 最近一次构建的贴纸包菜单及其修订号；构建完成时写入缓存，修订号匹配时由 buildStickerPackMenu 直接复用，修订号递增失效后在新构建完成时覆盖旧菜单。
 * 重建：Worker 重启后从 null 开始；容量：固定为单个槽位。
 */
export const stickerMenuCache: {
  current: { revision: number; menu: readonly StickerPackCandidate[] } | null;
} = { current: null };

/**
 * 正在构建中的菜单 Promise 及其修订号；开始构建时写入，并发同版本请求复用同一 Promise，结算后置空。
 * 重建：Worker 重启后从 null 开始；容量：固定为单个槽位。
 */
export const stickerMenuInflight: {
  current: { revision: number; promise: Promise<readonly StickerPackCandidate[]> } | null;
} = { current: null };

/**
 * 按菜单数组引用缓存 `view_sticker_pack` / `send_sticker` 只读工具定义。
 * 填充与更新：首次为非空菜单构造工具定义时写入；当菜单位于 `stickerMenuCache` 且修订号未变时跨轮直接命中，
 * 目录刷新后新菜单数组或修订号变化时重建，已开始的旧轮次继续沿用自身菜单引用对应的旧定义。
 * 清理与重建：Worker 重启后重建为空 WeakMap；容量由在途轮次与单槽 `stickerMenuCache` 引用的菜单数量有界约束，
 * 旧菜单失去引用后由 GC 自动回收淘汰。
 */
export const stickerMenuToolDefinitions: WeakMap<
  readonly StickerPackCandidate[],
  CachedStickerMenuToolDefinitions
> = new WeakMap();

/** 递增贴纸菜单修订号，使下次读取触发菜单重建。 */
export function invalidateStickerMenu(): void {
  stickerMenuRevision.current++;
}
