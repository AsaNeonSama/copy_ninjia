/** 回复文本过滤的完整键帽表情序列。 */
export const KEYCAP_SEQUENCE: Readonly<RegExp> = /[0-9#*]️?⃣/gu;

/** 回复文本表情序列中的修饰符、变体选择符与连接符字符集。 */
export const EMOJI_ATTACHMENT: string = "\\p{Emoji_Modifier}\\uFE0F\\u200D";

/** 回复文本区域指示符字符集，用于识别旗帜序列。 */
export const REGIONAL_INDICATOR: string = "\\p{Regional_Indicator}";

/**
 * 匹配整段被单个 Markdown 代码块围栏包裹的回复文本（无 `g`/`y` 标志，无状态），
 * 仅剥离单个 ASCII 语言标记行并捕获正文，所属模块：`workers/aiChat/ai/utils/replyText.ts`。
 */
export const REPLY_CODE_FENCE_PATTERN: Readonly<RegExp> =
  /^```(?:[\w+#.-]*[ \t]*\r?\n)?([\s\S]*?)\r?\n?```$/;
