/**
 * 拼进机器人对外文案的文本清洗与排版纯函数：单行空白折叠、双向控制符剥除、
 * 可点击命令中和、字形簇切分、子句截断以及 Telegram 姓名拼接。
 *
 * 消费方跨 AI 流水线（workers/aiChat/ai/imageDescription.ts 等）、命令回执
 * （users/userLabel.ts）与消息转录（auto/message/facts.ts）。
 */

import {
  BIDI_CONTROL_PATTERN,
  BIDI_CONTROL_TEST_PATTERN,
  INLINE_WHITESPACE_PATTERN,
  LEADING_AT_SIGNS_PATTERN,
  TRUNCATION_ELLIPSIS,
} from "../consts/text";
import { neutralizeRenderableCommands } from "./renderableCommand";

/**
 * 零正则扫描判断文本是否需要单行空白折叠（字符类与 `INLINE_SANITIZE_REQUIRED_PATTERN` 全 BMP 严格等价）。
 * 覆盖首尾空格、连续空格、ASCII 控制空白 `0x09..0x0d`、NEL (`0x85`)、NBSP (`0xa0`)、
 * Ogham (`0x1680`)、Unicode 空格段 (`0x2000..0x200a`/`0x2028`/`0x2029`/`0x202f`/`0x205f`)、
 * 全角空格 (`0x3000`) 与 BOM (`0xfeff`)。
 * @param raw 原始文本。
 * @returns 需要折叠或裁剪空白时返回 `true`，已是规范单行文本时返回 `false`。
 */
function needsInlineSanitize(raw: string): boolean {
  const length: number = raw.length;
  if (length === 0) return false;
  if (raw.charCodeAt(0) === 0x20 || raw.charCodeAt(length - 1) === 0x20) return true;
  let prevSpace: boolean = false;
  for (let index: number = 0; index < length; index += 1) {
    const code: number = raw.charCodeAt(index);
    if (code === 0x20) {
      if (prevSpace) return true;
      prevSpace = true;
      continue;
    }
    prevSpace = false;
    if (code > 0x20 && code < 0x85) continue;
    if (
      (code >= 0x09 && code <= 0x0d) ||
      code === 0x85 ||
      code === 0xa0 ||
      code === 0xfeff ||
      code === 0x3000 ||
      code === 0x1680 ||
      (code >= 0x2000 && code <= 0x205f && (
        code <= 0x200a ||
        code === 0x2028 ||
        code === 0x2029 ||
        code === 0x202f ||
        code === 0x205f
      ))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 把要写进转录的文本压成单行：所有空白串（含换行）折叠为一个空格。
 * 转录按「一行 = 一条消息」拼装，折叠换行后一条消息只占一行；广告判定的提示词
 * （formatAdBundleText 按序号逐行拼装）依同一契约。
 *
 * 未命中空白折叠条件（与 `INLINE_SANITIZE_REQUIRED_PATTERN` 等价）的规范输入原样返回；
 * 命中时折叠空白并去掉首尾空白。本函数在每条进滚动记忆的消息上调用多次（见 workers/aiChat/bufferedMessage.ts）。
 * @param raw 原始文本。
 * @returns 压成单行后的文本。
 */
export function sanitizeInline(raw: string): string {
  if (!needsInlineSanitize(raw)) return raw;
  return raw.replace(INLINE_WHITESPACE_PATTERN, " ").trim();
}

/**
 * 显示名清洗：剥掉双向控制符、中和可点击命令，再压成单行。
 *
 * 昵称由用户设置，会被拼进机器人撰写的句子，并作为 text_link 的锚文本
 * （见 commands/cjkAction.ts）。所有拼进机器人文案的昵称、频道名、群标题都经由这一入口
 * 统一处理：先用非全局规则 `BIDI_CONTROL_TEST_PATTERN` 检测，命中时以 `BIDI_CONTROL_PATTERN`
 * 剥掉双向控制符，再由 `neutralizeRenderableCommands` 中和形如命令的片段。
 *
 * 空白折叠的规则与 sanitizeInline 共用。
 * @param raw 原始显示名文本。
 * @returns 清洗后的单行显示名。
 */
export function sanitizeDisplayName(raw: string): string {
  const withoutBidi: string = BIDI_CONTROL_TEST_PATTERN.test(raw)
    ? raw.replace(BIDI_CONTROL_PATTERN, "")
    : raw;
  return sanitizeInline(neutralizeRenderableCommands(withoutBidi));
}

/**
 * 去掉用户名前导的 `@`，供转录行、回复标注、逐字缓存条目与 Mini App 名单身份归一共用同一份规则。
 *
 * Telegram 的 username 字段本身不含 `@`，剥离针对用户手打进来的 @名字与从 mention
 * 实体里切出来的片段。先看首码元，只有带 `@` 时才走正则。这条判定落在每条进滚动记忆的
 * 群消息（workers/aiChat/bufferedMessage.ts）、每次转录渲染的名册与回复标注
 * （workers/aiChat/ai/utils/chatTranscript.ts）以及 Mini App 名单检索与元数据同步
 * （mini-app-api-server/view/identities/page.ts、mini-app-api-server/view/identities/metadata.ts）上。
 *
 * 空串的 `charCodeAt(0)` 是 NaN，比较为假，原样返回。
 * @param username 待处理的用户名字符串。
 * @returns 剥离前导 `@` 后的用户名。
 */
export function stripLeadingAtSigns(username: string): string {
  return username.charCodeAt(0) === 0x40
    ? username.replace(LEADING_AT_SIGNS_PATTERN, "")
    : username;
}

/**
 * 把 Telegram 的 `first_name` / `last_name` 拼成一个展示名；两段都缺时返回空串。
 *
 * 缺席与空串均视为无该段，两段俱在时以单个空格连接；首尾空白由调用方按需 `trim`。
 * @param firstName Telegram 名字字段。
 * @param lastName Telegram 姓氏字段。
 * @returns 拼接后的展示名；两段均为空或缺省时返回空串。
 */
export function joinPersonName(
  firstName: string | undefined,
  lastName: string | undefined
): string {
  if (firstName) return lastName ? `${firstName} ${lastName}` : firstName;
  return lastName ?? "";
}

/** 字形簇 Segmenter：模块加载时构造一次，各线程复用自己加载的那份。 */
const GRAPHEME_SEGMENTER: Intl.Segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * 按 Unicode 扩展字形簇切分。
 * @param text 待切分的文本。
 * @returns 字形簇字符串数组。
 */
export function splitGraphemes(text: string): string[] {
  return Array.from(GRAPHEME_SEGMENTER.segment(text), (segment: Intl.SegmentData): string => segment.segment);
}

/**
 * 把文本截断到 maxChars 个 UTF-16 码元以内。slice 恰好切在代理对中间（emoji 等）时，
 * 去掉孤立的高位代理。
 * @param text 待截断的文本。
 * @param maxChars 最大 UTF-16 码元数。
 * @returns 截断后的文本。
 */
export function truncateInline(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let truncated: string = text.slice(0, maxChars);
  const lastCode: number = truncated.charCodeAt(truncated.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    truncated = truncated.slice(0, -1);
  }
  return truncated;
}

/**
 * 超过 maxChars 个 UTF-16 码元时截断并补上 mark，结果总长不超过 maxChars；截断点规则同
 * truncateInline。未超出时原样返回。
 * @param text 待截断的文本。
 * @param maxChars 包含省略号在内的最大 UTF-16 码元数。
 * @param mark 追加在截断末尾的标记串。
 * @returns 截断并补标记后的文本，或未超限时的原文。
 */
export function truncateWithEllipsis(text: string, maxChars: number, mark: string = TRUNCATION_ELLIPSIS): string {
  if (text.length <= maxChars) return text;
  return truncateInline(text, maxChars - mark.length) + mark;
}

/**
 * 句末标点的 UTF-16 码元判定；取值集合与 test/libs/text.test.ts 的对拍用例一致。
 * @param code UTF-16 码元值。
 * @returns 属于句末标点时返回 `true`。
 */
function isSentenceEndCode(code: number): boolean {
  return code === 0x3002 || code === 0xff01 || code === 0xff1f ||
    code === 0x2026 || code === 0xff5e || code === 0x2661;
}

/**
 * 子句分隔符的 UTF-16 码元判定；语义同 isSentenceEndCode。
 * @param code UTF-16 码元值。
 * @returns 属于子句分隔符时返回 `true`。
 */
function isClauseBreakCode(code: number): boolean {
  return code === 0xff0c || code === 0x3001 || code === 0xff1b || code === 0xff1a;
}

/**
 * 截断到 maxChars 以内，尽量收在子句边界上；用于模型生成的描述与简介。
 * 规则：先硬切到 maxChars；若切点内能找到句末标点（isSentenceEndCode），收到
 * 最后一个句末标点为止（含标点）；否则找最后一个子句分隔符（isClauseBreakCode），
 * 收到它之前（丢掉悬空的分隔符）。边界位置不足上限一半时放弃找边界，退回硬切。
 * @param text 待截断的文本。
 * @param maxChars 最大 UTF-16 码元数。
 * @returns 收在子句边界或硬切后的文本。
 */
export function truncateAtClauseBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const hardCut: string = truncateInline(text, maxChars);
  const minKeep: number = Math.floor(maxChars / 2);

  let lastSentenceEnd: number = -1;
  let lastClauseBreak: number = -1;
  for (let i: number = 0; i < hardCut.length; i++) {
    // 按码元比对；取值集合由 isSentenceEndCode / isClauseBreakCode 表达，
    // 逐个标点的对拍用例在 test/libs/text.test.ts。
    const code: number = hardCut.charCodeAt(i);
    if (isSentenceEndCode(code)) lastSentenceEnd = i;
    else if (isClauseBreakCode(code)) lastClauseBreak = i;
  }
  // 两个 -1 哨兵值都显式判断是否找到过：minKeep<=0（maxChars<=1）时，
  // 未找到的 -1 也满足 `+1 >= minKeep`。
  if (lastSentenceEnd >= 0 && lastSentenceEnd + 1 >= minKeep) return hardCut.slice(0, lastSentenceEnd + 1);
  if (lastClauseBreak >= 0 && lastClauseBreak >= minKeep) return hardCut.slice(0, lastClauseBreak);
  return hardCut;
}

/**
 * 媒体转录行：描述或占位标签在前，媒体自带的 caption 以一个空格接在后面；
 * caption 为空串时直接返回标签本身。主线程的回复引用与兜底占位、AI Worker 的
 * 媒体转录共用这一处拼法。
 * @param tag 媒体描述或占位标签。
 * @param caption 媒体附带的说明文字。
 * @returns 拼接后的媒体转录文本。
 */
export function composeMediaText(tag: string, caption: string): string {
  return caption ? `${tag} ${caption}` : tag;
}
