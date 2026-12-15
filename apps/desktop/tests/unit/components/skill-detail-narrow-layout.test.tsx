import fs from "node:fs";
import path from "node:path";
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Skill } from "@prompthub/shared/types";

import { SkillDetailHeader } from "../../../src/renderer/components/skill/SkillDetailHeader";
import { SkillFileEditor } from "../../../src/renderer/components/skill/SkillFileEditor";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

vi.mock(
  "../../../src/renderer/components/skill/SkillCodeEditor",
  () => ({
    SkillCodeEditor: ({
      value,
      editable,
      onChange,
    }: {
      value: string;
      editable: boolean;
      onChange: (next: string) => void;
    }) =>
      editable ? (
        <textarea
          aria-label="editor"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <pre data-testid="skill-code-editor">{value}</pre>
      ),
    getSkillCodeEditorLanguageName: () => "markdown",
  }),
);

describe("Skill detail narrow viewport layout safeguards", () => {
  it("wraps header identity and action buttons without clipping edit/delete controls", async () => {
    const skill: Skill = {
      id: "skill-narrow-1",
      name: "nebula-mega-kit-with-an-extra-long-identifier-for-narrow-viewports",
      description: "Large skill fixture",
      protocol_type: "skill",
      content: "# Nebula",
      instructions: "# Nebula",
      author: "local",
      source_url: "https://github.com/example/nebula-mega-kit",
      is_favorite: false,
      tags: [],
      created_at: 1765756800000,
      updated_at: 1765756800000,
    };

    await renderWithI18n(
      <SkillDetailHeader
        currentVersion={1}
        isCreatingSnapshot={false}
        isExternalDetail={false}
        isProjectDetail={false}
        selectedSkill={skill}
        snapshotLabel="Create Snapshot"
        sourceUpdate={{
          buttonLabel: "Check Source Updates",
          checking: false,
          hasMetadata: true,
          updating: false,
          onCheck: vi.fn(),
        }}
        onBack={vi.fn()}
        onCopyTitle={vi.fn()}
        onDelete={vi.fn()}
        onEdit={vi.fn()}
        onOpenSnapshot={vi.fn()}
        onOpenVersionHistory={vi.fn()}
        onToggleFavorite={vi.fn()}
      />,
      { language: "zh" },
    );

    const header = screen.getByTestId("skill-detail-header");
    const actions = screen.getByTestId("skill-detail-header-actions");
    expect(header.className).toContain("flex-wrap");
    expect(actions.className).toContain("flex-wrap");
    expect(actions.className).toContain("max-w-full");

    const titleButton = screen.getByRole("button", {
      name: new RegExp(skill.name),
    });
    expect(titleButton.className).toContain("break-words");
    expect(titleButton.closest("div")?.className).toContain("min-w-0");

    expect(
      screen.getByRole("button", { name: "编辑 Skill" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "删除" })).toBeInTheDocument();
  });

  it("truncates long file paths and keeps the save action visible in inline editor editing mode", async () => {
    const longPath =
      "templates/group-00/sub-module/very-long-skill-template-entry-000.md";
    installWindowMocks({
      api: {
        skill: {
          listLocalFiles: vi.fn().mockResolvedValue([
            { path: longPath, isDirectory: false, size: 128 },
          ]),
          readLocalFile: vi.fn().mockResolvedValue({
            path: longPath,
            isDirectory: false,
            content: "# template",
          }),
          writeLocalFile: vi.fn().mockResolvedValue(undefined),
        },
      },
    });

    await renderWithI18n(
      <SkillFileEditor
        skillId="skill-narrow-1"
        skillName="nebula-mega-kit"
        isOpen={true}
        mode="inline"
      />,
      { language: "zh" },
    );

    const headerPathContainer = (
      await screen.findByTitle(longPath)
    ).closest(".skill-file-editor__editor-file-name");
    expect(headerPathContainer).not.toBeNull();
    expect(
      headerPathContainer?.querySelector("span.truncate")?.textContent,
    ).toBe(longPath);

    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    expect(screen.getByRole("button", { name: "保存" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument();

    const css = fs.readFileSync(
      path.resolve(
        __dirname,
        "../../../src/renderer/components/skill/SkillFileEditor.css",
      ),
      "utf8",
    );
    expect(css).toContain("width: clamp(140px, 34%, 260px);");
    expect(css).toMatch(/\.skill-file-editor__editor-header\s*\{[^}]*flex-wrap:\s*wrap;/);
    expect(css).toMatch(/\.skill-file-editor__editor-tabs\s*\{[^}]*flex-wrap:\s*wrap;/);
  });
});
