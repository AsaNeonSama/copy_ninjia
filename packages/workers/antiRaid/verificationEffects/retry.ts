/**
 * 入群验证终态动作退避重试调度（Anti-Raid Worker 侧）：
 * 在终态动作本轮未结算时复位状态机执行门，并按指数退避排定下一次尝试。
 */
import { verificationEntries } from "../../../cache/workers/antiRaid/verification";
import {
  VERIFICATION_TERMINAL_RETRY_MAX_MS,
  VERIFICATION_TERMINAL_RETRY_MS,
} from "../../../consts/antiRaid/verification";
import { cappedExponentialMs } from "../../../libs/backoff";
import { verificationKey } from "../../../libs/verificationKey";
import { isTerminalVerificationState } from "../../../states/verificationPhase";
import type { VerificationDispatcher, VerificationEntry } from "../../../types/antiRaid/internal";
import type { VerificationEvent } from "../../../types/states/verification";

/** `retryTerminalAttempt` 安排入群验证终态动作退避重试的参数。 */
export interface RetryTerminalAttemptParams {
  /** 群组 ID。 */
  chatId: number;
  /** 目标成员 ID。 */
  userId: number;
  /** 发起本轮尝试时捕获的终态执行令牌编号（`tokenId`）；运行态条目已换代或不再处于终态时跳过重试调度。 */
  expectedTokenId: number;
  /** 验证状态机派发函数。 */
  dispatchVerification: VerificationDispatcher;
}

/**
 * 终态动作本轮未结算时复位本地执行门，并按 `terminalRetries` 安排带上限的指数退避重试。
 * @param params 终态重试调度参数。
 */
export function retryTerminalAttempt({
  chatId,
  userId,
  expectedTokenId,
  dispatchVerification,
}: RetryTerminalAttemptParams): void {
  const key: string = verificationKey(chatId, userId);
  const entry: VerificationEntry | undefined = verificationEntries.get(key);
  if (
    entry === undefined ||
    !isTerminalVerificationState(entry.state) ||
    entry.state.tokenId !== expectedTokenId
  ) return;
  const event: Extract<VerificationEvent, { type: "kickRetry" | "terminalPersisted" }> =
    entry.state.kind === "kickPending" ? { type: "kickRetry" } : { type: "terminalPersisted" };
  dispatchVerification(chatId, userId, {
    type: "terminalAttemptUnsettled",
    attemptTokenId: expectedTokenId,
  });
  if (entry.timer !== undefined) clearTimeout(entry.timer);
  const delayMs: number = cappedExponentialMs(
    VERIFICATION_TERMINAL_RETRY_MS,
    entry.terminalRetries,
    VERIFICATION_TERMINAL_RETRY_MAX_MS
  );
  entry.terminalRetries += 1;
  const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
    if (
      verificationEntries.get(key) !== entry ||
      entry.state.tokenId !== expectedTokenId ||
      entry.timer !== timer
    ) return;
    entry.timer = undefined;
    dispatchVerification(chatId, userId, event);
  }, delayMs);
  entry.timer = timer;
  timer.unref();
}
