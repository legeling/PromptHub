import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, PromptSummary } from "@prompthub/shared/types";

import { PromptListEmptyState } from "../../../src/renderer/components/prompt/PromptListEmptyState";
import { useFolderStore } from "../../../src/renderer/stores/folder.store";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { useUIStore } from "../../../src/renderer/stores/ui.store";
import { renderWithI18n } from "../../helpers/i18n";

const TIMESTAMP_ISO = "2026-12-11T00:00:00.000Z";

function createFolder(
  id: string,
  name: string,
  overrides: Partial<Folder> = {},
): Folder {
  return {
    id,
    name,
    order: 0,
    isPrivate: false,
    hideInAll: false,
    createdAt: TIMESTAMP_ISO,
    updatedAt: TIMESTAMP_ISO,
    ...overrides,
  };
}

function createPrompt(
  id: string,
  title: string,
  folderId: string | null,
): PromptSummary {
  return {
    id,
    title,
    description: "",
    tags: [],
    folderId,
    promptType: "text",
    isFavorite: false,
    isPinned: false,
    usageCount: 0,
    version: 1,
    currentVersion: 1,
    createdAt: TIMESTAMP_ISO,
    updatedAt: TIMESTAMP_ISO,
  };
}

describe("PromptListEmptyState", () => {
  beforeEach(() => {
    usePromptStore.setState({
      prompts: [],
      searchQuery: "",
      filterTags: [],
      promptTypeFilter: "all",
    } as Partial<ReturnType<typeof usePromptStore.getState>>);
    useFolderStore.setState({
      folders: [],
      selectedFolderId: null,
    } as Partial<ReturnType<typeof useFolderStore.getState>>);
    useUIStore.setState({
      showHiddenFoldersInAll: false,
    } as Partial<ReturnType<typeof useUIStore.getState>>);
  });

  it("explains filtered emptiness and clears all three filter sources", async () => {
    usePromptStore.setState({
      searchQuery: "alpha",
      filterTags: ["demo"],
    } as Partial<ReturnType<typeof usePromptStore.getState>>);
    useFolderStore.setState({
      selectedFolderId: "folder-1",
    } as Partial<ReturnType<typeof useFolderStore.getState>>);

    await renderWithI18n(<PromptListEmptyState />, { language: "en" });

    expect(
      screen.getByText("No prompts match the current filters"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));

    expect(usePromptStore.getState().searchQuery).toBe("");
    expect(usePromptStore.getState().filterTags).toEqual([]);
    expect(useFolderStore.getState().selectedFolderId).toBeNull();
  });

  it("offers creation through the existing shortcut event when the library is empty", async () => {
    const listener = vi.fn();
    window.addEventListener("shortcut:newPrompt", listener);

    await renderWithI18n(<PromptListEmptyState />, { language: "en" });

    expect(
      screen.getByText("No prompts yet — create your first one"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New Prompt" }));
    expect(listener).toHaveBeenCalledTimes(1);

    window.removeEventListener("shortcut:newPrompt", listener);
  });

  it("treats folder selection alone as an active filter", async () => {
    useFolderStore.setState({
      selectedFolderId: "folder-9",
    } as Partial<ReturnType<typeof useFolderStore.getState>>);

    await renderWithI18n(<PromptListEmptyState />, { language: "en" });

    expect(
      screen.getByRole("button", { name: "Clear filters" }),
    ).toBeInTheDocument();
  });

  it("clears a prompt type filter instead of claiming the library is empty", async () => {
    usePromptStore.setState({ promptTypeFilter: "image" });
    await renderWithI18n(<PromptListEmptyState />, { language: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(usePromptStore.getState().promptTypeFilter).toBe("all");
  });

  it("offers a one-click reveal action when all prompts live in hidden folders without counting private folders", async () => {
    useFolderStore.setState({
      folders: [
        createFolder("folder-hidden", "Archived", { hideInAll: true }),
        createFolder("folder-private", "Secret", {
          isPrivate: true,
          hideInAll: true,
        }),
      ],
      selectedFolderId: null,
    } as Partial<ReturnType<typeof useFolderStore.getState>>);
    usePromptStore.setState({
      prompts: [
        createPrompt("prompt-hidden-1", "Hidden One", "folder-hidden"),
        createPrompt("prompt-hidden-2", "Hidden Two", "folder-hidden"),
        createPrompt("prompt-private-1", "Private One", "folder-private"),
      ],
    } as Partial<ReturnType<typeof usePromptStore.getState>>);

    await renderWithI18n(<PromptListEmptyState />, { language: "zh" });

    expect(
      screen.getByText("当前视图暂无可见提示词，另有 2 条位于已隐藏文件夹中"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "临时显示已隐藏文件夹" }));
    expect(useUIStore.getState().showHiddenFoldersInAll).toBe(true);
  });

  it("never leaks private-only folder counts in the hidden-folder empty state", async () => {
    useFolderStore.setState({
      folders: [
        createFolder("folder-private", "Secret", {
          isPrivate: true,
          hideInAll: true,
        }),
      ],
      selectedFolderId: null,
    } as Partial<ReturnType<typeof useFolderStore.getState>>);
    usePromptStore.setState({
      prompts: [createPrompt("prompt-private-1", "Private One", "folder-private")],
    } as Partial<ReturnType<typeof usePromptStore.getState>>);

    await renderWithI18n(<PromptListEmptyState />, { language: "en" });

    expect(
      screen.getByText("No prompts yet — create your first one"),
    ).toBeInTheDocument();
  });
});
