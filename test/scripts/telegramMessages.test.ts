/** 群聊 Telegram 提示统一延迟删除边界与豁免登记门禁测试。 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectTelegramMessageProblems } from "../../scripts/conventions/telegramMessages";

const temporaryRoots: string[] = [];

afterEach((): void => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * 门禁无条件读取的最小文件集：gag / qa 边界文件、头像队列与验证提醒；
 * 其余目录必须存在但可以为空。
 */
const BASELINE_FILES: Readonly<Record<string, string>> = {
  "commands/gag.ts": "",
  "commands/gag/notices.ts": "",
  "commands/qa/notices.ts": "",
  "copy/avatarQueue.ts": "",
  "workers/aiChat/ai/tools/replyToolset/messageState.ts": "export async function sendDirectMessage(): Promise<void> {}\n",
  "workers/antiRaid/lockdownApi.ts": "export function beginLockdownAnnouncement(): void {}\n",
  "workers/antiRaid/verificationReminders.ts": "function attemptReminderDelivery(): void {}\n",
  "auto/message/qaDirectAnswer.ts": "export function sendQaDirectAnswer(): void {}\n",
  "auto/message/proxySend.ts": "export function handlePrivateProxySend(): void {}\n",
  "auto/message/proxyTts.ts": "function sendProxyTtsNotice(): void {}\n",
  "auto/message/proactive.ts": "function replyToBathTrigger(): void {}\n",
  "mini-app-api-server/handlers/auth.ts": "export function handlePostAuthLoginRoute(): void {}\n",
};

/** 在临时仓库根下写入 packages/ 夹具（覆盖同名基线文件，null 表示删去该基线文件）后跑一遍门禁。 */
async function problemsFor(files: Readonly<Record<string, string | null>>): Promise<readonly string[]> {
  const root: string = mkdtempSync(join(tmpdir(), "copy-ninjia-telegram-messages-"));
  temporaryRoots.push(root);
  const sourceRoot: string = join(root, "packages");
  const commandsRoot: string = join(sourceRoot, "commands");
  for (const directory of [
    join(commandsRoot, "luckChallenge"),
    join(sourceRoot, "antiRaid"),
    join(sourceRoot, "auto"),
    join(sourceRoot, "cron"),
    join(sourceRoot, "mini-app-api-server"),
  ]) mkdirSync(directory, { recursive: true });
  for (const [relativePath, text] of Object.entries({ ...BASELINE_FILES, ...files })) {
    if (text === null) continue;
    await Bun.write(join(sourceRoot, relativePath), text);
  }
  return collectTelegramMessageProblems({
    projectRoot: root,
    sourceRoot,
    commandsRoot,
  });
}

const COMMAND_TEXT_PROBLEM: string = "command text must use sendCommandMessage so group prompts are deleted";
const GAG_BYPASS_PROBLEM: string =
  "only the state-owned gag notices and the /qa set form boundary may bypass sendCommandMessage";

describe("Telegram 提示留存门禁的边界豁免", () => {
  test("最小合规夹具不报问题", async (): Promise<void> => {
    expect(await problemsFor({})).toEqual([]);
  });

  test("每个命名边界内的发送与带话题的长期保留内容都不报问题", async (): Promise<void> => {
    expect(await problemsFor({
      "commands/gag.ts": 'import { sendMessage } from "../infra/telegram";\n' +
        "export async function gag(): Promise<void> {\n" +
        '  const publicNoticeMessageId = await sendMessage({ chatId: 1, text: "notice" });\n' +
        "  void publicNoticeMessageId;\n}\n",
      "commands/gag/notices.ts": 'import { sendEphemeralMessage } from "../../infra/telegram";\n' +
        "export function sendGagSpeakNotice(): unknown { return sendEphemeralMessage({ chatId: 1 }); }\n",
      "commands/qa/notices.ts": 'import { sendMessage } from "../../infra/telegram";\n' +
        "export function sendQaForm(): unknown { return sendMessage({ chatId: 1 }); }\n",
      "commands/wed/messages.ts": "export function sendWedResult(): unknown { return bot.api.sendPhoto(1, image); }\n",
      "commands/hImage/draw.ts":
        "export function sendHImageResult(): unknown { return sendPhotoWithResult({ chatId: 1 }); }\n",
      "commands/pin.ts": 'import { sendCommandMessage } from "../infra/telegram";\n' +
        'sendCommandMessage({ chatId: 1, text: "kept", preserveInGroup: true, messageThreadId: 2 });\n' +
        'sendCommandMessage({ chatId: 1, text: "cleaned", preserveInGroup: false });\n',
      "copy/echo.ts": "export function sendEchoPayload(): unknown { return copyMessage({ chatId: 1, caption: text }); }\n",
      "cron/delivery.ts": "export function deliverCronAction(): unknown { return bot.api.sendMessage(1, \"hi\"); }\n",
      "auto/message/qaDirectAnswer.ts": 'import { sendMessage } from "../../infra/telegram";\n' +
        "export function sendQaDirectAnswer(): unknown { return sendMessage({ chatId: 1 }); }\n",
      "workers/antiRaid/lockdownApi.ts": 'import { sendMessage } from "../../infra/telegram";\n' +
        "export function beginLockdownAnnouncement(): unknown { return sendMessage({ chatId: 1 }); }\n",
      "mini-app-api-server/handlers/auth.ts": 'import { sendMessage } from "../../infra/telegram";\n' +
        "export function handlePostAuthLoginRoute(): unknown { return sendMessage({ chatId: 1 }); }\n",
    })).toEqual([]);
  });

  test("gag 与 /qa 边界文件里边界之外的直接发送逐处报出，边界函数内的闭包不继承豁免", async (): Promise<void> => {
    expect(await problemsFor({
      "commands/gag.ts": 'import { sendMessage } from "../infra/telegram";\n' +
        "export async function gag(): Promise<void> {\n" +
        '  const receiptMessageId = await sendMessage({ chatId: 1, text: "receipt" });\n' +
        "  void receiptMessageId;\n}\n",
      "commands/gag/notices.ts": 'import { sendEphemeralMessage } from "../../infra/telegram";\n' +
        "export function sendGagReleaseNotice(): unknown {\n" +
        "  return sendEphemeralMessage({ chatId: 1 });\n}\n",
      "commands/qa/notices.ts": 'import { sendMessage } from "../../infra/telegram";\n' +
        "export function sendQaForm(): () => unknown {\n" +
        "  return (): unknown => sendMessage({ chatId: 1 });\n}\n",
    })).toEqual([
      `packages/commands/gag.ts:3 ${GAG_BYPASS_PROBLEM}`,
      `packages/commands/gag/notices.ts:3 ${GAG_BYPASS_PROBLEM}`,
      `packages/commands/qa/notices.ts:3 ${GAG_BYPASS_PROBLEM}`,
    ]);
  });

  test("gag 与 /qa 边界文件以别名导入 sendMessage/sendEphemeralMessage 时按边界校验调用点，且封堵括号与伪装导入绕过", async (): Promise<void> => {
    // 别名在合法边界内调用放行。
    expect(await problemsFor({
      "commands/gag.ts": 'import { sendMessage as send } from "../infra/telegram";\n' +
        "export async function gag(): Promise<void> {\n" +
        '  const publicNoticeMessageId = await send({ chatId: 1, text: "notice" });\n' +
        "  void publicNoticeMessageId;\n}\n",
      "commands/gag/notices.ts": 'import { sendEphemeralMessage as notify } from "../../infra/telegram";\n' +
        "export function sendGagSpeakNotice(): unknown { return notify({ chatId: 1 }); }\n",
      "commands/qa/notices.ts": 'import { sendMessage as postForm } from "../../infra/telegram";\n' +
        "export function sendQaForm(): unknown { return postForm({ chatId: 1 }); }\n",
    })).toEqual([]);

    // 别名、括号包裹与类型断言包裹在边界外调用均按旁路报错；sendMessageWithResult 改名为 sendMessage 按普通命令文本报错。
    expect([...await problemsFor({
      "commands/gag.ts": 'import { sendMessage as send, sendMessageWithResult as sendMessage } from "../infra/telegram";\n' +
        "export async function gag(): Promise<void> {\n" +
        '  const receiptMessageId = await send({ chatId: 1, text: "receipt" });\n' +
        '  await (send)({ chatId: 1, text: "paren" });\n' +
        "  void receiptMessageId;\n}\n",
      "commands/gag/notices.ts": 'import { sendEphemeralMessage as notify } from "../../infra/telegram";\n' +
        "export function sendGagReleaseNotice(): unknown {\n" +
        "  return (notify as typeof notify)({ chatId: 1 });\n}\n",
      "commands/qa/notices.ts": 'import { sendMessage } from "../../infra/telegram";\n' +
        "export function sendQaExtra(): unknown {\n" +
        "  return (sendMessage)({ chatId: 1 });\n}\n",
    })].sort()).toEqual([
      `packages/commands/gag.ts:1 ${COMMAND_TEXT_PROBLEM}`,
      `packages/commands/gag.ts:3 ${GAG_BYPASS_PROBLEM}`,
      `packages/commands/gag.ts:4 ${GAG_BYPASS_PROBLEM}`,
      `packages/commands/gag/notices.ts:3 ${GAG_BYPASS_PROBLEM}`,
      `packages/commands/qa/notices.ts:3 ${GAG_BYPASS_PROBLEM}`,
    ]);
  });

  test("纯类型导入（clause 级与 specifier 级）不触发命令文本、状态消息或别名调用误报", async (): Promise<void> => {
    expect(await problemsFor({
      "commands/typeOnly.ts": 'import type { sendMessage, sendEphemeralMessage, sendMessageWithResult } from "../infra/telegram";\n' +
        'import { type sendMessage as SendFn, type sendEphemeralMessage as EphemeralFn, type sendMessageWithResult as ResultFn, type sendPhotoWithResult as localPhoto } from "../infra/telegram";\n' +
        "export type Refs = [typeof sendMessage, typeof sendEphemeralMessage, typeof sendMessageWithResult, typeof SendFn, typeof EphemeralFn, typeof ResultFn];\n" +
        "function localPhoto(): void {}\n" +
        "export function useLocal(): void { localPhoto(); }\n",
      "commands/gag.ts": 'import type { sendMessage as aliasedType, sendMessageWithResult } from "../infra/telegram";\n' +
        'import { type sendEphemeralMessage as ephemeralType } from "../infra/telegram";\n' +
        "export type GagTypes = [typeof aliasedType, typeof sendMessageWithResult, typeof ephemeralType];\n" +
        "function aliasedType(): void {}\n" +
        "export function other(): void { aliasedType(); }\n",
      "commands/wed/messages.ts": 'import type { sendCommandMessage } from "../../infra/telegram";\n' +
        'import { type sendCommandMessage as CmdSend } from "../../infra/telegram";\n' +
        "export type WedTypes = [typeof sendCommandMessage, typeof CmdSend];\n",
      "commands/luckChallenge/inline.ts": 'import type { sendCommandMessage, sendCommandPhoto } from "../../infra/telegram";\n' +
        'import { type sendCommandMessage as A, type sendCommandPhoto as B } from "../../infra/telegram";\n' +
        "export type LuckTypes = [typeof sendCommandMessage, typeof sendCommandPhoto, typeof A, typeof B];\n",
      "copy/avatarQueue.ts": 'import type { sendEphemeralMessage, sendMessageWithResult } from "../infra/telegram";\n' +
        'import { type sendMessage } from "../infra/telegram";\n' +
        "export type QueueTypes = [typeof sendEphemeralMessage, typeof sendMessageWithResult, typeof sendMessage];\n",
      "antiRaid/typeOnly.ts": 'import type { sendMessage as directAlias } from "../infra/telegram";\n' +
        "export type DirectRef = typeof directAlias;\n" +
        "function directAlias(): void {}\n" +
        "export function notifyLocal(): void { directAlias(); }\n",
    })).toEqual([]);
  });

  test("头像队列与命令目录一样只能经 sendCommandMessage 发文本", async (): Promise<void> => {
    expect(await problemsFor({
      "copy/avatarQueue.ts": 'import { sendEphemeralMessage } from "../infra/telegram";\n',
    })).toEqual([`packages/copy/avatarQueue.ts:1 ${COMMAND_TEXT_PROBLEM}`]);
  });
});

describe("Telegram 提示留存门禁的命名边界函数", () => {
  test("/wed 结果图只能由 sendWedResult 发送，且消息文件不得引入固定延迟清理", async (): Promise<void> => {
    expect(await problemsFor({
      "commands/wed/messages.ts": 'import { sendCommandMessage as reply } from "../../infra/telegram";\n' +
        "export function sendWedResult(): unknown { return bot.api.sendPhoto(1, image); }\n" +
        "export function resendWedResult(): unknown { return bot.api.sendPhoto(1, image); }\n",
    })).toEqual([
      "packages/commands/wed/messages.ts: /wed state-owned photos must not use fixed-delay command cleanup",
      "packages/commands/wed/messages.ts: state-owned command photos must use sendWedResult",
    ]);
  });

  test("/h_image 结果图在 draw.ts 里也只能由 sendHImageResult 发送（含别名与括号调用绕过）", async (): Promise<void> => {
    expect(await problemsFor({
      "commands/hImage/draw.ts":
        'import { sendPhotoWithResult as pushPhoto } from "../../infra/telegram";\n' +
        "export function sendHImageResult(): unknown { return pushPhoto({ chatId: 1 }); }\n",
    })).toEqual([]);

    expect([...await problemsFor({
      "commands/hImage/draw.ts":
        'import { sendPhotoWithResult as pushPhoto } from "../../infra/telegram";\n' +
        "export function sendHImageResult(): unknown { return sendPhotoWithResult({ chatId: 1 }); }\n" +
        "export function retryHImage(): unknown { return (pushPhoto)({ chatId: 1 }); }\n",
      "commands/otherPhoto.ts":
        'import { sendPhotoWithResult as sendImg } from "../infra/telegram";\n' +
        "export function leakPhoto(): unknown { return sendImg({ chatId: 1 }); }\n",
    })].sort()).toEqual([
      "packages/commands/hImage/draw.ts: long-lived command photos must use sendHImageResult",
      "packages/commands/otherPhoto.ts: long-lived command photos must use sendHImageResult",
    ]);
  });

  test("替换图注的复制在 echo.ts 里也只能由 sendEchoPayload 发出", async (): Promise<void> => {
    expect(await problemsFor({
      "copy/echo.ts":
        "export function sendEchoPayload(): unknown { return copyMessage({ chatId: 1, caption: text }); }\n" +
        "export function forwardWithCaption(): unknown { return copyMessage({ chatId: 1, caption: text }); }\n",
    })).toEqual([
      "packages/copy/echo.ts: copies with a replaced caption must go through sendEchoPayload",
    ]);
  });

  test("Worker/群提示直发边界文件里的其它函数仍须走主线程临时消息边界", async (): Promise<void> => {
    expect(await problemsFor({
      "auto/message/proactive.ts": 'import { sendMessage } from "../../infra/telegram";\n' +
        "export function replyToBathTrigger(): unknown { return sendMessage({ chatId: 1 }); }\n" +
        "export function replyToOtherTrigger(): unknown { return sendMessage({ chatId: 1 }); }\n",
      "antiRaid/notice.ts": 'import { sendMessage } from "../infra/telegram";\n' +
        "export function announce(): unknown { return sendMessage({ chatId: 1 }); }\n",
      "mini-app-api-server/handlers/auth.ts": 'import { sendMessage } from "../../infra/telegram";\n' +
        "export function handlePostAuthLoginRoute(): unknown { return sendMessage({ chatId: 1 }); }\n" +
        "export function handleOtherAuthRoute(): unknown { return sendMessage({ chatId: 1 }); }\n",
    })).toEqual([
      "packages/antiRaid/notice.ts: ordinary Worker/group notices must use the main-thread temporary-message boundary",
      "packages/auto/message/proactive.ts: ordinary Worker/group notices must use the main-thread temporary-message boundary",
      "packages/mini-app-api-server/handlers/auth.ts: ordinary Worker/group notices must use the main-thread temporary-message boundary",
    ]);
  });

  test("cron 目录里以裸函数调用发送同样要经 delivery.ts", async (): Promise<void> => {
    expect(await problemsFor({
      "cron/schedule.ts": 'export function remind(): unknown { return sendCommandMessage({ chatId: 1, text: "hi" }); }\n',
    })).toEqual(["packages/cron/schedule.ts: cron messages must be sent through cron/delivery.ts"]);
  });

  test("命令目录与头像队列禁止引入 sendMessageWithResult 及成员调用 sendMessage", async (): Promise<void> => {
    expect([...await problemsFor({
      "commands/badImport.ts": 'import { sendMessageWithResult } from "../infra/telegram";\nvoid sendMessageWithResult;\n',
      "commands/gag.ts": 'import { sendMessageWithResult } from "../infra/telegram";\nvoid sendMessageWithResult;\n',
      "commands/botCall.ts": "export function f(bot: { api: { sendMessage: (c: number, t: string) => void } }): void { bot.api.sendMessage(1, \"x\"); }\n",
      "commands/ctxCall.ts": "export function g(ctx: { api: { sendMessage: (c: number, t: string) => void } }): void { ctx.api.sendMessage(1, \"x\"); }\n",
      "copy/avatarQueue.ts": 'import { sendMessageWithResult } from "../infra/telegram";\nexport function q(ctx: { api: { sendMessage: (c: number, t: string) => void } }): void { void sendMessageWithResult; ctx.api.sendMessage(1, "x"); }\n',
    })].sort()).toEqual([
      `packages/commands/badImport.ts:1 ${COMMAND_TEXT_PROBLEM}`,
      `packages/commands/botCall.ts:1 ${COMMAND_TEXT_PROBLEM}`,
      `packages/commands/ctxCall.ts:1 ${COMMAND_TEXT_PROBLEM}`,
      `packages/commands/gag.ts:1 ${COMMAND_TEXT_PROBLEM}`,
      `packages/copy/avatarQueue.ts:1 ${COMMAND_TEXT_PROBLEM}`,
      `packages/copy/avatarQueue.ts:2 ${COMMAND_TEXT_PROBLEM}`,
    ]);
  });

  test("directBoundaries 登记的文件或边界函数不存在时必须报错（防陈旧豁免）", async (): Promise<void> => {
    expect(await problemsFor({
      "auto/message/proxyTts.ts": null,
    })).toEqual([
      expect.stringContaining("auto/message/proxyTts.ts"),
    ]);
    expect(await problemsFor({
      "auto/message/proxyTts.ts": "function renamedHelper(): void {}\n",
    })).toEqual([
      expect.stringContaining("sendProxyTtsNotice"),
    ]);
  });
});
