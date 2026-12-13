import type React from "react";

/** `SvgIconShell` 通用线性 SVG 图标外框组件入参。 */
export interface SvgIconShellProps {
  /** 图标宽高像素值。 */
  readonly size: number;
  /** 可选附加 CSS 类名（默认空字符串）。 */
  readonly className?: string;
  /** 描边粗细（默认 `"2"`，加粗图标传入 `"2.2"`）。 */
  readonly strokeWidth?: "2" | "2.2";
  /** 图标内部矢量路径子节点。 */
  readonly children: React.ReactNode;
}

/**
 * 渲染统一 `24×24` 视口与圆角线帽属性的线性 SVG 图标外框。
 *
 * @param props 图标尺寸、类名、描边粗细与路径子节点
 * @returns SVG 外框节点
 */
export function SvgIconShell({
  size,
  className = "",
  strokeWidth = "2",
  children,
}: SvgIconShellProps): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}
