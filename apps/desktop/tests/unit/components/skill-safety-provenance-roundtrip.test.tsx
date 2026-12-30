import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, initDatabase, SkillDB } from "@prompthub/db";
import { parsePromptHubBackupFile } from "../../../src/renderer/services/database-backup-format";
import { normalizeSkill } from "../../../src/renderer/services/skill-normalize";
import { SkillSafetyReportModal } from "../../../src/renderer/components/skill/SkillSafetyReportModal";
import { PluginSafetyAssessmentPanel } from "../../../src/renderer/components/plugin/PluginDetailDiagnostics";
import { createTestI18n, renderWithI18n } from "../../helpers/i18n";

const roots: string[] = [];

afterEach(() => {
  closeDatabase();
  roots
    .splice(0)
    .forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
});

function reopenedSkill(method: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-provenance-ui-"));
  roots.push(root);
  const backup = {
    version: 1,
    exportedAt: new Date(0).toISOString(),
    prompts: [],
    folders: [],
    versions: [],
    skills: [
      {
        id: "provenance",
        name: "provenance",
        protocol_type: "skill",
        is_favorite: false,
        created_at: 1,
        updated_at: 1,
        safetyReport: {
          level: "safe",
          summary: "Imported report",
          findings: [],
          recommendedAction: "allow",
          scannedAt: 1,
          checkedFileCount: 2,
          scanMethod: method,
        },
      },
    ],
  };
  const imported = parsePromptHubBackupFile(
    JSON.stringify({ kind: "prompthub-backup", payload: backup }),
  ).backup.skills?.[0];
  if (!imported) throw new Error("Missing imported Skill fixture");
  const dbPath = path.join(root, "prompthub.db");
  new SkillDB(initDatabase(dbPath)).insertSkillDirect(imported);
  closeDatabase();
  const reopened = new SkillDB(initDatabase(dbPath)).getById(imported.id);
  if (!reopened) throw new Error("Missing reopened Skill fixture");
  return normalizeSkill(reopened);
}

describe("Skill scan provenance from backup to displayed report", () => {
  it.each(["ai", "preflight", "static"])(
    "preserves %s through import, SQLite reopen, normalization and rendering",
    async (method) => {
      const skill = reopenedSkill(method);
      const expected = method === "static" ? "preflight" : method;
      expect(skill.safetyReport?.scanMethod).toBe(expected);
      const key =
        expected === "ai"
          ? "skill.safetyScanMethodAI"
          : "skill.safetyScanMethodPreflight";
      const descriptionKey =
        expected === "ai"
          ? "skill.safetyScanMethodAIDesc"
          : "skill.safetyScanMethodPreflightDesc";
      const { i18n } = await renderWithI18n(
        <SkillSafetyReportModal
          isOpen
          isScanning={false}
          report={skill.safetyReport ?? null}
          onClose={vi.fn()}
          onRescan={vi.fn()}
        />,
      );
      expect(i18n.t(key)).not.toBe(key);
      expect(i18n.t(descriptionKey)).not.toBe(descriptionKey);
      expect(
        screen.getByText(`${i18n.t("skill.safetyScanMethod")}: ${i18n.t(key)}`),
      ).toBeVisible();
      expect(screen.getByText(i18n.t(descriptionKey))).toBeVisible();
      if (expected === "preflight") {
      expect(screen.queryByText(i18n.t("skill.safetyDimensionTitle"))).not.toBeInTheDocument();
      expect(screen.queryByText(i18n.t("skill.safetyDimContentDesc"))).not.toBeInTheDocument();
        expect(
          screen.queryByText(i18n.t("skill.safetyScanMethodAIDesc")),
        ).not.toBeInTheDocument();
    } else {
      expect(screen.getByText(i18n.t("skill.safetyDimensionTitle"))).toBeVisible();
      }
    },
  );

  it.each(["en", "zh", "zh-TW", "ja", "fr", "de", "es"])(
    "defines distinct current method labels and descriptions in %s",
    async (locale) => {
      const i18n = await createTestI18n(locale);
      for (const suffix of ["Preflight", "PreflightDesc"]) {
        const key = `skill.safetyScanMethod${suffix}`;
        expect(i18n.getResource(locale, "translation", key)).toBeTypeOf(
          "string",
        );
        expect(i18n.t(key)).not.toBe(
          i18n.t(
            suffix === "Preflight"
              ? "skill.safetyScanMethodAI"
              : "skill.safetyScanMethodAIDesc",
          ),
        );
      }
    },
  );

  it("renders localized finding detail on safety report cards in zh-TW and preserves unknown-code detail", async () => {
    const backendEnglishDetail =
      "Review the command in context. This content assessment does not execute or block the package.";
    const unknownDetail = "Unmapped rule detail preserved verbatim.";

    const { i18n } = await renderWithI18n(
      <SkillSafetyReportModal
        isOpen
        isScanning={false}
        report={{
          level: "high-risk",
          summary: "Potential content risks found.",
          recommendedAction: "review",
          scannedAt: 1,
          checkedFileCount: 1,
          scanMethod: "preflight",
          findings: [
            {
              code: "shell-pipe-exec",
              severity: "high",
              title: "Remote content is piped into an interpreter",
              detail: backendEnglishDetail,
              filePath: "SKILL.md",
            },
            {
              code: "custom-unknown-code",
              severity: "warn",
              title: "Custom warning",
              detail: unknownDetail,
              filePath: "SKILL.md",
            },
          ],
        }}
        onClose={vi.fn()}
        onRescan={vi.fn()}
      />,
      { language: "zh-TW" },
    );

    expect(
      screen.getByText(i18n.t("skill.safetyFindingDetail.shell-pipe-exec")),
    ).toBeVisible();
    expect(screen.queryByText(backendEnglishDetail)).not.toBeInTheDocument();
    expect(screen.getByText(unknownDetail)).toBeVisible();
  });

  it("preserves AI-specific secret-access detail in both SkillSafetyReportModal and PluginSafetyAssessmentPanel while localizing preflight cards neutrally", async () => {
    const aiSpecificDetail = "离线预览却请求签名配置与本地凭据路径";
    const backendStaticDetail =
      "Review the command in context. This content assessment does not execute or block the package.";

    const aiReport = {
      level: "high-risk" as const,
      summary: "AI detected specific credential access.",
      recommendedAction: "review" as const,
      scannedAt: 1,
      checkedFileCount: 2,
      scanMethod: "ai" as const,
      findings: [
        {
          code: "secret-access",
          severity: "high" as const,
          title: "Reads secret-bearing paths",
          detail: aiSpecificDetail,
          filePath: "plugin.json",
        },
      ],
    };

    const modalView = await renderWithI18n(
      <SkillSafetyReportModal
        isOpen
        isScanning={false}
        report={aiReport}
        onClose={vi.fn()}
        onRescan={vi.fn()}
      />,
      { language: "zh" },
    );
    expect(screen.getByText(aiSpecificDetail)).toBeVisible();
    modalView.unmount();

    const pluginAiView = await renderWithI18n(
      <PluginSafetyAssessmentPanel
        isScanning={false}
        onRunSafetyAssessment={vi.fn()}
        report={aiReport}
      />,
      { language: "zh" },
    );
    expect(screen.getByText(aiSpecificDetail)).toBeVisible();
    pluginAiView.unmount();

    const { i18n } = await renderWithI18n(
      <PluginSafetyAssessmentPanel
        isScanning={false}
        onRunSafetyAssessment={vi.fn()}
        report={{
          ...aiReport,
          scanMethod: "preflight",
          findings: [
            {
              code: "secret-access",
              severity: "high",
              title: "Reads secret-bearing paths",
              detail: backendStaticDetail,
              filePath: "plugin.json",
            },
          ],
        }}
      />,
      { language: "zh" },
    );
    const localizedNeutralDetail = i18n.t(
      "skill.safetyFindingDetail.secret-access",
    );
    expect(localizedNeutralDetail).not.toMatch(/skill/i);
    expect(screen.getByText(localizedNeutralDetail)).toBeVisible();
    expect(screen.queryByText(backendStaticDetail)).not.toBeInTheDocument();
  });
});

it("pairs each skipped file with its own reference line", async () => {
  const paths = ["one.bin", "two.bin"];
  await renderWithI18n(
    <SkillSafetyReportModal
      isOpen
      isScanning={false}
      report={{
        level: "warn",
        summary: "Review",
        recommendedAction: "allow",
        checkedFileCount: 1,
        scannedAt: 1,
        scanMethod: "preflight",
        findings: paths.map((filePath, index) => ({
          code: "skipped-referenced-file",
          severity: "warn",
          title: "Skipped",
          detail: "Review",
          filePath,
          evidence: "SKILL.md:" + (index + 1),
        })),
      }}
      onClose={vi.fn()}
      onRescan={vi.fn()}
    />,
  );
  for (const [index, path] of paths.entries()) {
    expect(screen.getByText(path).closest("li")).toHaveTextContent("SKILL.md:" + (index + 1));
  }
});
