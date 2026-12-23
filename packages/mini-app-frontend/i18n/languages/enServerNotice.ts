import type { MiniAppFeatureKey } from "../../types/miniApp/chats";
import type { MiniAppServerNoticeParams } from "../../types/miniAppI18n";
import { formatEnAdBlacklistServerNotice } from "../adBlacklists/en";
import { formatEnConfigServerNotice } from "../configs/en";

/**
 * 将群功能键映射为英文短名称（供状态码插值文案复用）。
 *
 * @param feature 群功能键
 * @returns 英文功能短名
 */
function resolveEnFeatureShortName(feature: MiniAppFeatureKey): string {
  switch (feature) {
    case "init":
      return "Master Group Switch (/init)";
    case "aiChat":
      return "AI Chat (/ai_chat)";
    case "translation":
      return "Auto Translation (/translate)";
    case "adDetect":
      return "Ad Detection (/ad_detect)";
    case "floodControl":
      return "Flood Mute Guard (/flood_control)";
    case "antiRaid":
      return "Anti-Raid Join Guard (/antiraid)";
    case "proxySend":
      return "Proxy Send Target (/send)";
  }
}

/**
 * 将服务端英文状态码映射为英文（Zaako♡ 杂鱼语气）界面提示文案；未知文本原样返回。
 *
 * @param rawCode 服务端状态码或原始错误串
 * @param params 可选插值参数
 * @returns 本地化后的英文提示文本
 */
export function formatEnServerNotice(
  rawCode: string,
  params?: Readonly<MiniAppServerNoticeParams>
): string {
  const code: string = rawCode.replace(/^\[[A-Z0-9_]+\]\s*/u, "").trim();
  const idText: string = params?.id !== undefined ? String(params.id) : "";
  const featureLabel: string =
    params?.feature !== undefined ? resolveEnFeatureShortName(params.feature) : "This feature";
  const listLabel: string =
    params?.targetList === "blocklist"
      ? "blocklist"
      : params?.targetList === "deleteMessage"
        ? "delete targets"
        : params?.targetList === "translate"
          ? "translate targets"
          : "whitelist";
  switch (code) {
    case "MISSING_INIT_DATA":
    case "MALFORMED_INIT_DATA":
    case "MISSING_HASH":
    case "MISSING_USER":
      return `Telegram WebApp initData verification failed (${code}). Direct peeking from an external browser is strictly denied, Zaako.`;
    case "INVALID_SIGNATURE":
      return `Telegram WebApp signature verification failed (${code}). Forging signatures won't work, Zaako.`;
    case "EXPIRED_AUTH_DATE":
      return `Telegram WebApp signature has expired (${code}). Reopen the panel from Telegram for a fresh signature, Zaako.`;
    case "FORBIDDEN_USER":
      return "Only the configured SuperAdmin user ID is allowed in this Mini App. Hands off, Zaako.";
    case "DIRECT_NAVIGATION_FORBIDDEN":
      return "Direct browser address bar navigation to protected image or SVG assets is forbidden.";
    case "CROSS_SITE_FORBIDDEN":
      return `Cross-site request to Telegram Mini App endpoint is forbidden (${code}), Zaako.`;
    case "PASSWORD_REQUIRED":
      return "Mini App access password is not verified yet. Enter your password to unlock the console, Zaako.";
    case "SESSION_EXPIRED":
      return "Your 45-minute Mini App session has expired or is invalid. Please re-enter the access password, Zaako.";
    case "PASSWORD_LOCKED":
      return `3 consecutive wrong tries! SuperAdmin ID is locked out for 30 minutes${params?.remainingMinutes !== undefined ? ` (~${params.remainingMinutes} min left)` : ""}, Zaako.`;
    case "INVALID_PASSWORD":
      return `Wrong access password${params?.remainingAttempts !== undefined ? `, ${params.remainingAttempts} attempt(s) left` : ""} (3 wrong tries locks you out for 30 minutes), Zaako!`;
    case "INVALID_TOTP_CODE":
      return params?.remainingAttempts !== undefined
        ? `Wrong 6-digit Google Authenticator code, ${params.remainingAttempts} attempt(s) left (3 wrong tries locks you out for 30 minutes), Zaako!`
        : "Invalid 6-digit TOTP code. Check the current code shown in Google Authenticator, Zaako!";
    case "TOTP_SETUP_EXPIRED":
      return "Pending authenticator QR setup expired or does not exist. Generate a new QR code first, Zaako.";
    case "TOTP_ENABLED":
      return "Google Authenticator has been enabled successfully, Zaako♡";
    case "TOTP_UPDATED":
      return "Google Authenticator has been updated successfully, Zaako♡";
    case "TOTP_DELETED":
      return "Google Authenticator deleted. Reverted to access password login, Zaako.";
    case "MOOD_SWITCHED":
      return params?.mood
        ? `Hmph, switched this Genius's mood to "${params.mood}" for you, Zaako♡`
        : "Hmph, switched the global mood for you, Zaako♡";
    case "MOOD_SWITCH_FAILED":
      return "Tsk, failed to switch mood. AI Worker or mood config isn't ready yet, Zaako♡";
    case "INVALID_CHAT_ID":
      return "Invalid group chat ID.";
    case "CHAT_NOT_FOUND":
      return "This group does not have /init enabled or does not exist.";
    case "INVALID_CHAT_FEATURE_PARAMS":
      return "Invalid request parameters: valid feature and boolean enabled are required.";
    case "CHAT_NOT_INITIALIZED":
      return "This group does not have /init enabled and is no longer in the managed list.";
    case "CHAT_INIT_ALREADY_ENABLED":
      return "This group already has /init enabled.";
    case "CHAT_INIT_DISABLED":
      return "Disabled /init master switch and removed this group from the managed list.";
    case "CHAT_INIT_DISABLED_TEARDOWN_FAILED":
      return "Disabled /init master switch, but some runtime state cleanup failed.";
    case "FEATURE_CONFIG_NOT_READY":
      return `${featureLabel} config is not ready${params?.configFile !== undefined ? ` (${params.configFile})` : ""}, cannot enable.`;
    case "FEATURE_ENABLED":
      return `Enabled ${featureLabel}.`;
    case "FEATURE_DISABLED":
      return `Disabled ${featureLabel}.`;
    case "ANTI_RAID_DISABLED_TEARDOWN_FAILED":
      return "Disabled join verification and anti-raid, but open verification windows and private mode were not cleaned up; check the logs and disable it again later.";
    case "PROXY_SEND_ENABLED":
      return "Set this group as the private chat proxy send target (/send).";
    case "PROXY_SEND_DISABLED":
      return "Stopped private chat proxy send for this group (/send finish).";
    case "INVALID_BATCH_KICK_PARAMS":
      return "Invalid request parameters: integer hours between 1 and 24 are required.";
    case "CHAT_NOT_SUPERGROUP":
      return "/batch_kick is only supported in supergroups, Zaako♡";
    case "CHAT_KIND_UNAVAILABLE":
      return "Could not verify with Telegram whether this chat is a supergroup; no members were kicked. Please retry later.";
    case "BATCH_KICK_RUNNING":
      return "A batch cleanup is still running in the background for this group; wait for the report first, Zaako♡";
    case "JOIN_LOG_UNAVAILABLE":
      return "Join logs are temporarily unavailable; no members were kicked. Please retry later.";
    case "BATCH_KICK_EMPTY":
      return `No new member join records in the last ${params?.hours ?? 1}h; nobody was kicked or added to blocklist♡`;
    case "BATCH_KICK_BUSY":
      return "Too many background tasks right now, try again later Zaako♡";
    case "BATCH_KICK_ACCEPTED":
      return `Hmph, accepted batch cleanup for the last ${params?.hours ?? 1}h (${params?.recordCount ?? 0} join records); the battle report will be posted in the group♡`;
    case "INVALID_IDENTITY_PARAMS":
      return "Invalid request parameters: non-zero safe integer id and boolean enabled are required.";
    case "INVALID_IDENTITY_ID":
      return "Clueless Zaako♡, invalid identity ID (must be a non-zero safe integer)!";
    case "INVALID_PERMISSION_PARAMS":
      return "Invalid request parameters: valid permission key and boolean value are required.";
    case "INVALID_PICKER_PARAMS":
      return "Invalid request parameters: valid targetList and subjectKind are required.";
    case "INVALID_PICKER_REQUEST_ID":
      return "Invalid request parameters: positive integer requestId is required.";
    case "SUPER_ADMIN_EXEMPT":
      return "Zaako♡, SuperAdmin always holds all top permissions and doesn't need to be in the whitelist!";
    case "BLOCKLIST_SUPER_ADMIN_FORBIDDEN":
      return "Clueless Zaako♡, trying to put the SuperAdmin into the blocklist? Keep dreaming!";
    case "IDENTITY_STORAGE_UNAVAILABLE":
      return "Tsk, identity policy storage is busy right now. Try again later, Zaako♡";
    case "IDENTITY_IN_BLOCKLIST":
      return `Clueless Zaako♡, ID ${idText} is locked in the blocklist right now! Unblock it first before adding to the whitelist!`;
    case "IDENTITY_IN_WHITELIST":
      return `Clueless Zaako♡, ID ${idText} is protected by the whitelist! Remove it from the whitelist first!`;
    case "WHITELIST_DUPLICATE":
      return `Clueless Zaako♡, ID ${idText} is already in the whitelist! No duplicate additions!`;
    case "WHITELIST_ADDED":
      return `Hmph, added ID ${idText} to the whitelist with default permissions for you, Zaako♡`;
    case "WHITELIST_REMOVED":
      return `Hmph, kicked ID ${idText} out of the whitelist for you, Zaako♡`;
    case "WHITELIST_NOT_FOUND":
      return `Zaako♡, ID ${idText} wasn't in the whitelist in the first place.`;
    case "WHITELIST_PERSIST_FAILED":
      return "Tsk, failed to persist whitelist change to disk. Check database write status, Zaako♡";
    case "BLOCKLIST_PERSIST_FAILED":
      return "Tsk, failed to persist or apply blocklist change. Check database write and group status, Zaako♡";
    case "BLOCKLIST_DUPLICATE": {
      const fanOutNote: string =
        params?.totalChats !== undefined && params.totalChats > 0
          ? ` (Re-applied the ban in ${params.affectedChats ?? 0}/${params.totalChats} managed group(s).)`
          : "";
      const persistNote: string =
        params?.persisted === false ? " (Note: disk persistence confirmation incomplete)" : "";
      return `Clueless Zaako♡, ID ${idText} is already in the blocklist! No duplicate additions!${fanOutNote}${persistNote}`;
    }
    case "BLOCKLIST_ADDED": {
      const fanOutNote: string =
        params?.totalChats !== undefined && params.totalChats > 0
          ? `, banned in ${params.affectedChats ?? 0}/${params.totalChats} managed group(s)`
          : "";
      const persistNote: string =
        params?.persisted === false ? " (Note: disk persistence confirmation incomplete)" : "";
      return `Hmph, locked ID ${idText} in the blocklist${fanOutNote}${persistNote}, Zaako♡`;
    }
    case "BLOCKLIST_REMOVED":
    case "BLOCKLIST_NOT_FOUND": {
      const fanOutNote: string =
        params?.totalChats !== undefined && params.totalChats > 0
          ? `, unbanned in ${params.affectedChats ?? 0}/${params.totalChats} managed group(s)`
          : "";
      const persistNote: string =
        params?.persisted === false ? " (Note: disk persistence confirmation incomplete)" : "";
      const base: string =
        code === "BLOCKLIST_REMOVED"
          ? `Hmph, released ID ${idText} from the blocklist`
          : `Zaako, ID ${idText} wasn't in the blocklist`;
      return `${base}${fanOutNote}${persistNote}♡`;
    }
    case "PERMISSION_UPDATED":
      return `Set ${params?.key ?? ""} for ID ${idText} to ${String(params?.value ?? true)}.`;
    case "PERMISSION_UNCHANGED":
      return `${params?.key ?? ""} for ID ${idText} was already ${String(params?.value ?? true)}.`;
    case "ALL_PERMISSIONS_ENABLED":
      return `Enabled all whitelist permissions for ID ${idText}.`;
    case "ALL_PERMISSIONS_UNCHANGED":
      return `All permissions for ID ${idText} were already enabled.`;
    case "PERMISSION_PERSIST_FAILED":
      return "Failed to persist permission changes to disk. Please check database write status.";
    case "PICKER_PREPARE_FAILED":
      return "Failed to prepare Telegram native picker button. Check savePreparedKeyboardButton support or add by numeric ID.";
    case "PICKER_IMPORT_ADDED": {
      const added: number = params?.addedCount ?? 0;
      const skipped: number = params?.skippedCount ?? 0;
      const dup: number = params?.duplicateCount ?? 0;
      const dupSuffix: string =
        dup > 0 ? `, ${dup} already in ${listLabel}` : "";
      return `Hmph, added ${added} identity(s) to the ${listLabel}${skipped > 0 ? ` (skipped ${skipped}${dupSuffix})` : ""}, Zaako♡`;
    }
    case "PICKER_IMPORT_DUPLICATE":
      return `Clueless Zaako♡, all ${params?.duplicateCount ?? 0} selected target(s) are already in the ${listLabel}!`;
    case "PICKER_IMPORT_EMPTY":
      return `Zaako♡, could not add the selected identity(s) to the ${listLabel} (skipped ${params?.skippedCount ?? 0}).`;
    case "GALLERY_IMAGE_ADDED":
      return `Hmph, stored image by SHA-256 for you: ${params?.fileName ?? ""}♡`;
    case "GALLERY_IMAGE_EXISTING":
      return `Clueless Zaako♡, an identical SHA-256 image already exists in the gallery: ${params?.fileName ?? ""}`;
    case "GALLERY_DIRECTORY_MISSING":
      return "Tsk, the configured gallery directory does not exist yet! Create it on the server first, Zaako♡";
    case "GALLERY_IMAGE_EMPTY":
      return "Clueless Zaako♡, the uploaded image payload is empty!";
    case "GALLERY_IMAGE_TOO_LARGE":
      return "Zaako♡, the image exceeds the 10 MiB size limit!";
    case "GALLERY_UNSUPPORTED_FORMAT":
      return "Clueless Zaako♡, only JPEG, PNG, or WebP images are supported!";
    case "GALLERY_INVALID_DIMENSIONS":
      return `Zaako♡, image dimensions (${params?.width ?? 0}×${params?.height ?? 0}) violate Telegram photo limits (width+height ≤ 10000 and aspect ratio ≤ 20)!`;
    case "GALLERY_UPLOAD_FAILED":
      return "Tsk, failed to parse image dimensions or write to the gallery directory, Zaako♡";
    case "GALLERY_UPLOAD_READ_FAILED":
      return "Failed to read the uploaded image request body.";
    case "GALLERY_IMAGE_DELETED":
      return `Hmph, deleted ${params?.fileName ?? ""} from the gallery for you, Zaako♡`;
    case "GALLERY_IMAGE_NOT_FOUND":
      return "Zaako♡, this image was already deleted or does not exist!";
    case "GALLERY_INVALID_FILE_NAME":
      return "Clueless Zaako♡, invalid image file name format!";
    case "GALLERY_DELETE_FAILED":
      return "Tsk, failed to delete the image from the gallery directory. Check disk permissions, Zaako♡";
    case "QA_ADDED":
      return "Hmph, saved this Q&A pair for you, Zaako♡";
    case "QA_UPDATED":
      return "Hmph, updated the answer for this question, Zaako♡";
    case "QA_REMOVED":
      return "Hmph, deleted that Q&A pair for you, Zaako♡";
    case "QA_NOT_FOUND":
      return "Zaako♡, that Q&A pair didn't exist or was already deleted.";
    case "QA_EMPTY_FIELDS":
      return "Clueless Zaako♡, both question and answer must be non-empty!";
    case "QA_QUESTION_TOO_LONG":
      return "Zaako♡, the question exceeds the 256-character limit!";
    case "QA_ANSWER_TOO_LONG":
      return "Zaako♡, the answer exceeds the 3840-character limit!";
    case "QA_COMMAND_IN_QUESTION":
      return "Clueless Zaako♡, clickable /commands are not allowed in the question!";
    case "QA_COMMAND_IN_ANSWER":
      return "Clueless Zaako♡, clickable /commands outside code blocks are not allowed in the answer!";
    case "QA_LIMIT_REACHED":
      return "Zaako♡, this group has reached the 15 Q&A pair limit! Delete some first!";
    case "QA_STORAGE_FAILED":
      return "Tsk, failed to persist Q&A changes to disk. Check database write status, Zaako♡";
    case "TARGET_REQUIRED":
      return "Clueless Zaako♡, enter a target numeric ID first!";
    case "TARGET_INVALID":
      return "Clueless Zaako♡, invalid target format! Enter a positive user ID or a -100... channel ID!";
    case "TARGET_NOT_IN_CHAT":
      return "Zaako♡, that user isn't even in this group, so they can't be added to the target list!";
    case "TARGET_SELF_FORBIDDEN":
      return "Clueless Zaako♡, trying to target this Genius herself? Keep dreaming!";
    case "TARGET_CURRENT_CHAT_FORBIDDEN":
      return "Clueless Zaako♡, you cannot target the current group itself!";
    case "DELETE_TARGET_SUPER_ADMIN_FORBIDDEN":
      return "Clueless Zaako♡, you cannot add the SuperAdmin to auto-delete targets!";
    case "DELETE_TARGET_MISSING_BOT_PERMISSION":
      return "Tsk, I don't have the 'Delete Messages' admin permission in this group yet! Grant it first, Zaako♡";
    case "DELETE_TARGET_ALREADY_EXISTS":
      return "Zaako♡, this target is already in the auto-delete list!";
    case "DELETE_TARGET_LIMIT_REACHED":
      return "Zaako♡, this group has reached the 15 auto-delete target limit!";
    case "DELETE_TARGET_ADDED":
      return "Hmph, added this target to the auto-delete list for you, Zaako♡";
    case "DELETE_TARGET_REMOVED":
      return "Hmph, removed this target from the auto-delete list, Zaako♡";
    case "DELETE_TARGET_NOT_FOUND":
      return "Zaako♡, that target wasn't in the auto-delete list.";
    case "TRANSLATE_CAPABILITY_UNAVAILABLE":
      return "Tsk, translation capability is not ready. Check agent.json first, Zaako♡";
    case "TRANSLATE_FEATURE_DISABLED":
      return "Clueless Zaako♡, turn on the 'Auto Translation (/translate)' switch for this group first!";
    case "TRANSLATE_LANGUAGE_INVALID":
      return "Clueless Zaako♡, the selected translation language is not supported!";
    case "TRANSLATE_TARGET_LIMIT_REACHED":
      return "Zaako♡, this group has reached the 5 auto-translate target limit!";
    case "TRANSLATE_TARGET_ALREADY_EXISTS":
      return "Zaako♡, this target is already being translated into that language!";
    case "TRANSLATE_TARGET_ADDED":
      return "Hmph, added this target to the auto-translate list for you, Zaako♡";
    case "TRANSLATE_TARGET_UPDATED":
      return "Hmph, updated the target language for this auto-translate member, Zaako♡";
    case "TRANSLATE_TARGET_REMOVED":
      return "Hmph, stopped auto-translating this target, Zaako♡";
    case "TRANSLATE_TARGET_NOT_FOUND":
      return "Zaako♡, that target wasn't in the auto-translate list.";
    case "INVALID_CHAT_TARGETS_PARAMS":
      return "Clueless Zaako♡, invalid target management request parameters!";
    default:
      return (
        formatEnAdBlacklistServerNotice(code, params) ??
        formatEnConfigServerNotice(code, params) ??
        code
      );
  }
}
