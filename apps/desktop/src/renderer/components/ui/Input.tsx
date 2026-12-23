import { forwardRef, type InputHTMLAttributes, useId } from "react";
import { clsx } from "clsx";

export type InputVariant = "default" | "outlined" | "embedded";

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  error?: string;
  variant?: InputVariant;
}

/**
 * 解析不同输入变体的基础外观与单层柔和焦点态类名。
 *
 * `embedded` 变体不绘制自身边框与焦点环，由外层容器的 `:focus-within` 统一承接，
 * 避免嵌入式输入框出现内外双层方框。
 *
 * @param variant - 输入框视觉变体
 * @returns 对应的 Tailwind 类名
 * @throws {never} 本函数不抛出异常
 */
function resolveInputVariantClass(variant: InputVariant): string {
  if (variant === "embedded") {
    return "w-full min-w-0 border-0 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus-visible:ring-0";
  }

  if (variant === "outlined") {
    return "w-full h-10 px-4 rounded-md border border-input bg-background shadow-sm text-sm placeholder:text-muted-foreground transition-all duration-base focus:outline-none focus:border-primary/50 focus:ring-2 focus:ring-primary/20 disabled:bg-muted/40 disabled:shadow-none";
  }

  return "w-full h-10 px-4 rounded-xl border border-transparent bg-muted/50 text-sm placeholder:text-muted-foreground transition-all duration-base focus:outline-none focus:border-primary/50 focus:bg-background focus:ring-2 focus:ring-primary/20";
}

/**
 * 桌面端基础文本输入组件，支持独立表单（`default` / `outlined`）与无边框嵌入式（`embedded`）三种变体。
 *
 * @param props - 原生 `<input>` 属性及标签、错误提示与变体配置
 * @param ref - 转发至底层 `<input>` 元素的引用
 * @returns 输入框元素或带标签/错误提示的表单字段容器
 * @throws {never} 本组件不抛出异常
 */
export const Input = forwardRef<HTMLInputElement, InputProps>(
  (
    {
      className,
      label,
      error,
      variant = "default",
      id,
      "aria-describedby": ariaDescribedBy,
      "aria-invalid": ariaInvalid,
      ...props
    },
    ref,
  ) => {
    const generatedId = useId();
    const inputId = id ?? generatedId;

    let errorId: string | undefined;
    if (error) {
      errorId = `${inputId}-error`;
    }

    const describedByParts = [ariaDescribedBy, errorId].filter(Boolean);
    let describedBy: string | undefined;
    if (describedByParts.length > 0) {
      describedBy = describedByParts.join(" ");
    }

    let resolvedAriaInvalid = ariaInvalid;
    if (error) {
      resolvedAriaInvalid = true;
    }

    let focusRingAttr: "none" | undefined;
    if (variant === "embedded") {
      focusRingAttr = "none";
    }

    let errorRingClass = "";
    if (error) {
      errorRingClass = "ring-2 ring-destructive/50";
    }

    const inputElement = (
      <input
        ref={ref}
        id={inputId}
        data-focus-ring={focusRingAttr}
        aria-describedby={describedBy}
        aria-invalid={resolvedAriaInvalid}
        className={clsx(
          resolveInputVariantClass(variant),
          errorRingClass,
          className,
        )}
        {...props}
      />
    );

    if (variant === "embedded" && !label && !error) {
      return inputElement;
    }

    return (
      <div className="space-y-1.5">
        {label && (
          <label
            htmlFor={inputId}
            className="block text-sm font-medium text-foreground"
          >
            {label}
          </label>
        )}
        {inputElement}
        {error && (
          <p id={errorId} className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    );
  },
);

Input.displayName = "Input";
