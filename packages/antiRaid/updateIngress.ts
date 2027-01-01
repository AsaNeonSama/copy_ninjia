/**
 * Anti-Raid 的 Telegram 更新主线程入口：聚合导出 `chat_member` 变更、群消息前置门禁与入群验证按钮回调处理函数，
 * 具体实现按更新类型拆分在 `./ingress/{chatMember,message,callback}.ts`。
 */
export { handleChatMemberUpdate } from "./ingress/chatMember";
export { handleAntiRaidMessageIngress } from "./ingress/message";
export { handleVerificationCallback } from "./ingress/callback";
