import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TagManagerModal } from "../../../src/renderer/components/prompt/TagManagerModal";
import * as confirmationModule from "../../../src/renderer/components/ui/confirmation";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

/**
 * 创建可手动控制 resolve/reject 时机的延迟 Promise，用于稳定复现慢请求竞态。
 *
 * @returns 可控延迟 Promise 对象
 * @throws {never} 本函数不主动抛出异常
 */
function createDeferred<T>(): Deferred<T> {
  let resolveFn: (value: T | PromiseLike<T>) => void = () => {};
  let rejectFn: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return {
    promise,
    resolve: resolveFn,
    reject: rejectFn,
  };
}

const showToastMock = vi.fn();

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast: showToastMock }),
}));

describe("TagManagerModal", () => {
  beforeEach(() => {
    installWindowMocks();
    showToastMock.mockReset();
    useSettingsStore.setState({
      promptTagCatalog: [],
      tagFilterMode: "multi",
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);
    usePromptStore.setState({
      filterTags: [],
      prompts: [],
    } as Partial<ReturnType<typeof usePromptStore.getState>>);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads prompt tags when opened in prompt mode", async () => {
    const getAllTags = vi.fn().mockResolvedValue(["alpha", "beta"]);

    installWindowMocks({
      api: {
        prompt: {
          getAllTags,
        },
      },
    });

    await act(async () => {
      await renderWithI18n(
        <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
        { language: "en" },
      );
    });

    await waitFor(() => {
      expect(getAllTags).toHaveBeenCalled();
      expect(screen.getByText("alpha")).toBeInTheDocument();
      expect(screen.getByText("beta")).toBeInTheDocument();
    });

    expect(screen.getByRole("textbox", { name: "Filter by tag" })).toHaveValue(
      "",
    );
  });

  it("manages only user skill tags and renames matching skills", async () => {
    const updateSkillMock = vi.fn(
      async (id: string, data: { tags?: string[] }) => {
        useSkillStore.setState((state) => ({
          skills: state.skills.map((skill) =>
            skill.id === id
              ? {
                  ...skill,
                  tags: data.tags ?? skill.tags,
                }
              : skill,
          ),
        }));

        return (
          useSkillStore.getState().skills.find((skill) => skill.id === id) ??
          null
        );
      },
    );

    useSkillStore.setState({
      skills: [
        {
          id: "skill-1",
          name: "first-skill",
          protocol_type: "skill",
          tags: ["git", "writing"],
          original_tags: [],
          is_favorite: false,
          created_at: 1,
          updated_at: 1,
        },
        {
          id: "skill-2",
          name: "second-skill",
          protocol_type: "skill",
          tags: ["git"],
          original_tags: [],
          is_favorite: false,
          created_at: 2,
          updated_at: 2,
        },
        {
          id: "skill-3",
          name: "registry-skill",
          protocol_type: "skill",
          tags: ["official"],
          original_tags: ["official"],
          registry_slug: "official-skill",
          is_favorite: false,
          created_at: 3,
          updated_at: 3,
        },
      ],
      updateSkill: updateSkillMock,
    } as Partial<ReturnType<typeof useSkillStore.getState>>);

    await act(async () => {
      await renderWithI18n(
        <TagManagerModal isOpen onClose={vi.fn()} resourceType="skill" />,
        { language: "en" },
      );
    });

    expect(screen.getByText("git")).toBeInTheDocument();
    expect(screen.getByText("writing")).toBeInTheDocument();
    expect(screen.queryByText("official")).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Edit git"));

    const input = screen.getByRole("textbox", { name: "Edit git" });
    fireEvent.change(input, { target: { value: "engineering" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(updateSkillMock).toHaveBeenCalledTimes(2);
    });

    expect(updateSkillMock).toHaveBeenNthCalledWith(1, "skill-1", {
      tags: ["engineering", "writing"],
    });
    expect(updateSkillMock).toHaveBeenNthCalledWith(2, "skill-2", {
      tags: ["engineering"],
    });

    await waitFor(() => {
      expect(screen.getByText("engineering")).toBeInTheDocument();
    });
  });

  it("creates a new prompt tag through the manager", async () => {
    const getAllTags = vi.fn().mockResolvedValue(["alpha"]);

    installWindowMocks({
      api: {
        prompt: {
          getAllTags,
        },
        settings: {
          set: vi.fn().mockResolvedValue(undefined),
          get: vi.fn().mockResolvedValue({}),
        },
      },
    });

    await act(async () => {
      await renderWithI18n(
        <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
        { language: "en" },
      );
    });

    await waitFor(() => {
      expect(screen.getByText("alpha")).toBeInTheDocument();
    });

    fireEvent.change(
      screen.getByRole("textbox", { name: "Enter new tag and press Enter" }),
      {
        target: { value: "beta" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => {
      expect(useSettingsStore.getState().promptTagCatalog).toEqual([
        "alpha",
        "beta",
      ]);
      expect(screen.getByText("beta")).toBeInTheDocument();
    });
    expect(getAllTags).toHaveBeenCalledTimes(1);
  });

  it("updates tag click mode from the prompt manager", async () => {
    installWindowMocks({
      api: {
        prompt: {
          getAllTags: vi.fn().mockResolvedValue(["alpha"]),
        },
        settings: {
          set: vi.fn().mockResolvedValue(undefined),
          get: vi.fn().mockResolvedValue({}),
        },
      },
    });

    await act(async () => {
      await renderWithI18n(
        <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
        { language: "en" },
      );
    });

    const modeSelect = screen.getByRole("button", { name: "Tag click mode" });
    fireEvent.click(modeSelect);

    expect(
      screen.getByRole("listbox", { name: "Tag click mode" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "Single select" }));

    expect(useSettingsStore.getState().tagFilterMode).toBe("single");
  });

  it("keeps the new tag input and catalog unchanged on failed creation", async () => {
    installWindowMocks({
      api: {
        prompt: { getAllTags: vi.fn().mockResolvedValue(["alpha"]) },
        settings: {
          set: vi.fn().mockRejectedValue(new Error("fixture write failure")),
        },
      },
    });
    await renderWithI18n(<TagManagerModal isOpen onClose={vi.fn()} />, {
      language: "en",
    });
    await screen.findByTitle("alpha");
    const input = screen.getByRole("textbox", {
      name: "Enter new tag and press Enter",
    });
    fireEvent.change(input, { target: { value: "beta" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith("Error", "error"),
    );
    expect(input).toHaveValue("beta");
    expect(useSettingsStore.getState().promptTagCatalog).toEqual([]);
    expect(screen.queryByTitle("beta")).not.toBeInTheDocument();
  });

  it("supports usage sorting and the view-prompts jump", async () => {
    installWindowMocks({
      api: {
        prompt: {
          getAllTags: vi.fn().mockResolvedValue(["beta", "alpha"]),
        },
      },
    });
    usePromptStore.setState({
      prompts: [
        { id: "p1", title: "one", tags: ["alpha", "beta"] },
        { id: "p2", title: "two", tags: ["alpha"] },
      ],
      filterTags: [],
    } as Partial<ReturnType<typeof usePromptStore.getState>>);
    const onClose = vi.fn();

    await act(async () => {
      await renderWithI18n(
        <TagManagerModal isOpen onClose={onClose} resourceType="prompt" />,
        { language: "en" },
      );
    });

    // usage badges: alpha used by 2 prompts, beta by 1
    expect(screen.getByTitle("2 prompts use this tag")).toBeInTheDocument();
    expect(screen.getByTitle("1 prompts use this tag")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Sort tags" }));
    fireEvent.click(screen.getByRole("option", { name: "Most used first" }));
    // usage-desc order: alpha before beta
    const alpha = screen.getByTitle("alpha");
    const beta = screen.getByTitle("beta");
    expect(
      alpha.compareDocumentPosition(beta) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // switch to least-used-first: beta (1) before alpha (2)
    fireEvent.click(screen.getByRole("button", { name: "Sort tags" }));
    fireEvent.click(screen.getByRole("option", { name: "Least used first" }));
    await waitFor(() => {
      expect(
        screen
          .getByTitle("alpha")
          .compareDocumentPosition(screen.getByTitle("beta")) &
          Node.DOCUMENT_POSITION_PRECEDING,
      ).toBeTruthy();
    });

    // view-prompts jumps the list filter and closes the modal
    fireEvent.click(screen.getByRole("button", { name: "View prompts alpha" }));
    expect(usePromptStore.getState().filterTags).toEqual(["alpha"]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reorders by drag handle and keyboard, retaining order after reopen (#145)", async () => {
    installWindowMocks({
      api: {
        prompt: {
          getAllTags: vi.fn().mockResolvedValue(["alpha", "beta", "gamma"]),
        },
      },
    });
    const view = await renderWithI18n(
      <TagManagerModal isOpen onClose={vi.fn()} />,
      { language: "en" },
    );
    const gamma = await screen.findByRole("button", { name: "Reorder gamma" });
    fireEvent.dragStart(gamma, {
      dataTransfer: { setData: vi.fn(), effectAllowed: "" },
    });
    fireEvent.dragOver(screen.getByTitle("alpha"));
    fireEvent.drop(screen.getByTitle("alpha"));
    await waitFor(() =>
      expect(useSettingsStore.getState().promptTagCatalog).toEqual([
        "gamma",
        "alpha",
        "beta",
      ]),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Reorder gamma" }),
      ).toBeEnabled(),
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Reorder gamma" }), {
      key: "ArrowDown",
    });
    expect(
      screen.getByRole("button", { name: "Reorder gamma" }),
    ).not.toBeDisabled();
    await waitFor(() =>
      expect(useSettingsStore.getState().promptTagCatalog).toEqual([
        "alpha",
        "gamma",
        "beta",
      ]),
    );
    view.unmount();
    await renderWithI18n(<TagManagerModal isOpen onClose={vi.fn()} />, {
      language: "en",
    });
    await screen.findByTitle("gamma");
    expect(
      screen
        .getAllByRole("button", { name: /^Reorder / })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Reorder alpha", "Reorder gamma", "Reorder beta"]);
  });

  it("keeps the previous order and reports failed persistence (#145)", async () => {
    useSettingsStore.setState({ promptTagCatalog: ["beta", "alpha"] });
    installWindowMocks({
      api: {
        prompt: { getAllTags: vi.fn().mockResolvedValue(["alpha", "beta"]) },
        settings: {
          set: vi.fn().mockRejectedValue(new Error("fixture write failure")),
        },
      },
    });
    await renderWithI18n(<TagManagerModal isOpen onClose={vi.fn()} />, {
      language: "en",
    });
    fireEvent.keyDown(
      await screen.findByRole("button", { name: "Reorder beta" }),
      { key: "ArrowDown" },
    );
    await waitFor(() =>
      expect(showToastMock).toHaveBeenCalledWith("Error", "error"),
    );
    expect(useSettingsStore.getState().promptTagCatalog).toEqual([
      "beta",
      "alpha",
    ]);
  });

  it("preserves hidden tags when reordering search results (#145)", async () => {
    installWindowMocks({
      api: {
        prompt: { getAllTags: vi.fn().mockResolvedValue([]) },
        settings: { set: vi.fn().mockResolvedValue(undefined) },
      },
    });
    useSettingsStore.setState({
      promptTagCatalog: ["match-a", "hidden", "match-b"],
    });
    await renderWithI18n(<TagManagerModal isOpen onClose={vi.fn()} />, {
      language: "en",
    });
    await screen.findByTitle("hidden");
    fireEvent.change(screen.getByRole("textbox", { name: "Filter by tag" }), {
      target: { value: "match" },
    });
    fireEvent.dragStart(
      screen.getByRole("button", { name: "Reorder match-b" }),
      { dataTransfer: { setData: vi.fn(), effectAllowed: "" } },
    );
    fireEvent.drop(screen.getByTitle("match-a"));
    await waitFor(() =>
      expect(useSettingsStore.getState().promptTagCatalog).toEqual([
        "match-b",
        "match-a",
        "hidden",
      ]),
    );
    expect(screen.queryByTitle("hidden")).not.toBeInTheDocument();
  });

  it("resets search, draft input, and inline editing state when switching resourceType scope", async () => {
    installWindowMocks({
      api: {
        prompt: {
          getAllTags: vi.fn().mockResolvedValue(["alpha", "beta"]),
        },
      },
    });
    useSkillStore.setState({
      skills: [
        {
          id: "skill-scope-1",
          name: "scope-skill",
          protocol_type: "skill",
          tags: ["git"],
          original_tags: [],
          is_favorite: false,
          created_at: 1,
          updated_at: 1,
        },
      ],
    } as Partial<ReturnType<typeof useSkillStore.getState>>);

    const view = await renderWithI18n(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
      { language: "en" },
    );

    await screen.findByTitle("alpha");
    fireEvent.change(screen.getByRole("textbox", { name: "Filter by tag" }), {
      target: { value: "alp" },
    });
    fireEvent.change(
      screen.getByRole("textbox", { name: "Enter new tag and press Enter" }),
      { target: { value: "draft-tag" } },
    );
    fireEvent.click(screen.getByLabelText("Edit alpha"));
    const editInput = screen.getByRole("textbox", { name: "Edit alpha" });
    fireEvent.change(editInput, { target: { value: "alpha-renamed" } });

    view.rerender(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="skill" />,
    );

    expect(screen.getByRole("textbox", { name: "Filter by tag" })).toHaveValue(
      "",
    );
    expect(
      screen.queryByRole("textbox", { name: "Edit alpha" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("git")).toBeInTheDocument();

    view.rerender(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
    );

    await screen.findByTitle("alpha");
    expect(
      screen.getByRole("textbox", { name: "Enter new tag and press Enter" }),
    ).toHaveValue("");
  });

  it("ignores stale slow rename resolution and rejection after close and reopen", async () => {
    const firstRename = createDeferred<void>();
    const secondRename = createDeferred<void>();
    const renameTagMock = vi
      .fn()
      .mockReturnValueOnce(firstRename.promise)
      .mockReturnValueOnce(secondRename.promise);

    installWindowMocks({
      api: {
        prompt: {
          getAllTags: vi.fn().mockResolvedValue(["alpha", "beta"]),
          renameTag: renameTagMock,
        },
      },
    });
    usePromptStore.setState({
      prompts: [],
      filterTags: [],
      fetchPrompts: vi.fn().mockResolvedValue(undefined),
    } as Partial<ReturnType<typeof usePromptStore.getState>>);

    const view = await renderWithI18n(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
      { language: "en" },
    );

    await screen.findByTitle("alpha");
    fireEvent.click(screen.getByLabelText("Edit alpha"));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit alpha" }), {
      target: { value: "alpha-v2" },
    });
    fireEvent.click(screen.getByLabelText("Save alpha"));

    // Close and reopen into a fresh session while the first slow rename is still pending.
    view.rerender(
      <TagManagerModal isOpen={false} onClose={vi.fn()} resourceType="prompt" />,
    );
    view.rerender(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
    );

    await screen.findByTitle("beta");
    // While the previous session's rename is still in flight, write controls stay disabled across reopen.
    expect(screen.getByLabelText("Edit beta")).toBeDisabled();
    expect(screen.getByLabelText("Delete beta")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
    expect(
      screen.getByRole("textbox", { name: "Enter new tag and press Enter" }),
    ).toBeDisabled();

    await act(async () => {
      firstRename.resolve(undefined);
      await Promise.resolve();
    });

    // Once the stale rename settles, controls re-enable cleanly and no stale toast fires.
    await waitFor(() => {
      expect(screen.getByLabelText("Edit beta")).toBeEnabled();
    });
    expect(showToastMock).not.toHaveBeenCalled();

    // Start a fresh rename in the new session, switch scope, and verify stale rejection emits no toast.
    fireEvent.click(screen.getByLabelText("Edit beta"));
    const freshEditInput = screen.getByRole("textbox", { name: "Edit beta" });
    fireEvent.change(freshEditInput, { target: { value: "beta-draft" } });
    fireEvent.click(screen.getByLabelText("Save beta"));
    view.rerender(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="skill" />,
    );

    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    await act(async () => {
      secondRename.reject(new Error("stale rename failure"));
      await Promise.resolve();
    });
    consoleErrorSpy.mockRestore();

    expect(showToastMock).not.toHaveBeenCalled();
  });

  it("aborts pending delete confirmation and ignores stale delete failure after scope switch", async () => {
    const confirmDeferred = createDeferred<boolean>();
    const deleteDeferred = createDeferred<{
      deleted: boolean;
      referenced: number;
    }>();
    const deleteTagMock = vi.fn().mockReturnValue(deleteDeferred.promise);
    const confirmSpy = vi
      .spyOn(confirmationModule, "requestConfirmation")
      .mockReturnValueOnce(confirmDeferred.promise)
      .mockResolvedValueOnce(true);

    installWindowMocks({
      api: {
        prompt: {
          getAllTags: vi.fn().mockResolvedValue(["alpha"]),
          deleteTag: deleteTagMock,
        },
      },
    });
    useSkillStore.setState({
      skills: [],
    } as Partial<ReturnType<typeof useSkillStore.getState>>);

    const view = await renderWithI18n(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
      { language: "en" },
    );

    await screen.findByTitle("alpha");
    fireEvent.click(screen.getByLabelText("Delete alpha"));

    // Switch scope before confirmation resolves; stale approval must not trigger deleteTag.
    view.rerender(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="skill" />,
    );
    await act(async () => {
      confirmDeferred.resolve(true);
      await Promise.resolve();
    });
    expect(deleteTagMock).not.toHaveBeenCalled();

    // Switch back to prompt scope, start a slow delete, then close before it rejects.
    view.rerender(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
    );
    await screen.findByTitle("alpha");
    fireEvent.click(screen.getByLabelText("Delete alpha"));
    await waitFor(() => {
      expect(deleteTagMock).toHaveBeenCalledWith("alpha");
    });

    view.rerender(
      <TagManagerModal isOpen={false} onClose={vi.fn()} resourceType="prompt" />,
    );

    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    await act(async () => {
      deleteDeferred.reject(new Error("stale delete failure"));
      await Promise.resolve();
    });
    consoleErrorSpy.mockRestore();

    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it("ignores stale slow tag creation callbacks after reopen", async () => {
    const pendingCreate = createDeferred<void>();
    const originalAddPromptTagCatalogEntry =
      useSettingsStore.getState().addPromptTagCatalogEntry;
    const addPromptTagCatalogEntryMock = vi
      .fn()
      .mockReturnValue(pendingCreate.promise);

    installWindowMocks({
      api: {
        prompt: {
          getAllTags: vi.fn().mockResolvedValue(["alpha"]),
        },
      },
    });
    useSettingsStore.setState({
      promptTagCatalog: [],
      addPromptTagCatalogEntry: addPromptTagCatalogEntryMock,
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);

    try {
      const view = await renderWithI18n(
        <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
        { language: "en" },
      );

      await screen.findByTitle("alpha");
      const firstInput = screen.getByRole("textbox", {
        name: "Enter new tag and press Enter",
      });
      fireEvent.change(firstInput, { target: { value: "slow-tag" } });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));

      view.rerender(
        <TagManagerModal
          isOpen={false}
          onClose={vi.fn()}
          resourceType="prompt"
        />,
      );
      view.rerender(
        <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
      );

      await screen.findByTitle("alpha");
      const nextInput = screen.getByRole("textbox", {
        name: "Enter new tag and press Enter",
      });
      fireEvent.change(nextInput, { target: { value: "fresh-draft" } });

      await act(async () => {
        pendingCreate.resolve(undefined);
        await Promise.resolve();
      });

      expect(nextInput).toHaveValue("fresh-draft");
      expect(showToastMock).not.toHaveBeenCalled();
    } finally {
      useSettingsStore.setState({
        addPromptTagCatalogEntry: originalAddPromptTagCatalogEntry,
      } as Partial<ReturnType<typeof useSettingsStore.getState>>);
    }
  });

  it("blocks concurrent Enter tag creation while a previous creation write is still pending", async () => {
    const firstCreate = createDeferred<void>();
    const settingsSetMock = vi
      .fn()
      .mockReturnValueOnce(firstCreate.promise)
      .mockResolvedValue(undefined);

    installWindowMocks({
      api: {
        prompt: {
          getAllTags: vi.fn().mockResolvedValue(["alpha"]),
        },
        settings: {
          set: settingsSetMock,
          get: vi.fn().mockResolvedValue({}),
        },
      },
    });

    await renderWithI18n(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
      { language: "en" },
    );

    await screen.findByTitle("alpha");
    const input = screen.getByRole("textbox", {
      name: "Enter new tag and press Enter",
    });

    fireEvent.change(input, { target: { value: "tag-one" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(settingsSetMock).toHaveBeenCalledTimes(1);
    });
    expect(input).toBeDisabled();

    // Even if another change + Enter event fires before the first write resolves,
    // the synchronous mutex must prevent a second concurrent overwrite write.
    fireEvent.change(input, { target: { value: "tag-two" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(settingsSetMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      firstCreate.resolve(undefined);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(useSettingsStore.getState().promptTagCatalog).toEqual([
        "alpha",
        "tag-one",
      ]);
      expect(input).toBeEnabled();
    });
  });

  it("silently resyncs reopened prompt tags after a stale slow rename commits so old and new names never coexist", async () => {
    let dbTags = ["alpha", "beta"];
    const renameDeferred = createDeferred<void>();
    const getAllTagsMock = vi.fn(async () => [...dbTags]);
    const renameTagMock = vi.fn(async (oldTag: string, newTag: string) => {
      await renameDeferred.promise;
      dbTags = dbTags.map((item) => {
        if (item === oldTag) {
          return newTag;
        }
        return item;
      });
    });

    useSettingsStore.setState({
      promptTagCatalog: ["alpha", "beta"],
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);
    usePromptStore.setState({
      prompts: [],
      filterTags: [],
      fetchPrompts: vi.fn().mockResolvedValue(undefined),
    } as Partial<ReturnType<typeof usePromptStore.getState>>);

    installWindowMocks({
      api: {
        prompt: {
          getAllTags: getAllTagsMock,
          renameTag: renameTagMock,
        },
        settings: {
          set: vi.fn().mockResolvedValue(undefined),
          get: vi.fn().mockResolvedValue({}),
        },
      },
    });

    const view = await renderWithI18n(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
      { language: "en" },
    );

    await screen.findByTitle("alpha");
    fireEvent.click(screen.getByLabelText("Edit alpha"));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit alpha" }), {
      target: { value: "alpha-renamed" },
    });
    fireEvent.click(screen.getByLabelText("Save alpha"));

    // Close and immediately reopen while renameTag has not committed yet.
    // The reopened session initially loads the pre-rename DB snapshot ["alpha", "beta"].
    view.rerender(
      <TagManagerModal isOpen={false} onClose={vi.fn()} resourceType="prompt" />,
    );
    view.rerender(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
    );

    await screen.findByTitle("alpha");
    expect(screen.getByLabelText("Edit beta")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();

    await act(async () => {
      renameDeferred.resolve(undefined);
      await Promise.resolve();
    });

    // Once the slow rename commits, the reopened modal must silently resync from DB:
    // only "alpha-renamed" exists, "alpha" is gone, controls unlock, and no stale toast fires.
    await waitFor(() => {
      expect(screen.getByTitle("alpha-renamed")).toBeInTheDocument();
      expect(screen.queryByTitle("alpha")).not.toBeInTheDocument();
      expect(screen.getByLabelText("Edit beta")).toBeEnabled();
    });
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it("keeps Add button and write actions disabled across close and reopen until an in-flight mutation settles", async () => {
    const deleteDeferred = createDeferred<{
      deleted: boolean;
      referenced: number;
    }>();
    vi.spyOn(confirmationModule, "requestConfirmation").mockResolvedValue(true);

    installWindowMocks({
      api: {
        prompt: {
          getAllTags: vi.fn().mockResolvedValue(["alpha", "beta"]),
          deleteTag: vi.fn().mockReturnValue(deleteDeferred.promise),
        },
        settings: {
          set: vi.fn().mockResolvedValue(undefined),
          get: vi.fn().mockResolvedValue({}),
        },
      },
    });
    usePromptStore.setState({
      prompts: [],
      filterTags: [],
      fetchPrompts: vi.fn().mockResolvedValue(undefined),
    } as Partial<ReturnType<typeof usePromptStore.getState>>);

    const view = await renderWithI18n(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
      { language: "en" },
    );

    await screen.findByTitle("alpha");
    fireEvent.click(screen.getByLabelText("Delete alpha"));
    await waitFor(() => {
      expect(screen.getByLabelText("Delete beta")).toBeDisabled();
    });

    // Close and reopen while the delete write is still in flight.
    view.rerender(
      <TagManagerModal isOpen={false} onClose={vi.fn()} resourceType="prompt" />,
    );
    view.rerender(
      <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />,
    );

    await screen.findByTitle("beta");
    const newTagInput = screen.getByRole("textbox", {
      name: "Enter new tag and press Enter",
    });
    const addButton = screen.getByRole("button", { name: "Add" });
    expect(newTagInput).toBeDisabled();
    expect(addButton).toBeDisabled();
    expect(screen.getByLabelText("Edit beta")).toBeDisabled();
    expect(screen.getByLabelText("Delete beta")).toBeDisabled();

    // Even if a draft is already present, Add remains disabled until the in-flight mutation finishes.
    fireEvent.change(newTagInput, { target: { value: "gamma" } });
    expect(addButton).toBeDisabled();

    await act(async () => {
      deleteDeferred.resolve({ deleted: true, referenced: 0 });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(newTagInput).toBeEnabled();
      expect(addButton).toBeEnabled();
      expect(screen.getByLabelText("Edit beta")).toBeEnabled();
      expect(screen.getByLabelText("Delete beta")).toBeEnabled();
    });
    expect(showToastMock).not.toHaveBeenCalled();
  });
});
