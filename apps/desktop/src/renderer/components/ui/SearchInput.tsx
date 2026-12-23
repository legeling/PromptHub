import {
  forwardRef,
  useRef,
  type CSSProperties,
  type FormEventHandler,
  type InputHTMLAttributes,
  type MouseEvent,
  type MutableRefObject,
  type ReactNode,
  type Ref,
} from "react";
import { clsx } from "clsx";
import { SearchIcon, XIcon } from "lucide-react";
import { ToolbarSearchFrame } from "./ToolbarSearchFrame";

export type SearchInputVariant = "default" | "toolbar";

export interface SearchInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "onSubmit"> {
  /** 视觉形态：`toolbar` 复用顶栏壁纸自适应容器，`default` 用于筛选栏与面板内嵌搜索。 */
  variant?: SearchInputVariant;
  /** 是否在默认容器聚焦时附加主色边框，默认开启；需要保留原有中性边框时可传 `false`。 */
  accentFocusBorder?: boolean;
  /** 清空回调；提供且输入非空时渲染内置清除按钮。 */
  onClear?: () => void;
  /** 内置清除按钮的无障碍标签与提示文案。 */
  clearLabel?: string;
  /** 输入框右侧插槽（例如结果计数、上下导航按钮或快捷键徽章）。 */
  rightSlot?: ReactNode;
  /** 外层容器附加类名。 */
  containerClassName?: string;
  /** 内层 `<input>` 附加类名。 */
  inputClassName?: string;
  /** 左侧搜索图标附加类名。 */
  iconClassName?: string;
  /** 内置清除按钮附加类名。 */
  clearButtonClassName?: string;
  /** 传入时将默认外层容器渲染为 `<form>` 以支持回车提交。 */
  onSubmit?: FormEventHandler<HTMLFormElement>;
  /** 外层容器的 `data-testid`。 */
  containerTestId?: string;
  /** 锚定在外层容器内的附加内容（例如设置页搜索结果浮层）。 */
  children?: ReactNode;
}

const NO_DRAG_STYLE = { WebkitAppRegion: "no-drag" } as CSSProperties;
const CUSTOM_SEARCH_CLEAR_CLASS =
  "[&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none";
const TOOLBAR_INPUT_BASE_CLASS =
  "relative z-10 h-9 min-w-0 w-full rounded-lg border border-transparent bg-transparent pl-9 text-sm placeholder:text-muted-foreground focus:outline-none focus-visible:ring-0";
const DEFAULT_INPUT_BASE_CLASS =
  "min-w-0 flex-1 border-0 bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none focus:outline-none focus-visible:ring-0 disabled:opacity-50";
const DEFAULT_CONTAINER_BASE_CLASS =
  "flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 transition-colors focus-within:ring-2 focus-within:ring-primary/20";
const DEFAULT_CONTAINER_ACCENT_BORDER_CLASS = "focus-within:border-primary/50";
const TOOLBAR_CLEAR_CLASS =
  "inline-flex shrink-0 items-center justify-center rounded p-0.5 text-muted-foreground transition-colors duration-base hover:bg-muted animate-in fade-in";
const DEFAULT_CLEAR_CLASS =
  "inline-flex shrink-0 items-center justify-center rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";
const INTERACTIVE_TARGET_SELECTOR =
  'input, textarea, select, button, a, [role="button"], [role="option"]';

/**
 * 在点击搜索图标或容器非按钮留白区时重新聚焦输入框，避免拦截按钮点击。
 *
 * @param event - 容器鼠标事件
 * @param inputElement - 内部 `<input>` 元素
 * @param disabled - 输入框是否禁用
 * @param preventBlur - 是否在 `mousedown` 阶段阻止焦点闪烁
 * @throws {never} 本函数不抛出异常
 */
function focusInputFromContainer(
  event: MouseEvent<HTMLElement>,
  inputElement: HTMLInputElement | null,
  disabled: boolean | undefined,
  preventBlur: boolean,
): void {
  if (disabled || !inputElement) {
    return;
  }

  if (
    event.target instanceof Element &&
    event.target.closest(INTERACTIVE_TARGET_SELECTOR)
  ) {
    return;
  }

  if (preventBlur) {
    event.preventDefault();
  }

  inputElement.focus();
}

/**
 * 同步写入内部引用与外部转发引用，确保点击容器聚焦与调用方 ref 均生效。
 *
 * @param element - 当前挂载的 `<input>` 元素
 * @param innerRef - 组件内部持有的输入框引用
 * @param forwardedRef - 调用方传入的转发引用
 * @throws {never} 本函数不抛出异常
 */
function assignInputRef(
  element: HTMLInputElement | null,
  innerRef: MutableRefObject<HTMLInputElement | null>,
  forwardedRef: Ref<HTMLInputElement>,
): void {
  innerRef.current = element;
  if (typeof forwardedRef === "function") {
    forwardedRef(element);
    return;
  }

  if (forwardedRef && typeof forwardedRef === "object") {
    (forwardedRef as MutableRefObject<HTMLInputElement | null>).current =
      element;
  }
}

/**
 * 统一封装的嵌入式搜索输入组件。
 *
 * 内层 `<input>` 声明 `data-focus-ring="none"` 与 `focus-visible:ring-0`，将唯一焦点环交由外层
 * `:focus-within` 承接；仅在提供 `onClear` 时隐藏 WebKit 原生清除图标，避免误伤原生搜索框；
 * 点击搜索图标或容器非按钮留白区时自动把焦点带回输入框。
 *
 * @param props - 搜索输入配置与原生 `<input>` 属性
 * @param ref - 转发至底层 `<input>` 元素的引用
 * @returns 统一的搜索输入容器
 * @throws {never} 本组件不抛出异常
 */
export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(
  (props, ref) => {
    const {
      variant = "default",
      accentFocusBorder = true,
      type = "text",
      value,
      onClear,
      clearLabel,
      rightSlot,
      containerClassName,
      inputClassName,
      iconClassName,
      clearButtonClassName,
      onSubmit,
      containerTestId,
      className,
      style,
      children,
      ...inputProps
    } = props;
    const innerInputRef = useRef<HTMLInputElement | null>(null);
    const hasCustomClear = Boolean(onClear);
    const showClearButton =
      hasCustomClear && typeof value === "string" && value.length > 0;

    let customClearAttr: "true" | undefined;
    let customClearClass = "";
    if (hasCustomClear) {
      customClearAttr = "true";
      customClearClass = CUSTOM_SEARCH_CLEAR_CLASS;
    }

    let clearButtonNode: ReactNode = null;
    if (showClearButton && onClear) {
      let clearClass = DEFAULT_CLEAR_CLASS;
      if (variant === "toolbar") {
        clearClass = TOOLBAR_CLEAR_CLASS;
      }

      clearButtonNode = (
        <button
          type="button"
          onClick={onClear}
          aria-label={clearLabel}
          title={clearLabel}
          className={clsx(clearClass, clearButtonClassName)}
        >
          <XIcon aria-hidden="true" className="h-3.5 w-3.5" />
        </button>
      );
    }

    let baseInputClass = DEFAULT_INPUT_BASE_CLASS;
    let extraInputClass = "";
    let resolvedStyle = style;
    if (variant === "toolbar") {
      baseInputClass = TOOLBAR_INPUT_BASE_CLASS;
      resolvedStyle = style ?? NO_DRAG_STYLE;
      extraInputClass = "pr-3";
      if (rightSlot) {
        extraInputClass = "pr-32";
      } else if (showClearButton) {
        extraInputClass = "pr-9";
      }
    }

    const inputElement = (
      <input
        ref={(element) => {
          assignInputRef(element, innerInputRef, ref);
        }}
        type={type}
        data-focus-ring="none"
        data-custom-search-clear={customClearAttr}
        value={value}
        style={resolvedStyle}
        className={clsx(
          baseInputClass,
          customClearClass,
          extraInputClass,
          className,
          inputClassName,
        )}
        {...inputProps}
      />
    );

    if (variant === "toolbar") {
      const hasRightControls = Boolean(rightSlot) || Boolean(clearButtonNode);

      return (
        <ToolbarSearchFrame>
          <SearchIcon
            aria-hidden="true"
            className={clsx(
              "pointer-events-none absolute left-3 top-1/2 z-20 h-4 w-4 -translate-y-1/2 text-muted-foreground transition-colors duration-quick group-focus-within/search:text-primary",
              iconClassName,
            )}
          />
          {inputElement}
          {hasRightControls && (
            <div
              className="absolute right-2 top-1/2 z-20 flex -translate-y-1/2 items-center gap-1"
              style={NO_DRAG_STYLE}
            >
              {rightSlot}
              {clearButtonNode}
            </div>
          )}
          {children}
        </ToolbarSearchFrame>
      );
    }

    let accentBorderClass = "";
    if (accentFocusBorder) {
      accentBorderClass = DEFAULT_CONTAINER_ACCENT_BORDER_CLASS;
    }

    const containerProps = {
      "data-testid": containerTestId,
      className: clsx(DEFAULT_CONTAINER_BASE_CLASS, accentBorderClass, containerClassName),
      onMouseDown: (event: MouseEvent<HTMLElement>): void => {
        focusInputFromContainer(event, innerInputRef.current, inputProps.disabled, true);
      },
      onClick: (event: MouseEvent<HTMLElement>): void => {
        focusInputFromContainer(event, innerInputRef.current, inputProps.disabled, false);
      },
    };
    const innerContent = (
      <>
        <SearchIcon aria-hidden="true" className={clsx("h-4 w-4 shrink-0 text-muted-foreground", iconClassName)} />
        {inputElement}
        {rightSlot}
        {clearButtonNode}
        {children}
      </>
    );

    if (onSubmit) {
      return (
        <form onSubmit={onSubmit} {...containerProps}>
          {innerContent}
        </form>
      );
    }

    return <div {...containerProps}>{innerContent}</div>;
  },
);

SearchInput.displayName = "SearchInput";
