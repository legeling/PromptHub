import { useState } from "react";
import type {
  CommunityPackageShareKind,
  CommunityShareKind,
} from "@prompthub/shared/types";

import {
  CommunityShareAssetPickerModal,
  type CommunitySharePickerItem,
} from "./CommunityShareAssetPickerModal";
import {
  LazyCommunityPackageShareWizard,
  LazyCommunityShareModal,
} from "./LazyCommunityShareModals";

export type StoreShareAssetKind =
  | Exclude<CommunityShareKind, "rule">
  | CommunityPackageShareKind;

export interface StoreShareLauncherProps {
  kind: StoreShareAssetKind;
  isPickerOpen: boolean;
  pickerTitle: string;
  pickerSubtitle?: string;
  pickerEmptyText: string;
  items: CommunitySharePickerItem[];
  onClosePicker: () => void;
}

/**
 * 四大商店「分享我的资产」统一启动器：先选定本地资产，再按轨道分流至轨道 B 分享弹窗或轨道 A 分享向导。
 *
 * @param {StoreShareLauncherProps} props 启动器入参
 * @returns {JSX.Element} 选择器与对应分享弹窗组合
 * @throws {never} 本组件不主动抛出异常
 */
export function StoreShareLauncher({
  kind,
  isPickerOpen,
  pickerTitle,
  pickerSubtitle,
  pickerEmptyText,
  items,
  onClosePicker,
}: StoreShareLauncherProps): JSX.Element {
  const [selectedAsset, setSelectedAsset] =
    useState<CommunitySharePickerItem | null>(null);

  const handleSelect = (item: CommunitySharePickerItem) => {
    onClosePicker();
    setSelectedAsset(item);
  };

  const handleCloseShare = () => {
    setSelectedAsset(null);
  };

  const isTrackB = kind === "prompt" || kind === "mcp";

  return (
    <>
      <CommunityShareAssetPickerModal
        isOpen={isPickerOpen}
        title={pickerTitle}
        subtitle={pickerSubtitle}
        emptyText={pickerEmptyText}
        items={items}
        onSelect={handleSelect}
        onClose={onClosePicker}
      />

      {isTrackB && selectedAsset && (
        <LazyCommunityShareModal
          isOpen
          kind={kind}
          assetId={selectedAsset.id}
          assetTitle={selectedAsset.title}
          onClose={handleCloseShare}
        />
      )}

      {!isTrackB && selectedAsset && (
        <LazyCommunityPackageShareWizard
          isOpen
          kind={kind}
          assetId={selectedAsset.id}
          assetTitle={selectedAsset.title}
          onClose={handleCloseShare}
        />
      )}
    </>
  );
}
