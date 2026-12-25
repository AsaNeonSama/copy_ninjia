import {
  AD_PUNISHMENT_BAN_CHAT,
  AD_PUNISHMENT_BLOCK_GLOBAL,
  AD_PUNISHMENT_DELETE_ONLY,
  AD_PUNISHMENT_KICK,
} from "../consts/antiRaid/adDetect";
import type { AdDetectPunishment } from "../types/config";
import type { AdPunishmentAction } from "../types/states/adPunishment";

/**
 * 处罚动作表：由 ad_detect.json 的处罚设置、发送者是否为频道身份以及是否强制移出决定。
 * - 移出且封禁范围为 `global`：用户与频道身份都写入永久黑名单并在全部受管群封禁；
 * - 其余设置遇到频道身份：频道身份无法禁言或移出，只删除消息；
 * - 禁言：`requireRemoval` 为 `true`（如带广告显示名称入群命中）时降级为本群只踢不封，否则在触发群禁言（时长或永久）；
 * - 移出：封禁范围为 `chat` 时只在触发群封禁，未开启封禁时只踢不封。
 * @param punishment 当前生效的处罚设置。
 * @param isChannel 发送者是否为频道或匿名管理员身份。
 * @param requireRemoval 是否要求必须移出目标（为 `true` 时将 `mute` 配置降级为只踢不封），默认 `false`。
 * @returns 本次命中应执行的处罚动作。
 */
export function resolveAdPunishmentAction(
  punishment: AdDetectPunishment,
  isChannel: boolean,
  requireRemoval: boolean = false
): AdPunishmentAction {
  if (punishment.kind === "kick" && punishment.blockScope === "global") {
    return AD_PUNISHMENT_BLOCK_GLOBAL;
  }
  if (isChannel) return AD_PUNISHMENT_DELETE_ONLY;
  if (punishment.kind === "mute") {
    return requireRemoval ? AD_PUNISHMENT_KICK : punishment;
  }
  return punishment.blockScope === "chat" ? AD_PUNISHMENT_BAN_CHAT : AD_PUNISHMENT_KICK;
}
