import { Suspense, lazy } from "react";

import type { CommunityPackageShareWizardProps } from "./CommunityPackageShareWizard";
import type { CommunityShareImportDialogProps } from "./CommunityShareImportDialog";
import type { CommunityShareModalProps } from "./CommunityShareModal";

const CommunityShareModalLazy = lazy(async () => {
  const mod = await import("./CommunityShareModal");
  return { default: mod.CommunityShareModal };
});

const CommunityPackageShareWizardLazy = lazy(async () => {
  const mod = await import("./CommunityPackageShareWizard");
  return { default: mod.CommunityPackageShareWizard };
});

const CommunityShareImportDialogLazy = lazy(async () => {
  const mod = await import("./CommunityShareImportDialog");
  return { default: mod.CommunityShareImportDialog };
});

/**
 * 按需懒加载轨道 B 社区分享主弹窗，未打开时不加载弹窗分包。
 *
 * @param {CommunityShareModalProps} props 弹窗参数
 * @returns {JSX.Element | null} 懒加载弹窗节点
 * @throws {never} 本组件不主动抛出异常
 */
export function LazyCommunityShareModal(
  props: CommunityShareModalProps,
): JSX.Element | null {
  if (!props.isOpen || !props.assetId) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <CommunityShareModalLazy {...props} />
    </Suspense>
  );
}

/**
 * 按需懒加载轨道 A 包级分享向导，未打开时不加载向导分包。
 *
 * @param {CommunityPackageShareWizardProps} props 向导参数
 * @returns {JSX.Element | null} 懒加载向导节点
 * @throws {never} 本组件不主动抛出异常
 */
export function LazyCommunityPackageShareWizard(
  props: CommunityPackageShareWizardProps,
): JSX.Element | null {
  if (!props.isOpen || !props.assetId) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <CommunityPackageShareWizardLazy {...props} />
    </Suspense>
  );
}

/**
 * 按需懒加载 `prompthub://share/...` 深链导入确认弹窗，无深链事件时不进入首屏包。
 *
 * @param {CommunityShareImportDialogProps} props 深链导入参数
 * @returns {JSX.Element | null} 懒加载导入弹窗节点
 * @throws {never} 本组件不主动抛出异常
 */
export function LazyCommunityShareImportDialog(
  props: CommunityShareImportDialogProps,
): JSX.Element | null {
  if (!props.event) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <CommunityShareImportDialogLazy {...props} />
    </Suspense>
  );
}
