import { AlertTriangleIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import styles from "./MarketUnreviewedBanner.module.css";

export interface MarketUnreviewedBannerProps {
  compact?: boolean;
  className?: string;
  testId?: string;
}

/**
 * 四合一市场「社区未审」独立分区与详情页通用黄色警示条。
 *
 * 用于明确提醒用户当前内容未经人工审核、安装/收藏前会经过本地安全检查且默认不自动更新。
 *
 * @param {MarketUnreviewedBannerProps} props 警示条属性
 * @returns {JSX.Element} 警示横幅元素
 * @throws {Error} 本函数不主动抛出异常
 */
export function MarketUnreviewedBanner({
  compact = false,
  className = "",
  testId = "market-unreviewed-banner",
}: MarketUnreviewedBannerProps): JSX.Element {
  const { t } = useTranslation();

  let compactClass = "";
  if (compact) {
    compactClass = styles.compact;
  }

  const combinedClass = [styles.banner, compactClass, className]
    .filter((item) => item.length > 0)
    .join(" ");

  return (
    <div
      role="note"
      data-testid={testId}
      className={combinedClass}
    >
      <AlertTriangleIcon aria-hidden="true" className={styles.icon} />
      <div className={styles.content}>
        <p className={styles.title}>
          {t("marketTrust.unreviewedBannerTitle", {
            defaultValue: "Community submission — not manually reviewed",
          })}
        </p>
        <p className={styles.body}>
          {t("marketTrust.unreviewedBannerBody", {
            defaultValue:
              "A local safety check runs before saving or installing, and auto-update stays off by default.",
          })}
        </p>
      </div>
    </div>
  );
}
