import type { ReactElement } from "react";

const BRAND_ICON_VIEW_BOX = "0 0 24 24";

/** 支持纯内联品牌 SVG 标识的内置平台 ID 列表。 */
export const INLINE_BRAND_PLATFORM_IDS = [
  "zed",
  "goose",
  "devin",
  "droid",
  "alma",
  "crush",
  "minimax-code",
  "vibe",
  "deveco",
  "stepcode",
  "pi-desktop",
] as const;

/** 支持内联品牌 SVG 的内置平台 ID 联合类型。 */
export type InlineBrandPlatformId = (typeof INLINE_BRAND_PLATFORM_IDS)[number];

/**
 * 渲染轻量、兼容亮/暗双色 `currentColor` 的新内置助手专属品牌 SVG 图标。
 *
 * @param platformId - 平台 ID
 * @param size - 渲染像素边长
 * @returns 专属品牌 SVG 元素；未命中时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function renderInlinePlatformBrandIcon(
  platformId: string,
  size: number,
): ReactElement | null {
  const sharedProps = {
    viewBox: BRAND_ICON_VIEW_BOX,
    width: size,
    height: size,
    fill: "none",
    role: "img" as const,
    "aria-label": `${platformId} icon`,
    "data-platform-brand-svg": platformId,
    className: "shrink-0 text-foreground",
  };

  if (platformId === "zed") {
    return (
      <svg {...sharedProps}>
        <rect
          x="3"
          y="3"
          width="18"
          height="18"
          rx="4"
          stroke="currentColor"
          strokeWidth="1.8"
        />
        <path
          d="M7.75 8.25H16.25L7.75 15.75H16.25"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (platformId === "goose") {
    return (
      <svg {...sharedProps}>
        <path
          d="M9.2 19.5V14.2C9.2 12.1 7.6 10.7 7.6 8.6C7.6 6 9.7 4.2 12.4 4.2C14.7 4.2 16.5 5.6 16.9 7.5L19.8 8.6L16.8 10.1C16.2 11.7 14.7 12.8 13 13.3V19.5"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="13.6" cy="7.7" r="1.15" fill="currentColor" />
      </svg>
    );
  }

  if (platformId === "devin") {
    return (
      <svg {...sharedProps}>
        <path
          d="M7 5.5H11.5C15.4 5.5 18.2 8.2 18.2 12C18.2 15.8 15.4 18.5 11.5 18.5H7V5.5Z"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinejoin="round"
        />
        <circle cx="11.2" cy="9.6" r="1.35" fill="currentColor" />
        <circle cx="14.1" cy="14.2" r="1.35" fill="currentColor" />
        <path
          d="M11.9 10.8L13.4 13.1"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (platformId === "droid") {
    return (
      <svg {...sharedProps}>
        <path
          d="M12 3.2V6"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <circle cx="12" cy="3" r="1.2" fill="currentColor" />
        <rect
          x="4.2"
          y="6.4"
          width="15.6"
          height="13.2"
          rx="4.2"
          stroke="currentColor"
          strokeWidth="1.85"
        />
        <rect
          x="7.2"
          y="10.2"
          width="9.6"
          height="4.4"
          rx="2.2"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <circle cx="9.8" cy="12.4" r="1" fill="currentColor" />
        <circle cx="14.2" cy="12.4" r="1" fill="currentColor" />
      </svg>
    );
  }

  if (platformId === "alma") {
    return (
      <svg {...sharedProps}>
        <path
          d="M5.5 18.8L12 4.8L18.5 18.8"
          stroke="currentColor"
          strokeWidth="1.95"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M12 10.6L13.7 13.4L12 16.2L10.3 13.4L12 10.6Z"
          fill="currentColor"
        />
      </svg>
    );
  }

  if (platformId === "crush") {
    return (
      <svg {...sharedProps}>
        <path
          d="M16.8 7.4C15.5 5.9 13.8 5.2 11.8 5.2C8 5.2 5.2 8.1 5.2 12C5.2 15.9 8 18.8 11.8 18.8C13.8 18.8 15.5 18.1 16.8 16.6"
          stroke="currentColor"
          strokeWidth="1.95"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M15.6 9.3L18.8 12L15.6 14.7L12.4 12L15.6 9.3Z"
          fill="currentColor"
        />
      </svg>
    );
  }

  if (platformId === "minimax-code") {
    return (
      <svg {...sharedProps}>
        <path
          d="M4.5 17.8V7.2L9.2 13.2L12 9.4L14.8 13.2L19.5 7.2V17.8"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="5.2" r="1.25" fill="currentColor" />
      </svg>
    );
  }

  if (platformId === "vibe") {
    return (
      <svg {...sharedProps}>
        <path
          d="M5 6.5L12 18.5L19 6.5"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <rect x="9.2" y="5.5" width="5.6" height="2.4" rx="0.8" fill="currentColor" />
        <rect x="10.6" y="9.5" width="2.8" height="2.4" rx="0.8" fill="currentColor" />
      </svg>
    );
  }

  if (platformId === "deveco") {
    return (
      <svg {...sharedProps}>
        <path
          d="M12 3.2L19.4 7.5V16.5L12 20.8L4.6 16.5V7.5L12 3.2Z"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <path
          d="M9.4 8.6H12.2C14.1 8.6 15.5 10 15.5 12C15.5 14 14.1 15.4 12.2 15.4H9.4V8.6Z"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (platformId === "stepcode") {
    return (
      <svg {...sharedProps}>
        <rect
          x="3.5"
          y="3.5"
          width="17"
          height="17"
          rx="3.8"
          stroke="currentColor"
          strokeWidth="1.8"
        />
        <path
          d="M7 15.5H10.5V12H13.8V8.5H17"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (platformId === "pi-desktop") {
    return (
      <svg {...sharedProps}>
        <rect
          x="3"
          y="4"
          width="18"
          height="13.5"
          rx="2.6"
          stroke="currentColor"
          strokeWidth="1.8"
        />
        <path
          d="M8.5 20H15.5"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <path
          d="M8 8.2H16M10.2 8.2V14.2M13.8 8.2V13.2C13.8 13.8 14.3 14.2 15 14.2"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  return null;
}
