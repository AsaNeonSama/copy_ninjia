/**
 * 应用生命周期的进程信号与未捕获异常接管控制器：
 * 负责幂等安装/卸载 `SIGINT`、`SIGTERM`、`uncaughtException`、`unhandledRejection` 监听器，
 * 并在致命异常时触发带绝对硬截止的应急落盘与非零退出。
 */

import {
  EMERGENCY_FLUSH_TIMEOUTS,
  EMERGENCY_REUSED_DISPOSE_DEADLINE_MS,
} from "../../consts/lifecycle";
import type { FlushTimeouts } from "../../types/lifecycle";
import type { ApplicationLifecycleDependencies } from "../lifecycleDependencies";

/** 触发应用优雅关停的进程信号名称。 */
export type ShutdownSignal = "SIGINT" | "SIGTERM";

/** 创建进程信号控制器所需的回调与日志依赖。 */
export interface LifecycleSignalControllerOptions {
  /** 记录异常与硬截止超时的日志出口。 */
  readonly logger: ApplicationLifecycleDependencies["logger"];
  /** 收到 `SIGINT` 或 `SIGTERM` 时的优雅停机回调。 */
  readonly onGracefulSignal: (signal: ShutdownSignal) => void;
  /** 收到未捕获异常或未处理拒绝时的应急落盘回调。 */
  readonly onEmergencyDispose: (timeouts: FlushTimeouts) => Promise<void>;
}

/** 应用生命周期进程监听控制句柄。 */
export interface LifecycleSignalController {
  /** 幂等注册进程信号与未捕获异常/拒绝监听器。 */
  readonly install: () => void;
  /** 幂等卸载已注册的进程信号与未捕获异常/拒绝监听器。 */
  readonly remove: () => void;
  /** 进程级 `uncaughtException` 回调入口。 */
  readonly handleUncaughtException: (error: unknown) => void;
  /** 进程级 `unhandledRejection` 回调入口。 */
  readonly handleUnhandledRejection: (reason: unknown) => void;
  /** 触发带硬截止的应急落盘与非零退出（幂等）。 */
  readonly exitAfterEmergencyDispose: () => void;
}

/**
 * 创建主进程信号与未捕获异常控制器：
 * - 信号监听在首个异步步骤前安装并持续到 `dispose()` 结束，重复信号均交由幂等的 `onGracefulSignal` 处理；
 * - 未捕获异常与未处理拒绝触发单飞应急落盘，无论独立发起或复用在途关停均由保持 ref 的硬截止保底退出。
 *
 * @param options 日志依赖、优雅停机回调与应急落盘回调。
 * @returns 提供幂等 `install` 与 `remove` 方法的信号控制句柄。
 */
export function createLifecycleSignalController({
  logger,
  onGracefulSignal,
  onEmergencyDispose,
}: LifecycleSignalControllerOptions): LifecycleSignalController {
  let installed: boolean = false;
  let fatalExitStarted: boolean = false;

  /** 在未捕获异常或未处理拒绝发生时触发应急落盘，并在完成或硬截止超时后以退出码 1 退出进程。 */
  const exitAfterEmergencyDispose = (): void => {
    if (fatalExitStarted) return;
    fatalExitStarted = true;
    let exitRequested: boolean = false;
    const exitWithFailure = (): void => {
      if (exitRequested) return;
      exitRequested = true;
      process.exit(1);
    };

    // 无论独立发起应急停机还是复用已在途普通关停，均安装保持 ref 的绝对硬截止，
    // 确保 stopMiniAppServer / runner.stop / Worker 终止 / 释锁任一步卡死时仍强制退出。
    const hardDeadlineTimer: ReturnType<typeof setTimeout> = setTimeout((): void => {
      logger.error(
        "Emergency shutdown exceeded hard deadline; forcing exit.",
        { deadlineMs: EMERGENCY_REUSED_DISPOSE_DEADLINE_MS }
      );
      exitWithFailure();
    }, EMERGENCY_REUSED_DISPOSE_DEADLINE_MS);

    void onEmergencyDispose(EMERGENCY_FLUSH_TIMEOUTS).finally((): void => {
      clearTimeout(hardDeadlineTimer);
      exitWithFailure();
    });
  };

  const stopOnSigint = (): void => { onGracefulSignal("SIGINT"); };
  const stopOnSigterm = (): void => { onGracefulSignal("SIGTERM"); };

  const handleUncaughtException = (error: unknown): void => {
    logger.error("Uncaught exception, attempting a best-effort flush before exit:", error);
    exitAfterEmergencyDispose();
  };

  const handleUnhandledRejection = (reason: unknown): void => {
    logger.error("Unhandled rejection, attempting a best-effort flush before exit:", reason);
    exitAfterEmergencyDispose();
  };

  return {
    install: (): void => {
      if (installed) return;
      // 信号 handler 在第一个 await 之前安装；信号在启动中途到达时由 init() 的检查点中止后续组件启动，
      // 落在 runner 创建同步边界内则立即停止 runner。监听保持到 dispose 摘除，重复信号落到幂等的 onGracefulSignal。
      process.on("SIGINT", stopOnSigint);
      process.on("SIGTERM", stopOnSigterm);
      process.on("uncaughtException", handleUncaughtException);
      process.on("unhandledRejection", handleUnhandledRejection);
      installed = true;
    },
    remove: (): void => {
      if (!installed) return;
      process.removeListener("SIGINT", stopOnSigint);
      process.removeListener("SIGTERM", stopOnSigterm);
      process.removeListener("uncaughtException", handleUncaughtException);
      process.removeListener("unhandledRejection", handleUnhandledRejection);
      installed = false;
    },
    handleUncaughtException,
    handleUnhandledRejection,
    exitAfterEmergencyDispose,
  };
}
