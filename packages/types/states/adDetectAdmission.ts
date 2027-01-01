/**
 * 广告检测准入判定的决策类型（判定本身见 packages/states/adDetect.ts，
 * 容器与执行留在 packages/workers/antiRaid/adDetect/queue.ts 与 joinQueue.ts）。
 */

/** 广告检测候选消息的投递准入决策。 */
export type AdCandidateDecision =
  /** 并入该发送者的待检消息串。 */
  | "accept"
  /** 忽略该消息，不参与检测且不单独删除。 */
  | "ignore"
  /** 不参与检测，但单独删除这条残余消息（见 states/adDetect.ts）。 */
  | "deleteStraggler";

/** 发送者待检消息串的入队准入决策。 */
export type AdRequeueDecision =
  /** 将该发送者键加入待检队列。 */
  | "enqueue"
  /** 跳过入队：无新内容，或该发送者键已在队列中或在途。 */
  | "skip";
