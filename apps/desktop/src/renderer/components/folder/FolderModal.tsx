import { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { XIcon, FolderIcon, TrashIcon, LockIcon, EyeOffIcon, AlertTriangleIcon, ChevronRightIcon, Folder as FolderIconLucide, FolderOpen, BookOpen, Code, Database, FileText, Image, Music, Video, Archive, Package, Briefcase, GraduationCap, Palette, Rocket, Heart, Star, Zap, Coffee, Home, Settings, BookMarked, Bug, Calendar, Camera, CheckCircle, Circle, Cloud, Cpu, CreditCard, Crown, Flame, Gamepad2, Gift, Globe, Hammer, Headphones, Inbox, Key, Layers, Lightbulb, Mail, Map, MessageSquare, Monitor, Moon, Newspaper, PenTool, Phone, Pizza, Plane, Play, Search, Shield, ShoppingCart, Smartphone, Sparkles, Sun, Tag, Target, Terminal, Trash2, Trophy, Truck, Tv, Upload, Users, Wallet, Watch, Wrench } from 'lucide-react';
import { useFolderStore, buildFolderTree, FolderTreeNode, canSetParent, canCreateInParent, getFolderPath, MAX_FOLDER_DEPTH } from '../../stores/folder.store';
import { usePromptStore } from '../../stores/prompt.store';
import type { Folder } from '@prompthub/shared/types';
import { collectPrivateFolderIds } from '@prompthub/shared/utils/folder-visibility';
import { useToast } from '../ui/Toast';
import { useTranslation } from 'react-i18next';
import { renderFolderIcon } from '../layout/folderIconHelper';

// Optional folder icons - categorized
// 可选的文件夹图标 - 分类整理
const FOLDER_ICON_CATEGORIES = [
  {
    name: '常用',
    icons: ['📁', '📂', '🗂️', '📋', '📌', '⭐', '❤️', '🔥', '✨', '💎', '🎯', '🏆', '👑', '💯', '🌟'],
  },
  {
    name: '工作',
    icons: ['💼', '📊', '📈', '📉', '💻', '🖥️', '⌨️', '🖱️', '🖨️', '📱', '☎️', '📞', '📠', '🔧', '⚙️', '🛠️', '⚡', '🔌', '💡', '🔦'],
  },
  {
    name: '学习',
    icons: ['📚', '📖', '📕', '📗', '📘', '📙', '📓', '📔', '📒', '📝', '✏️', '✒️', '🖊️', '🖍️', '🖌️', '🎓', '🔬', '🧪', '🧬', '🔭', '🧠', '💭', '📐', '📏', '✂️'],
  },
  {
    name: '创意',
    icons: ['🎨', '🖼️', '🎭', '🎬', '🎥', '📷', '📸', '📹', '📽️', '🎞️', '🎵', '🎶', '🎼', '🎹', '🎸', '🎺', '🎷', '🥁', '🎮', '🕹️', '🎲', '🎰', '🚀', '🌈', '🎪', '🎡', '🎢'],
  },
  {
    name: '生活',
    icons: ['🏠', '🏡', '🏢', '🏬', '🏭', '🏗️', '🏘️', '🌍', '🌎', '🌏', '🗺️', '🧭', '🌸', '🌺', '🌻', '🌹', '🌷', '🌼', '🌱', '🍀', '🌿', '☘️', '☀️', '🌙', '⭐', '🌟', '✨', '⛅', '🌤️', '⛈️', '🌈', '🎁', '🎀', '🎉', '🎊', '🎈', '🎂', '🍰'],
  },
  {
    name: '符号',
    icons: ['💬', '💭', '🗨️', '🗯️', '💡', '📢', '📣', '🔔', '🔕', '🔒', '🔓', '🔐', '🔑', '🗝️', '🏷️', '📎', '🖇️', '📍', '📌', '🔗', '⛓️', '🧲', '💰', '💵', '💴', '💶', '💷', '💳', '💸'],
  },
  {
    name: '食物',
    icons: ['🍎', '🍊', '🍋', '🍌', '🍉', '🍇', '🍓', '🍒', '🍑', '🥝', '🥑', '🍅', '🥕', '🌽', '🥦', '🥒', '🍞', '🥐', '🥖', '🧀', '🍕', '🍔', '🌭', '🥪', '🌮', '🌯', '🍜', '🍝', '🍱', '🍛', '🍣', '🍤', '🍰', '🎂', '🍪', '🍩', '☕', '🍵', '🥤', '🍺', '🍷', '🥂'],
  },
  {
    name: '动物',
    icons: ['🐶', '🐱', '🐭', '🐹', '🐰', '🦊', '🐻', '🐼', '🐨', '🐯', '🦁', '🐮', '🐷', '🐸', '🐵', '🐔', '🐧', '🐦', '🐤', '🦆', '🦅', '🦉', '🦇', '🐺', '🐗', '🐴', '🦄', '🐝', '🐛', '🦋', '🐌', '🐞', '🐜', '🦗', '🕷️', '🦂', '🐢', '🐍', '🦎', '🦖', '🦕', '🐙', '🦑', '🦐', '🦀', '🐡', '🐠', '🐟', '🐬', '🐳', '🐋', '🦈'],
  },
  {
    name: '旅行',
    icons: ['✈️', '🛫', '🛬', '🚀', '🛸', '🚁', '🛶', '⛵', '🚤', '🛥️', '⛴️', '🚢', '🚂', '🚃', '🚄', '🚅', '🚆', '🚇', '🚈', '🚉', '🚊', '🚝', '🚞', '🚋', '🚌', '🚍', '🚎', '🚐', '🚑', '🚒', '🚓', '🚔', '🚕', '🚖', '🚗', '🚘', '🚙', '🚚', '🚛', '🚜', '🏎️', '🏍️', '🛵', '🚲', '🛴', '🛹', '⛷️', '🏂'],
  },
  {
    name: '运动',
    icons: ['⚽', '🏀', '🏈', '⚾', '🥎', '🎾', '🏐', '🏉', '🥏', '🎱', '🏓', '🏸', '🏒', '🏑', '🥍', '🏏', '🥅', '⛳', '🏹', '🎣', '🥊', '🥋', '🎽', '🛹', '🛷', '⛸️', '🥌', '🎿', '⛷️', '🏂', '🏋️', '🤸', '🤼', '🤺', '🤾', '🏌️', '🏇', '🧘', '🏊', '🤽', '🚣', '🧗', '🚴', '🚵', '🏆', '🥇', '🥈', '🥉', '🏅', '🎖️'],
  },
  {
    name: '天气',
    icons: ['☀️', '🌤️', '⛅', '🌥️', '☁️', '🌦️', '🌧️', '⛈️', '🌩️', '🌨️', '❄️', '☃️', '⛄', '🌬️', '💨', '🌪️', '🌫️', '🌈', '☔', '⚡', '🔥', '💧', '🌊', '🌙', '⭐', '🌟', '✨', '💫'],
  },
];


interface FolderModalProps {
  isOpen: boolean;
  onClose: () => void;
  folder?: Folder | null; // 编辑模式时传入
}

export function FolderModal({ isOpen, onClose, folder }: FolderModalProps) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [icon, setIcon] = useState('📁');
  const [isPrivate, setIsPrivate] = useState(false);
  const [hideInAll, setHideInAll] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [securityStatus, setSecurityStatus] = useState<{ configured: boolean; unlocked: boolean }>({ configured: false, unlocked: false });
  const [showUnlockModal, setShowUnlockModal] = useState(false);
  const [unlockPassword, setUnlockPassword] = useState('');
  const [unlocking, setUnlocking] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [showDeleteOptions, setShowDeleteOptions] = useState(false);
  const [deleteMode, setDeleteMode] = useState<'folder-only' | 'all-content'>('folder-only');
  const [promptsInFolder, setPromptsInFolder] = useState(0);
  const [iconMode, setIconMode] = useState<'emoji' | 'icon'>('emoji');
  const [showDuplicateConfirm, setShowDuplicateConfirm] = useState(false);
  const [parentId, setParentId] = useState<string | undefined>(undefined);
  const [showParentSelect, setShowParentSelect] = useState(false);
  const { showToast } = useToast();

  const createFolder = useFolderStore((state) => state.createFolder);
  const updateFolder = useFolderStore((state) => state.updateFolder);
  const deleteFolder = useFolderStore((state) => state.deleteFolder);
  const folders = useFolderStore((state) => state.folders);
  const prompts = usePromptStore((state) => state.prompts);
  const updatePrompt = usePromptStore((state) => state.updatePrompt);
  const deletePrompt = usePromptStore((state) => state.deletePrompt);

  const isEditMode = Boolean(folder);
  const mountedRef = useRef(true);
  // 每次打开/关闭/切换目标文件夹都会递增代际，阻止旧慢请求回调误关闭或污染新草稿会话。
  const sessionIdRef = useRef(0);

  const isCurrentSession = (sessionId: number): boolean => {
    return mountedRef.current && sessionIdRef.current === sessionId;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionIdRef.current += 1;
    };
  }, []);

  const saveFolder = async (requestSessionId: number) => {
    const targetFolder = folder;
    const trimmedName = name.trim();
    let effectiveHideInAll = hideInAll;
    if (
      isPrivate ||
      Boolean(parentId && collectPrivateFolderIds(folders).has(parentId))
    ) {
      effectiveHideInAll = false;
    }
    const payload = {
      name: trimmedName,
      icon,
      isPrivate,
      hideInAll: effectiveHideInAll,
      parentId,
    };

    if (isEditMode && targetFolder) {
      await updateFolder(targetFolder.id, payload);
    } else {
      await createFolder(payload);
    }

    if (isCurrentSession(requestSessionId)) {
      onClose();
    }
  };

  useEffect(() => {
    sessionIdRef.current += 1;
    const activeSessionId = sessionIdRef.current;

    setIsSubmitting(false);
    setUnlocking(false);
    setDeleting(false);
    setShowUnlockModal(false);
    setUnlockPassword('');
    setShowDeleteConfirm(false);
    setDeletePassword('');
    setShowDeleteOptions(false);
    setDeleteMode('folder-only');
    setShowDuplicateConfirm(false);
    setShowParentSelect(false);

    if (!isOpen) {
      return;
    }

    if (folder) {
      setName(folder.name);
      setIcon(folder.icon || '📁');
      setIsPrivate(folder.isPrivate || false);
      setHideInAll(Boolean(folder.hideInAll));
      setParentId(folder.parentId);
    } else {
      setName('');
      setIcon('📁');
      setIsPrivate(false);
      setHideInAll(false);
      setParentId(undefined);
    }

    window.api?.security?.status?.()
      .then((status) => {
        if (isCurrentSession(activeSessionId)) {
          setSecurityStatus(status);
        }
      })
      .catch(() => {});
  }, [folder, isOpen]);

  // Build folder tree for parent selection
  // 构建文件夹树用于父级选择
  const folderTree = useMemo(() => buildFolderTree(folders), [folders]);

  // Get available parent folders (exclude self and descendants in edit mode)
  // 获取可用的父级文件夹（编辑模式下排除自己和后代）
  const getAvailableParents = useMemo(() => {
    const result: { folder: Folder; depth: number }[] = [];

    function traverse(nodes: FolderTreeNode[]) {
      nodes.forEach(node => {
        // In edit mode, exclude self and check if can be a valid parent
        const isValidParent = !isEditMode ||
          (folder?.id !== node.id && canSetParent(folders, folder!.id, node.id));

        // Check depth limit
        const canHaveChildren = canCreateInParent(folders, node.id);

        if (isValidParent && canHaveChildren) {
          result.push({ folder: node, depth: node.depth });
        }

        traverse(node.children);
      });
    }

    traverse(folderTree);
    return result;
  }, [folders, folderTree, folder, isEditMode]);

  // Get current parent folder name
  const currentParentName = useMemo(() => {
    if (!parentId) return null;
    return folders.find(f => f.id === parentId)?.name || null;
  }, [parentId, folders]);

  const privateFolderIds = useMemo(
    () => collectPrivateFolderIds(folders),
    [folders],
  );
  const isHideInAllDisabled =
    isPrivate || Boolean(parentId && privateFolderIds.has(parentId));

  let hideInAllTrackClassName = 'bg-border';
  let hideInAllThumbClassName = 'translate-x-0';
  if (hideInAll && !isHideInAllDisabled) {
    hideInAllTrackClassName = 'bg-primary/80';
    hideInAllThumbClassName = 'translate-x-5';
  }

  if (!isOpen) return null;

  const submitFolder = async (skipDuplicateCheck: boolean) => {
    if (!name.trim() || isSubmitting) {
      return;
    }

    // Check for duplicate folder name (only when creating or renaming)
    // 检查文件夹名称是否重复（仅在创建或重命名时）
    if (!skipDuplicateCheck) {
      const trimmedName = name.trim();
      const isDuplicate = folders.some(
        (item) =>
          item.name === trimmedName && (!isEditMode || item.id !== folder?.id),
      );

      if (isDuplicate) {
        setShowDuplicateConfirm(true);
        return;
      }
    }

    let isChangingPrivateState = isPrivate;
    if (isEditMode) {
      isChangingPrivateState = folder?.isPrivate !== isPrivate;
    }
    if (
      isChangingPrivateState &&
      securityStatus.configured &&
      !securityStatus.unlocked
    ) {
      setShowUnlockModal(true);
      return;
    }

    const requestSessionId = sessionIdRef.current;
    setIsSubmitting(true);
    try {
      await saveFolder(requestSessionId);
    } catch (error) {
      console.error('Failed to save folder:', error);
      if (isCurrentSession(requestSessionId)) {
        showToast(
          t('folder.saveFailed', 'Failed to save folder. Please try again.'),
          'error',
        );
      }
    } finally {
      if (isCurrentSession(requestSessionId)) {
        setIsSubmitting(false);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitFolder(false);
  };

  const handleDuplicateConfirm = () => {
    setShowDuplicateConfirm(false);
    void submitFolder(true);
  };

  const handleUnlock = async () => {
    if (!unlockPassword.trim()) {
      showToast(t('folder.masterPasswordRequired'), 'error');
      return;
    }

    const requestSessionId = sessionIdRef.current;
    setUnlocking(true);
    try {
      const result = await window.api.security.unlock(unlockPassword);
      if (!isCurrentSession(requestSessionId)) {
        return;
      }
      if (result.success) {
        showToast(t('folder.unlockSuccess'), 'success');
        setSecurityStatus({ ...securityStatus, unlocked: true });
        setShowUnlockModal(false);
        setUnlockPassword('');
        // 解锁后继续保存
        setIsSubmitting(true);
        try {
          await saveFolder(requestSessionId);
        } catch (error) {
          console.error('Failed to save folder:', error);
          if (isCurrentSession(requestSessionId)) {
            showToast(
              t('folder.saveFailed', 'Failed to save folder. Please try again.'),
              'error',
            );
          }
        } finally {
          if (isCurrentSession(requestSessionId)) {
            setIsSubmitting(false);
          }
        }
      } else {
        showToast(t('folder.wrongPassword'), 'error');
      }
    } catch (error) {
      if (isCurrentSession(requestSessionId)) {
        showToast(t('folder.unlockFailed'), 'error');
      }
    } finally {
      if (isCurrentSession(requestSessionId)) {
        setUnlocking(false);
      }
    }
  };

  const handleDelete = async () => {
    if (!folder) {
      return;
    }

    // 检查文件夹内是否有 prompt
    const count = prompts.filter((p) => p.folderId === folder.id).length;
    setPromptsInFolder(count);

    if (count > 0) {
      // 有内容，显示自定义删除选项弹窗
      setShowDeleteOptions(true);
    } else {
      // 空文件夹，直接删除
      if (folder.isPrivate && securityStatus.configured) {
        setShowDeleteConfirm(true);
      } else {
        const requestSessionId = sessionIdRef.current;
        try {
          await deleteFolder(folder.id);
          if (isCurrentSession(requestSessionId)) {
            showToast(t('folder.folderDeleted'), 'success');
            onClose();
          }
        } catch (error) {
          console.error('Failed to delete folder:', error);
          if (isCurrentSession(requestSessionId)) {
            showToast(t('folder.deleteFailed'), 'error');
          }
        }
      }
    }
  };

  const handleDeleteWithOptions = async () => {
    if (!folder) {
      return;
    }

    // 私密文件夹需要验证主密码
    if (folder.isPrivate && securityStatus.configured) {
      setShowDeleteOptions(false);
      setShowDeleteConfirm(true);
      return;
    }

    await executeDelete(sessionIdRef.current);
  };

  const executeDelete = async (requestSessionId: number) => {
    if (!folder) {
      return;
    }

    const targetFolderId = folder.id;
    try {
      if (deleteMode === 'all-content') {
        // 删除文件夹及所有内部 prompt
        const folderPrompts = prompts.filter(
          (p) => p.folderId === targetFolderId,
        );
        for (const prompt of folderPrompts) {
          await deletePrompt(prompt.id);
        }
        await deleteFolder(targetFolderId);
        if (isCurrentSession(requestSessionId)) {
          showToast(
            t('folder.deletedWithPrompts', { count: folderPrompts.length }),
            'success',
          );
        }
      } else {
        // 仅删除文件夹，保留 prompt 并解除关联
        const folderPrompts = prompts.filter(
          (p) => p.folderId === targetFolderId,
        );
        for (const prompt of folderPrompts) {
          await updatePrompt(prompt.id, { folderId: undefined });
        }
        await deleteFolder(targetFolderId);
        if (isCurrentSession(requestSessionId)) {
          showToast(
            t('folder.deletedMovedPrompts', { count: folderPrompts.length }),
            'success',
          );
        }
      }
      if (isCurrentSession(requestSessionId)) {
        setShowDeleteOptions(false);
        setShowDeleteConfirm(false);
        onClose();
      }
    } catch (error) {
      console.error('Failed to delete folder:', error);
      if (isCurrentSession(requestSessionId)) {
        showToast(t('folder.deleteFailed'), 'error');
      }
    }
  };

  const handleDeleteConfirm = async () => {
    if (!folder) {
      return;
    }
    if (!deletePassword.trim()) {
      showToast(t('folder.masterPasswordRequired'), 'error');
      return;
    }
    const requestSessionId = sessionIdRef.current;
    setDeleting(true);
    try {
      const result = await window.api.security.unlock(deletePassword);
      if (!isCurrentSession(requestSessionId)) {
        return;
      }
      if (result.success) {
        await executeDelete(requestSessionId);
        if (isCurrentSession(requestSessionId)) {
          setDeletePassword('');
        }
      } else {
        showToast(t('folder.wrongPasswordCannotDelete'), 'error');
      }
    } catch (error) {
      if (isCurrentSession(requestSessionId)) {
        showToast(t('folder.deleteFailed'), 'error');
      }
    } finally {
      if (isCurrentSession(requestSessionId)) {
        setDeleting(false);
      }
    }
  };

  const modalContent = (
    <>
      <div className="fixed inset-0 z-50 flex items-center justify-center">
        {/* 背景遮罩 */}
        <div
          data-testid="folder-modal-backdrop"
          role="presentation"
          aria-hidden="true"
          className="absolute inset-0 bg-black/50"
          onClick={onClose}
        />

        {/* 弹窗内容 */}
        <div className="relative app-wallpaper-panel-strong rounded-xl w-full max-w-2xl mx-4 border border-border flex flex-col max-h-[85vh]">
        {/* 标题栏 */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <h2 className="text-lg font-semibold">
            {isEditMode ? t('folder.edit', '编辑文件夹') : t('folder.new', '新建文件夹')}
          </h2>
          <button
            type="button"
            aria-label={t('common.close', '关闭')}
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-muted transition-colors"
          >
            <XIcon aria-hidden="true" className="w-5 h-5 text-muted-foreground" />
          </button>
        </div>

        {/* 表单 */}
        <form onSubmit={handleSubmit} className="flex-1 flex flex-col min-h-0">
          <div className="flex-1 overflow-y-auto p-5 space-y-5 min-h-0">
          {/* 图标选择 */}
          <div>
            <label className="block text-sm font-medium mb-2">{t('folder.icon', '图标')}</label>

            {/* Tab 切换 */}
            <div className="flex gap-1 mb-3 p-1 bg-muted rounded-lg">
              <button
                type="button"
                onClick={() => setIconMode('emoji')}
                className={`flex-1 px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                  iconMode === 'emoji'
                    ? 'app-wallpaper-surface-strong text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Emoji
              </button>
              <button
                type="button"
                onClick={() => setIconMode('icon')}
                className={`flex-1 px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                  iconMode === 'icon'
                    ? 'app-wallpaper-surface-strong text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Icon
              </button>
            </div>

            <div className="max-h-48 overflow-y-auto space-y-3 pr-2">
              {iconMode === 'emoji' ? (
                FOLDER_ICON_CATEGORIES.map((category) => (
                  <div key={category.name}>
                    <div className="text-xs text-muted-foreground mb-1.5">{category.name}</div>
                    <div className="flex flex-wrap gap-1.5">
                      {category.icons.map((emoji) => (
                        <button
                          key={emoji}
                          type="button"
                          onClick={() => setIcon(emoji)}
                          className={`w-9 h-9 rounded-lg text-lg flex items-center justify-center transition-colors ${
                            icon === emoji
                              ? 'bg-primary text-white'
                              : 'bg-muted hover:bg-muted/80'
                          }`}
                        >
                          {emoji}
                        </button>
                      ))}
                    </div>
                  </div>
                ))
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { name: 'folder', Icon: FolderIconLucide }, { name: 'folder-open', Icon: FolderOpen }, { name: 'book-open', Icon: BookOpen }, { name: 'book-marked', Icon: BookMarked },
                    { name: 'code', Icon: Code }, { name: 'database', Icon: Database }, { name: 'file-text', Icon: FileText }, { name: 'image', Icon: Image }, { name: 'music', Icon: Music }, { name: 'video', Icon: Video },
                    { name: 'archive', Icon: Archive }, { name: 'package', Icon: Package }, { name: 'briefcase', Icon: Briefcase }, { name: 'graduation-cap', Icon: GraduationCap },
                    { name: 'palette', Icon: Palette }, { name: 'rocket', Icon: Rocket }, { name: 'heart', Icon: Heart }, { name: 'star', Icon: Star }, { name: 'zap', Icon: Zap }, { name: 'coffee', Icon: Coffee },
                    { name: 'home', Icon: Home }, { name: 'settings', Icon: Settings }, { name: 'bug', Icon: Bug }, { name: 'calendar', Icon: Calendar }, { name: 'camera', Icon: Camera },
                    { name: 'check-circle', Icon: CheckCircle }, { name: 'circle', Icon: Circle }, { name: 'cloud', Icon: Cloud }, { name: 'cpu', Icon: Cpu }, { name: 'credit-card', Icon: CreditCard },
                    { name: 'crown', Icon: Crown }, { name: 'flame', Icon: Flame }, { name: 'gamepad-2', Icon: Gamepad2 }, { name: 'gift', Icon: Gift }, { name: 'globe', Icon: Globe }, { name: 'hammer', Icon: Hammer },
                    { name: 'headphones', Icon: Headphones }, { name: 'inbox', Icon: Inbox }, { name: 'key', Icon: Key }, { name: 'layers', Icon: Layers }, { name: 'lightbulb', Icon: Lightbulb },
                    { name: 'mail', Icon: Mail }, { name: 'map', Icon: Map }, { name: 'message-square', Icon: MessageSquare }, { name: 'monitor', Icon: Monitor }, { name: 'moon', Icon: Moon },
                    { name: 'newspaper', Icon: Newspaper }, { name: 'pen-tool', Icon: PenTool }, { name: 'phone', Icon: Phone }, { name: 'pizza', Icon: Pizza }, { name: 'plane', Icon: Plane },
                    { name: 'play', Icon: Play }, { name: 'search', Icon: Search }, { name: 'shield', Icon: Shield }, { name: 'shopping-cart', Icon: ShoppingCart }, { name: 'smartphone', Icon: Smartphone },
                    { name: 'sparkles', Icon: Sparkles }, { name: 'sun', Icon: Sun }, { name: 'tag', Icon: Tag }, { name: 'target', Icon: Target }, { name: 'terminal', Icon: Terminal }, { name: 'trash-2', Icon: Trash2 },
                    { name: 'trophy', Icon: Trophy }, { name: 'truck', Icon: Truck }, { name: 'tv', Icon: Tv }, { name: 'upload', Icon: Upload }, { name: 'users', Icon: Users }, { name: 'wallet', Icon: Wallet },
                    { name: 'watch', Icon: Watch }, { name: 'wrench', Icon: Wrench },
                  ].map(({ name, Icon }) => (
	                    <button
	                      key={name}
	                      type="button"
	                      aria-label={t('folder.iconOption', {
	                        defaultValue: `${name} icon`,
	                        name,
	                      })}
	                      aria-pressed={icon === `icon:${name}`}
	                      onClick={() => setIcon(`icon:${name}`)}
	                      className={`w-9 h-9 rounded-lg flex items-center justify-center transition-colors ${
	                        icon === `icon:${name}`
	                          ? 'bg-primary text-white'
	                          : 'bg-muted hover:bg-muted/80 text-foreground'
	                      }`}
	                    >
	                      <Icon aria-hidden="true" className="w-5 h-5" />
	                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* 名称输入 */}
          <div>
            <label className="block text-sm font-medium mb-2">{t('folder.name', '名称')}<span className="ml-1 text-destructive">*</span></label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('folder.namePlaceholder', '输入文件夹名称')}
              className="w-full h-10 px-3 rounded-lg bg-muted border-0 text-sm placeholder:text-muted-foreground/50"
              autoFocus
            />
          </div>

          {/* 父级文件夹选择 (Issue #14) */}
          <div>
            <label className="block text-sm font-medium mb-2">{t('folder.parentFolder', '父级文件夹')}</label>
            <div className="relative">
              <button
                type="button"
                aria-expanded={showParentSelect}
                onClick={() => setShowParentSelect(!showParentSelect)}
                className="w-full h-10 px-3 rounded-lg bg-muted border-0 text-sm text-left flex items-center justify-between hover:bg-muted/80 transition-colors"
              >
                <span className={currentParentName ? 'text-foreground' : 'text-muted-foreground/50'}>
                  {currentParentName || t('folder.noParent', '无（根目录）')}
                </span>
                <ChevronRightIcon aria-hidden="true" className={`w-4 h-4 text-muted-foreground transition-transform ${showParentSelect ? 'rotate-90' : ''}`} />
              </button>

              {showParentSelect && (
                <div className="absolute z-10 top-full left-0 right-0 mt-1 bg-popover border border-border rounded-lg shadow-lg max-h-48 overflow-y-auto">
                  {/* 根目录选项 */}
                  <button
                    type="button"
                    onClick={() => {
                      setParentId(undefined);
                      setShowParentSelect(false);
                    }}
                    className={`w-full rounded-md px-3 py-2 text-left text-sm hover:bg-muted transition-colors flex items-center gap-2 ${
                      !parentId ? 'bg-primary/10 text-primary' : ''
                    }`}
                  >
                    <FolderIconLucide aria-hidden="true" className="w-4 h-4" />
                    {t('folder.noParent', '无（根目录）')}
                  </button>

                  {/* 可用的父级文件夹 */}
                  {getAvailableParents.map(({ folder: f, depth }) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => {
                        setParentId(f.id);
                        setShowParentSelect(false);
                      }}
                      className={`w-full rounded-md px-3 py-2 text-left text-sm hover:bg-muted transition-colors flex items-center gap-2 ${
                        parentId === f.id ? 'bg-primary/10 text-primary' : ''
                      }`}
                      style={{ paddingLeft: `${(depth + 1) * 12 + 12}px` }}
                    >
                      <span className="flex items-center justify-center w-5 h-5">
                        {renderFolderIcon(f.icon)}
                      </span>
                      <span className="truncate">{f.name}</span>
                    </button>
                  ))}

                  {getAvailableParents.length === 0 && (
                    <div className="px-3 py-2 text-sm text-muted-foreground">
                      {t('folder.noAvailableParents', '没有可用的父级文件夹')}
                    </div>
                  )}
                </div>
              )}
            </div>
            <p className="text-xs text-muted-foreground mt-1">
              {t('folder.parentHint', '最多支持 {{depth}} 层嵌套', { depth: MAX_FOLDER_DEPTH })}
            </p>
          </div>

          {/* 隐私设置 */}
          <div className="space-y-3">
            <button
              type="button"
              onClick={() => {
                if (!securityStatus.configured) {
                  showToast(t('folder.privateNeedPassword'), 'error');
                  setIsPrivate(false);
                  return;
                }
                setIsPrivate((v) => !v);
              }}
              className="w-full flex items-center justify-between rounded-lg border border-border bg-muted/60 hover:bg-muted px-3 py-2 transition-colors"
            >
              <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                <LockIcon aria-hidden="true" className="w-3.5 h-3.5 text-muted-foreground" />
                {t('folder.setPrivate', '设为私密文件夹')}
              </span>
              <span
                className={`relative inline-flex h-5 w-10 items-center rounded-full transition-colors ${
                  isPrivate ? 'bg-primary/80' : 'bg-border'
                }`}
                aria-hidden="true"
              >
                <span
                  className={`absolute left-0.5 h-4 w-4 rounded-full app-wallpaper-surface-strong shadow transition-transform ${
                    isPrivate ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </span>
            </button>

            {isPrivate && (
              <div className="pl-6 animate-in fade-in slide-in-from-top-2 duration-base">
                {!securityStatus.configured ? (
                  <p className="text-xs text-destructive">{t('folder.privateNeedPasswordInline', '请到"设置 - 安全"设置主密码后再开启私密。')}</p>
                ) : (
                  <p className="text-xs text-muted-foreground">{t('folder.privateHint', '保存后此文件夹内容将加密存储，进入时需要验证密码。')}</p>
                )}
              </div>
            )}
          </div>

          {/* 全部视图显示设置 */}
          <div className="space-y-2">
            <button
              type="button"
              disabled={isHideInAllDisabled}
              aria-pressed={hideInAll && !isHideInAllDisabled}
              onClick={() => {
                if (isHideInAllDisabled) {
                  return;
                }
                setHideInAll((prev) => !prev);
              }}
              className="w-full flex items-center justify-between rounded-lg border border-border bg-muted/60 hover:bg-muted px-3 py-2 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
            >
              <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                <EyeOffIcon aria-hidden="true" className="w-3.5 h-3.5 text-muted-foreground" />
                {t('folder.hideInAllAction', 'Hide in All Prompts')}
              </span>
              <span
                className={`relative inline-flex h-5 w-10 items-center rounded-full transition-colors ${hideInAllTrackClassName}`}
                aria-hidden="true"
              >
                <span
                  className={`absolute left-0.5 h-4 w-4 rounded-full app-wallpaper-surface-strong shadow transition-transform ${hideInAllThumbClassName}`}
                />
              </span>
            </button>
            <p className="pl-1 text-xs text-muted-foreground">
              {isHideInAllDisabled &&
                t(
                  'folder.hideInAllPrivateDisabled',
                  'Private folders are already hidden in All Prompts',
                )}
              {!isHideInAllDisabled &&
                t(
                  'folder.hideInAllHint',
                  'Prompts in this folder and its subfolders will be hidden in the default All Prompts view, while remaining accessible directly in the folder.',
                )}
            </p>
          </div>

          </div>
          {/* 操作按钮 */}
          <div className="flex items-center justify-between px-5 pb-5 pt-3 border-t border-border app-wallpaper-surface">
            {isEditMode ? (
              <button
                type="button"
                onClick={handleDelete}
                className="flex items-center gap-2 h-10 px-4 rounded-lg bg-destructive/10 text-destructive hover:bg-destructive/20 transition-colors text-sm"
              >
                <TrashIcon aria-hidden="true" className="w-4 h-4" />
                {t('folder.delete', '删除')}
              </button>
            ) : (
              <div />
            )}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={onClose}
                className="h-10 px-4 rounded-lg bg-muted text-sm hover:bg-muted/80 transition-colors"
              >
                {t('common.cancel', '取消')}
              </button>
              <button
                type="submit"
                disabled={!name.trim() || isSubmitting}
                className="h-10 px-5 rounded-lg bg-primary text-white text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50"
              >
                {isSubmitting ? t('common.saving', '保存中...') : t('common.save', '保存')}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>

    {/* 解锁主密码弹窗 */}
    {showUnlockModal && (
      <div className="fixed inset-0 z-[60] flex items-center justify-center">
        <div
          data-testid="folder-unlock-backdrop"
          role="presentation"
          aria-hidden="true"
          className="absolute inset-0 bg-black/50"
          onClick={() => setShowUnlockModal(false)}
        />
        <div className="relative app-wallpaper-panel-strong rounded-xl w-full max-w-sm mx-4 p-5 border border-border space-y-4">
          <h3 className="text-base font-semibold">{t('folder.unlockTitle', '输入主密码')}</h3>
          <p className="text-xs text-muted-foreground">{t('folder.unlockDesc', '保存私密文件夹前需要先解锁主密码')}</p>
          <input
            type="password"
            value={unlockPassword}
            onChange={(e) => setUnlockPassword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleUnlock();
            }}
            placeholder={t('folder.unlockPlaceholder', '请输入主密码')}
            className="w-full h-10 px-3 rounded-lg bg-muted border-0 text-sm placeholder:text-muted-foreground/50"
            autoFocus
          />
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={() => {
                setShowUnlockModal(false);
                setUnlockPassword('');
              }}
              className="h-9 px-4 rounded-lg bg-muted text-sm hover:bg-muted/80 transition-colors"
            >
              {t('common.cancel', '取消')}
            </button>
            <button
              type="button"
              onClick={handleUnlock}
              disabled={unlocking}
              className="h-9 px-4 rounded-lg bg-primary text-white text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50"
            >
              {unlocking ? t('folder.unlocking', '解锁中...') : t('settings.unlock', '解锁')}
            </button>
          </div>
        </div>
      </div>
    )}

    {/* 删除选项弹窗 */}
    {showDeleteOptions && (
      <div className="fixed inset-0 z-[60] flex items-center justify-center">
        <div
          data-testid="folder-delete-options-backdrop"
          role="presentation"
          aria-hidden="true"
          className="absolute inset-0 bg-black/50"
          onClick={() => setShowDeleteOptions(false)}
        />
        <div className="relative app-wallpaper-panel-strong rounded-xl w-full max-w-md mx-4 p-5 border border-border space-y-4">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-lg bg-destructive/10">
              <AlertTriangleIcon aria-hidden="true" className="w-5 h-5 text-destructive" />
            </div>
            <div className="flex-1">
              <h3 className="text-base font-semibold">{t('folder.deleteTitle', '删除文件夹「{{name}}」', { name: folder?.name || '' })}</h3>
              <p className="text-sm text-muted-foreground mt-1">
                {t('folder.containsPrompts', '此文件夹包含 {{count}} 个提示词', { count: promptsInFolder })}
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setDeleteMode('folder-only')}
              className={`w-full flex items-start gap-3 p-3 rounded-lg border transition-colors ${
                deleteMode === 'folder-only'
                  ? 'border-primary bg-primary/5'
                  : 'border-border hover:bg-muted/50'
              }`}
            >
              <div className="mt-0.5">
                <div className={`w-4 h-4 rounded-full border-2 flex items-center justify-center ${
                  deleteMode === 'folder-only' ? 'border-primary' : 'border-muted-foreground/30'
                }`}>
                  {deleteMode === 'folder-only' && (
                    <div className="w-2 h-2 rounded-full bg-primary" />
                  )}
                </div>
              </div>
              <div className="flex-1 text-left">
                <div className="text-sm font-medium">{t('folder.deleteFolderOnly', '仅删除文件夹')}</div>
                <div className="text-xs text-muted-foreground mt-0.5">
                  {t('folder.deleteFolderOnlyDesc', '保留 {{count}} 个提示词，移至根目录', { count: promptsInFolder })}
                </div>
              </div>
            </button>

            <button
              type="button"
              onClick={() => setDeleteMode('all-content')}
              className={`w-full flex items-start gap-3 p-3 rounded-lg border transition-colors ${
                deleteMode === 'all-content'
                  ? 'border-destructive bg-destructive/5'
                  : 'border-border hover:bg-muted/50'
              }`}
            >
              <div className="mt-0.5">
                <div className={`w-4 h-4 rounded-full border-2 flex items-center justify-center ${
                  deleteMode === 'all-content' ? 'border-destructive' : 'border-muted-foreground/30'
                }`}>
                  {deleteMode === 'all-content' && (
                    <div className="w-2 h-2 rounded-full bg-destructive" />
                  )}
                </div>
              </div>
              <div className="flex-1 text-left">
                <div className="text-sm font-medium text-destructive">{t('folder.deleteAllContent', '删除所有内容')}</div>
                <div className="text-xs text-muted-foreground mt-0.5">
                  {t('folder.deleteAllContentDesc', '删除文件夹及内部所有 {{count}} 个提示词', { count: promptsInFolder })}
                </div>
              </div>
            </button>
          </div>

          <div className="flex gap-2 justify-end pt-2">
            <button
              type="button"
              onClick={() => {
                setShowDeleteOptions(false);
                setDeleteMode('folder-only');
              }}
              className="h-9 px-4 rounded-lg bg-muted text-sm hover:bg-muted/80 transition-colors"
            >
              {t('common.cancel', '取消')}
            </button>
            <button
              type="button"
              onClick={handleDeleteWithOptions}
              className={`h-9 px-4 rounded-lg text-white text-sm font-medium transition-colors ${
                deleteMode === 'all-content'
                  ? 'bg-destructive hover:bg-destructive/90'
                  : 'bg-primary hover:bg-primary/90'
              }`}
            >
              {t('folder.confirmDelete', '确认删除')}
            </button>
          </div>
        </div>
      </div>
    )}

    {/* 重复名称确认弹窗 */}
    {showDuplicateConfirm && (
      <div className="fixed inset-0 z-[60] flex items-center justify-center">
        <div
          data-testid="folder-duplicate-backdrop"
          role="presentation"
          aria-hidden="true"
          className="absolute inset-0 bg-black/50"
          onClick={() => setShowDuplicateConfirm(false)}
        />
        <div className="relative app-wallpaper-panel-strong rounded-xl w-full max-w-sm mx-4 p-5 border border-border space-y-4">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-lg bg-primary/10">
              <AlertTriangleIcon aria-hidden="true" className="w-5 h-5 text-primary" />
            </div>
            <div className="flex-1">
              <h3 className="text-base font-semibold">{t('folder.duplicateTitle', '文件夹名称已存在')}</h3>
              <p className="text-sm text-muted-foreground mt-1">
                {t('folder.duplicateDesc', '已存在名为「{{name}}」的文件夹，是否仍要创建？', { name: name.trim() })}
              </p>
            </div>
          </div>
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={() => setShowDuplicateConfirm(false)}
              className="h-9 px-4 rounded-lg bg-muted text-sm hover:bg-muted/80 transition-colors"
            >
              {t('common.cancel', '取消')}
            </button>
            <button
              type="button"
              onClick={handleDuplicateConfirm}
              className="h-9 px-4 rounded-lg bg-primary text-white text-sm font-medium hover:bg-primary/90 transition-colors"
            >
              {t('folder.confirmCreate', '确认创建')}
            </button>
          </div>
        </div>
      </div>
    )}

    {/* 删除私密文件夹确认弹窗 */}
    {showDeleteConfirm && (
      <div className="fixed inset-0 z-[60] flex items-center justify-center">
        <div
          data-testid="folder-delete-private-backdrop"
          role="presentation"
          aria-hidden="true"
          className="absolute inset-0 bg-black/50"
          onClick={() => setShowDeleteConfirm(false)}
        />
        <div className="relative app-wallpaper-panel-strong rounded-xl w-full max-w-sm mx-4 p-5 border border-border space-y-4">
          <h3 className="text-base font-semibold text-destructive">{t('folder.deletePrivateTitle', '删除私密文件夹')}</h3>
          <p className="text-xs text-muted-foreground">
            {t('folder.deletePrivateDesc', '此操作将删除文件夹「{{name}}」及其内的所有加密内容，请输入主密码确认', { name: folder?.name || '' })}
          </p>
          <input
            type="password"
            value={deletePassword}
            onChange={(e) => setDeletePassword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleDeleteConfirm();
            }}
            placeholder={t('folder.unlockPlaceholder', '请输入主密码')}
            className="w-full h-10 px-3 rounded-lg bg-muted border-0 text-sm placeholder:text-muted-foreground/50"
            autoFocus
          />
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={() => {
                setShowDeleteConfirm(false);
                setDeletePassword('');
              }}
              className="h-9 px-4 rounded-lg bg-muted text-sm hover:bg-muted/80 transition-colors"
            >
              {t('common.cancel', '取消')}
            </button>
            <button
              type="button"
              onClick={handleDeleteConfirm}
              disabled={deleting}
              className="h-9 px-4 rounded-lg bg-destructive text-white text-sm font-medium hover:bg-destructive/90 transition-colors disabled:opacity-50"
            >
              {deleting ? t('folder.deleting', '删除中...') : t('folder.confirmDelete', '确认删除')}
            </button>
          </div>
        </div>
      </div>
      )}
    </>
  );

  return createPortal(modalContent, document.body);
}
