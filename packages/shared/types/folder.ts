/**
 * Folder type definitions
 * 文件夹类型定义
 */

export type FolderVisibility = 'private' | 'shared';

export interface Folder {
  id: string;
  ownerUserId?: string | null;
  visibility?: FolderVisibility;
  name: string;
  icon?: string; // emoji
  parentId?: string;
  order: number;
  isPrivate?: boolean;
  /** 是否在「全部提示词」默认视图中隐藏该文件夹（及其子文件夹）下的 Prompt，缺省为 false。 */
  hideInAll?: boolean;
  createdAt: string;  // ISO 8601 format / ISO 8601 格式
  updatedAt: string;  // ISO 8601 format / ISO 8601 格式
}

export interface CreateFolderDTO {
  name: string;
  icon?: string;
  parentId?: string;
  isPrivate?: boolean;
  hideInAll?: boolean;
  visibility?: FolderVisibility;
}

export interface UpdateFolderDTO {
  name?: string;
  icon?: string;
  parentId?: string | null;
  order?: number;
  isPrivate?: boolean;
  hideInAll?: boolean;
  visibility?: FolderVisibility;
}
