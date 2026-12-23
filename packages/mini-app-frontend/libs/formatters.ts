import {
  MINI_APP_BIDI_CONTROL_CHARS_PATTERN,
} from "../consts/miniApp/auth";
import type {
  MiniAppCapabilityDetailItem,
  MiniAppCapabilityStatus,
} from "../types/miniApp/status";
import type { MiniAppLanguage } from "../types/miniApp/ui";

/**
 * 零正则扫描判断文本是否包含 Unicode 双向文本控制字符（与 `MINI_APP_BIDI_CONTROL_CHARS_PATTERN` 全 BMP 严格等价）。
 *
 * @param raw 原始文本
 * @returns 存在双向控制字符时返回 `true`
 */
function hasBidiControlChar(raw: string): boolean {
  for (let index: number = 0; index < raw.length; index += 1) {
    const code: number = raw.charCodeAt(index);
    if (code < 0x061c || code > 0x2069) continue;
    if (
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 剔除昵称或用户名中的 Unicode 双向文本控制字符（RLO/LRO/PDF 等）；先按码元预检，不含双向控制字符时原样返回。
 *
 * @param raw 原始文本
 * @returns 剥离双向控制字符后的安全展示文本
 */
export function sanitizeBidiText(raw: string): string {
  if (!hasBidiControlChar(raw)) return raw;
  return raw.replace(MINI_APP_BIDI_CONTROL_CHARS_PATTERN, "");
}

/**
 * 按 UTF-16 码元上限安全截断字符串，绝不在合法代理对中间切开（避免孤立高代理导致 `encodeURIComponent` 抛出 `URIError`）。
 *
 * @param raw 原始文本
 * @param maxCodeUnits 允许的最大 UTF-16 码元长度
 * @returns 长度不超过 `maxCodeUnits` 且不拆断代理对的前缀子串
 */
export function sliceUtf16Safe(raw: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0) return "";
  if (raw.length <= maxCodeUnits) return raw;
  let end: number = maxCodeUnits;
  const lastCode: number = raw.charCodeAt(end - 1);
  if (
    lastCode >= 0xd800 &&
    lastCode <= 0xdbff &&
    (raw.charCodeAt(end) & 0xfc00) === 0xdc00
  ) {
    end -= 1;
  }
  return raw.slice(0, end);
}

/**
 * 剥离双向控制字符并去除首尾空白后，按完整 Unicode 码点截断过长文本并追加省略号（不拆断 UTF-16 代理对）。
 *
 * @param raw 原始文本
 * @param maxChars 最大保留字符数（默认 `20`）
 * @returns 截断后的安全展示文本
 */
export function truncateDisplayText(raw: string, maxChars: number = 20): string {
  const clean: string = sanitizeBidiText(raw).trim();
  if (clean.length <= maxChars) return clean;
  const limit: number = Math.max(1, maxChars);
  let points: number = 0;
  let index: number = 0;
  let cut: number = 0;
  while (index < clean.length) {
    const code: number = clean.charCodeAt(index);
    // 高代理后紧跟低代理时按一个码点前进两位；孤立代理按一个码点计。
    index += code >= 0xd800 && code <= 0xdbff && index + 1 < clean.length &&
      (clean.charCodeAt(index + 1) & 0xfc00) === 0xdc00 ? 2 : 1;
    points++;
    if (points === limit) cut = index;
    if (points > maxChars && points >= limit) return `${clean.slice(0, cut)}…`;
  }
  return clean;
}

/**
 * 构造以秒级 Unix 时间戳命名的图库图片下载文件名（保留原文件扩展名，如 `1792934000.png`）。
 * 与 `packages/mini-app-api-server/libs/downloadFileName.ts` 的同名函数输出一致，由 `test/mini-app-frontend/frontendParity.test.ts` 核对。
 *
 * @param fileName 图库图片原始 SHA-256 文件名
 * @param nowMs 可选当前毫秒时间戳（默认 `Date.now()`）
 * @returns 秒级时间戳加扩展名的下载文件名
 */
export function buildMiniAppGalleryDownloadFileName(
  fileName: string,
  nowMs: number = Date.now()
): string {
  const dotIndex: number = fileName.lastIndexOf(".");
  const ext: string =
    dotIndex >= 0 ? fileName.slice(dotIndex).toLowerCase() : ".jpg";
  const timestampSec: number = Math.max(0, Math.floor(nowMs / 1000));
  return `${timestampSec}${ext}`;
}

/**
 * 将运行时长毫秒数格式化为紧凑的 `Xd Xh Xm` / `Xh Xm Xs` / `Xm Xs` 文本；非有限或非正值按 `0m 0s` 处理。
 *
 * @param uptimeMs 运行时长毫秒数
 * @returns 格式化后的时长字符串
 */
export function formatUptime(uptimeMs: number): string {
  const safeMs: number =
    Number.isFinite(uptimeMs) && uptimeMs > 0 ? uptimeMs : 0;
  const totalSeconds: number = Math.floor(safeMs / 1000);
  const days: number = Math.floor(totalSeconds / 86_400);
  const hours: number = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes: number = Math.floor((totalSeconds % 3600) / 60);
  const seconds: number = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

/**
 * 将内存字节数格式化为保留 2 位小数的 MB 文本（如 `128.45 MB`）。
 *
 * @param bytes 内存字节数
 * @returns 以 MB 为单位且保留 2 位小数的格式化文本
 */
export function formatMemoryMb(bytes: number): string {
  const safeBytes: number = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  return `${(safeBytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 将图库单张图片字节数格式化为 KiB 或 MiB 文本。
 *
 * @param bytes 文件字节数
 * @returns 格式化后的文件体积文本
 */
export function formatGalleryFileSize(bytes: number): string {
  const safeBytes: number = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safeBytes < 1024 * 1024) {
    return `${(safeBytes / 1024).toFixed(1)} KiB`;
  }
  return `${(safeBytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/**
 * 将 64 位 SHA-256 图库文件名缩略为首尾摘要加扩展名（如 `00493093…12c2.jpg`），便于网格卡片单行展示。
 *
 * @param fileName 原始图库文件名
 * @returns 缩略后的文件名展示文本
 */
export function shortenGalleryFileName(fileName: string): string {
  const dotIndex: number = fileName.lastIndexOf(".");
  if (dotIndex <= 16) return fileName;
  const stem: string = fileName.slice(0, dotIndex);
  const ext: string = fileName.slice(dotIndex);
  return `${stem.slice(0, 8)}…${stem.slice(-6)}${ext}`;
}

/** 24 小时制中文完整日期时间格式化器单例（模块加载时构造一次，供列表与详情卡片复用）。 */
const ZH_CN_DATE_TIME_FORMATTER: Intl.DateTimeFormat = new Intl.DateTimeFormat(
  "zh-CN",
  {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }
);

/** 24 小时制英文完整日期时间格式化器单例（模块加载时构造一次，供列表与详情卡片复用）。 */
const EN_US_DATE_TIME_FORMATTER: Intl.DateTimeFormat = new Intl.DateTimeFormat(
  "en-US",
  {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }
);

/** 24 小时制日文完整日期时间格式化器单例（模块加载时构造一次，供列表与详情卡片复用）。 */
const JA_JP_DATE_TIME_FORMATTER: Intl.DateTimeFormat = new Intl.DateTimeFormat(
  "ja-JP",
  {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }
);

/** 24 小时制中文时分秒格式化器单例（模块加载时构造一次，供状态顶栏时钟复用）。 */
const ZH_CN_CLOCK_TIME_FORMATTER: Intl.DateTimeFormat = new Intl.DateTimeFormat(
  "zh-CN",
  {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }
);

/** 24 小时制英文时分秒格式化器单例（模块加载时构造一次，供状态顶栏时钟复用）。 */
const EN_US_CLOCK_TIME_FORMATTER: Intl.DateTimeFormat = new Intl.DateTimeFormat(
  "en-US",
  {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }
);

/** 24 小时制日文时分秒格式化器单例（模块加载时构造一次，供状态顶栏时钟复用）。 */
const JA_JP_CLOCK_TIME_FORMATTER: Intl.DateTimeFormat = new Intl.DateTimeFormat(
  "ja-JP",
  {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }
);

/**
 * 将给定时刻格式化为诊断载荷使用的 `YYYY-MM-DD HH:MM:SS UTC` 字符串；传入非有限时间戳时回退到当前时刻。
 *
 * @param timestampMs 可选 Unix 毫秒时间戳（缺省取 `Date.now()`）
 * @returns `YYYY-MM-DD HH:MM:SS UTC` 格式的 UTC 时间文本
 */
export function formatUtcTimestamp(timestampMs: number = Date.now()): string {
  const date: Date = new Date(timestampMs);
  const safeDate: Date = Number.isNaN(date.getTime()) ? new Date() : date;
  return `${safeDate.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/**
 * 将 Unix 毫秒时间戳格式化为指定语言区域的 24 小时制本地日期时间字符串。
 *
 * @param timestampMs Unix 毫秒时间戳
 * @param language 界面语言（默认 `"zh"`）
 * @returns 本地时间字符串
 */
export function formatTime(
  timestampMs: number,
  language: MiniAppLanguage = "zh"
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "-";
  switch (language) {
    case "en":
      return EN_US_DATE_TIME_FORMATTER.format(timestampMs);
    case "ja":
      return JA_JP_DATE_TIME_FORMATTER.format(timestampMs);
    case "zh":
      return ZH_CN_DATE_TIME_FORMATTER.format(timestampMs);
  }
}

/**
 * 将 Unix 毫秒时间戳格式化为不含日期的指定语言区域 24 小时制本地时分秒字符串。
 *
 * @param timestampMs Unix 毫秒时间戳
 * @param language 界面语言（默认 `"zh"`）
 * @returns 本地时分秒字符串
 */
export function formatClockTime(
  timestampMs: number,
  language: MiniAppLanguage = "zh"
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "-";
  switch (language) {
    case "en":
      return EN_US_CLOCK_TIME_FORMATTER.format(timestampMs);
    case "ja":
      return JA_JP_CLOCK_TIME_FORMATTER.format(timestampMs);
    case "zh":
      return ZH_CN_CLOCK_TIME_FORMATTER.format(timestampMs);
  }
}

/**
 * 比较两个子系统就绪度快照在结构与展示文案上是否完全一致，供折叠面板记忆化比对使用。
 *
 * @param prev 上一次渲染的子系统状态
 * @param next 本次渲染的子系统状态
 * @returns 完全一致时返回 `true`
 */
export function areCapabilityStatusEqual(
  prev: Readonly<MiniAppCapabilityStatus>,
  next: Readonly<MiniAppCapabilityStatus>
): boolean {
  if (prev === next) return true;
  if (
    prev.key !== next.key ||
    prev.label !== next.label ||
    prev.ready !== next.ready ||
    prev.detail !== next.detail ||
    prev.items.length !== next.items.length
  ) {
    return false;
  }
  for (let i: number = 0; i < prev.items.length; i += 1) {
    const prevItem: Readonly<MiniAppCapabilityDetailItem> | undefined = prev.items[i];
    const nextItem: Readonly<MiniAppCapabilityDetailItem> | undefined = next.items[i];
    if (
      prevItem?.label !== nextItem?.label ||
      prevItem?.value !== nextItem?.value ||
      prevItem?.sub !== nextItem?.sub
    ) {
      return false;
    }
  }
  return true;
}

/** 携带 `currentTarget` 的 React 或原生 DOM 事件最小参数接口。 */
export interface DomCurrentTargetEventParams {
  /** 触发当前事件监听器的 DOM 节点引用。 */
  readonly currentTarget: unknown;
}

/** 浏览器文件选择 `<input type="file">` 事件目标的最小类型接口。 */
interface FileInputEventTarget {
  /** 当前选中的文件伪数组。 */
  readonly files?: ArrayLike<File> | null;
  /** 输入框当前值（置空可允许重复选择同一文件）。 */
  value: string;
}

/**
 * 读取表单输入控件（input/select/textarea）变更事件的 `currentTarget.value`。
 *
 * @param event 携带 `currentTarget` 的 React 变更事件
 * @returns 当前输入控件的字符串值
 */
export function readEventTargetValue(
  event: DomCurrentTargetEventParams
): string {
  return (event.currentTarget as { readonly value: string }).value;
}

/**
 * 读取复选框控件变更事件的 `currentTarget.checked` 布尔状态。
 *
 * @param event 携带 `currentTarget` 的 React 变更事件
 * @returns 当前复选框的勾选状态
 */
export function readEventTargetChecked(
  event: DomCurrentTargetEventParams
): boolean {
  return (event.currentTarget as { readonly checked: boolean }).checked;
}

/** 支持移除焦点的表单控件或按钮 DOM 节点最小类型接口。 */
export interface BlurCapableElement {
  /** 移除当前 DOM 节点焦点的方法。 */
  readonly blur?: () => void;
}

/**
 * 调用给定 DOM 节点的 `blur()` 移除焦点（节点为空或不支持 `blur` 时为空操作）。
 *
 * @param element 待移除焦点的 DOM 节点引用
 */
export function blurElement(
  element: BlurCapableElement | null | undefined
): void {
  element?.blur?.();
}

/**
 * 调用事件目标控件的 `currentTarget.blur()` 移除点击后的焦点外框。
 *
 * @param event 携带 `currentTarget` 的 React 鼠标事件
 */
export function blurEventCurrentTarget(
  event: DomCurrentTargetEventParams
): void {
  blurElement(event.currentTarget as BlurCapableElement);
}

/**
 * 从文件选择控件变更事件中提取全部选中的 `File` 列表并立即清空控件 `value`（允许重复选择同一批文件）。
 *
 * @param event 携带 `currentTarget` 的文件输入变更事件
 * @returns 选中的文件数组（未选择时返回空数组）
 */
export function extractSelectedFilesAndReset(
  event: DomCurrentTargetEventParams
): File[] {
  const target: FileInputEventTarget =
    event.currentTarget as FileInputEventTarget;
  const rawFiles: ArrayLike<File> | null | undefined = target.files;
  if (rawFiles === undefined || rawFiles === null || rawFiles.length === 0) {
    return [];
  }
  const files: File[] = Array.from(rawFiles);
  target.value = "";
  return files;
}
