/** `/delete_message` command 域的容量常量。 */

/**
 * 主线程待删队列的容量：跨全部群合计、尚未交给 Telegram 删除的目标消息条数上限。
 * 队列已满时新到的目标消息不再入队，消息照常被 ingress 认领。所属模块：cache/main/deleteMessage.ts 与 commands/deleteMessage/queue.ts。
 */
export const DELETE_MESSAGE_QUEUE_MAX: number = 512;

/**
 * 每个群同时处于删除状态的目标身份数上限；同群同身份只占一个名额，不淘汰已登记目标。持久化的
 * `chat_states.status.deleteMessageTargets` 按同一上限严格解码。所属模块：commands/deleteMessage.ts、
 * database/codec/chatState.ts 与 mini-app-api-server/view/chats/targets.ts。
 */
export const DELETE_MESSAGE_CHAT_TARGET_MAX: number = 15;
