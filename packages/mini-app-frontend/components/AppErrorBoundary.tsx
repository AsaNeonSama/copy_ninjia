import { Component } from "react";
import type React from "react";
import type { TelegramWindow } from "../types/miniApp/host";

/** `AppErrorBoundary` 顶层渲染错误边界组件的属性参数。 */
export interface AppErrorBoundaryProps {
  /** 受保护的子视图树。 */
  readonly children: React.ReactNode;
}

/** `AppErrorBoundary` 内部错误捕获状态。 */
interface AppErrorBoundaryState {
  /** 是否已捕获到未处理的 React 渲染或生命周期异常。 */
  readonly hasError: boolean;
}

/**
 * Mini App 顶层 React 渲染错误边界：拦截子树未捕获的渲染与生命周期异常，
 * 避免整页白屏并提供重新加载入口。
 */
export class AppErrorBoundary extends Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  /**
   * 初始化错误边界状态。
   *
   * @param props 子视图属性
   */
  public constructor(props: AppErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  /**
   * 捕获子树抛出的渲染异常并切换至降级状态。
   *
   * @returns 标记已发生错误的新状态
   */
  public static getDerivedStateFromError(): AppErrorBoundaryState {
    return { hasError: true };
  }

  /**
   * 触发页面刷新以从异常渲染状态恢复。
   */
  private readonly handleReload = (): void => {
    const tgWindow: TelegramWindow = globalThis;
    tgWindow.location?.reload?.();
  };

  /**
   * 正常时透传子视图，发生渲染异常时展示可恢复的降级卡片。
   *
   * @returns React 渲染节点
   */
  public override render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    return (
      <main className="auth-gate-wrap" role="alert">
        <div className="card auth-gate-card">
          <div className="card-title">Mini App</div>
          <p className="stat-sub">
            An unexpected rendering error occurred. Reload to continue.
          </p>
          <button
            type="button"
            className="btn primary"
            onClick={this.handleReload}
          >
            Reload
          </button>
        </div>
      </main>
    );
  }
}
