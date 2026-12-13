/**
 * 入群验证终态执行阶段（`kickPending` / `checkingInviter` / `expelling`）的纯叶子判定模块。
 * 仅依赖类型声明，供主线程镜像、Mini App 视图与 Anti-Raid Worker 共享而不引入状态机实现。
 */
import type { VerificationSnapshot } from "../types/antiRaid/verification";
import type {
  VerificationState,
  VerificationTerminalState,
} from "../types/states/verification";

/**
 * 判定验证记录是否处于终态执行阶段（`kickPending` / `checkingInviter` / `expelling`）。
 * 状态机的 `kind` 与持久化快照的 `phase` 共用同一组字面量。
 * @param phase 待判定的状态阶段字面量或 undefined。
 * @returns 处于终态执行阶段时返回 true，否则返回 false。
 */
export function isTerminalVerificationPhase(
  phase: VerificationState["kind"] | VerificationSnapshot["phase"] | undefined
): boolean {
  return phase === "kickPending" ||
    phase === "checkingInviter" ||
    phase === "expelling";
}

/**
 * `isTerminalVerificationPhase` 的状态类型守卫，收窄为 `VerificationTerminalState`。
 * @param state 待判定的验证状态或 undefined。
 * @returns 状态属于 `VerificationTerminalState` 时返回 true，否则返回 false。
 */
export function isTerminalVerificationState(
  state: VerificationState | undefined
): state is VerificationTerminalState {
  return isTerminalVerificationPhase(state?.kind);
}
