import { beforeAll, describe, expect, it } from "vitest";

import { createTestI18n } from "../../helpers/i18n";
import {
  getSkillSafetyFindingDetail,
  getSkillSafetyFindingTitle,
  getSkillSafetyLevelLabel,
  getSkillSafetySummary,
} from "../../../src/renderer/components/skill/safety-i18n";
import de from "../../../src/renderer/i18n/locales/de.json";
import en from "../../../src/renderer/i18n/locales/en.json";
import es from "../../../src/renderer/i18n/locales/es.json";
import fr from "../../../src/renderer/i18n/locales/fr.json";
import ja from "../../../src/renderer/i18n/locales/ja.json";
import zhTW from "../../../src/renderer/i18n/locales/zh-TW.json";
import zh from "../../../src/renderer/i18n/locales/zh.json";
import type { SkillSafetyReport } from "@prompthub/shared/types";

let t: Awaited<ReturnType<typeof createTestI18n>>["t"];
beforeAll(async () => {
  t = (await createTestI18n("zh")).t;
});

describe("skill safety i18n", () => {
  it("renders safe summary in chinese instead of backend english", () => {
    const report: SkillSafetyReport = {
      level: "safe",
      summary: "No obvious malicious patterns were detected across 1 scanned files.",
      findings: [],
      recommendedAction: "allow",
      scannedAt: Date.now(),
      checkedFileCount: 1,
      scanMethod: "ai",
    };

    expect(getSkillSafetySummary(t, report)).toBe(
      "未发现明显恶意模式，共检查 1 个文件。",
    );
    expect(getSkillSafetyLevelLabel(t, report.level)).toBe("安全");
  });

  it("localizes finding titles from codes", () => {
    expect(
      getSkillSafetyFindingTitle(t, {
        code: "shell-pipe-exec",
        severity: "high",
        title: "Detected pipe-to-shell execution",
        detail: "x",
      }),
    ).toBe("检测到远程下载后直接管道执行");
  });

  it("localizes finding detail guidance in zh and zh-TW and falls back safely for unknown codes", async () => {
    const zhTwI18n = await createTestI18n("zh-TW");
    const tZhTw = zhTwI18n.getFixedT("zh-TW");
    const backendDetail =
      "Review the command in context. This content assessment does not execute or block the package.";

    expect(
      getSkillSafetyFindingDetail(t, {
        code: "shell-pipe-exec",
        detail: backendDetail,
      }),
    ).toBe(zh.skill.safetyFindingDetail["shell-pipe-exec"]);
    expect(
      getSkillSafetyFindingDetail(tZhTw, {
        code: "shell-pipe-exec",
        detail: backendDetail,
      }),
    ).toBe(zhTW.skill.safetyFindingDetail["shell-pipe-exec"]);

    // 全部既有 skill.safetyFinding.* 规则均应有对称的说明文案
    for (const code of Object.keys(en.skill.safetyFinding)) {
      expect(
        getSkillSafetyFindingDetail(t, {
          code,
          detail: backendDetail,
        }),
      ).not.toBe(backendDetail);
      expect(
        getSkillSafetyFindingDetail(tZhTw, {
          code,
          detail: backendDetail,
        }),
      ).not.toBe(backendDetail);
    }

    // 未知或自定义规则编码必须安全回退原文
    const unknownDetail = "Custom AI reviewer note for an unrecognized rule.";
    expect(
      getSkillSafetyFindingDetail(
        t,
        {
          code: "custom-unmapped-rule",
          detail: unknownDetail,
        },
        "preflight",
      ),
    ).toBe(unknownDetail);
    expect(
      getSkillSafetyFindingDetail(
        tZhTw,
        {
          code: "custom-unmapped-rule",
          detail: unknownDetail,
        },
        "preflight",
      ),
    ).toBe(unknownDetail);

    // AI 辅助扫描产出的具体诊断详情必须原样保留，仅在 detail 为空时回退通用规则译文
    const aiSpecificDetail = "离线预览却请求签名配置与本地密钥文件";
    expect(
      getSkillSafetyFindingDetail(
        t,
        {
          code: "secret-access",
          detail: aiSpecificDetail,
        },
        "ai",
      ),
    ).toBe(aiSpecificDetail);
    expect(
      getSkillSafetyFindingDetail(
        t,
        {
          code: "secret-access",
          detail: "   ",
        },
        "ai",
      ),
    ).toBe(zh.skill.safetyFindingDetail["secret-access"]);

    // 7 语规则说明保持中性措辞，不专指 Skill，以便同时兼容 Skill 与 Plugin 卡片
    for (const bundle of [en, zh, zhTW, ja, de, es, fr]) {
      for (const detail of Object.values(bundle.skill.safetyFindingDetail)) {
        expect(detail).not.toMatch(/skill/i);
      }
    }
  });

  it("handles missing runtime finding detail values safely without throwing", () => {
    const missingDetails: Array<string | null | undefined> = [undefined, null];
    const scanMethods: Array<SkillSafetyReport["scanMethod"]> = [
      "ai",
      "preflight",
    ];

    for (const detail of missingDetails) {
      for (const scanMethod of scanMethods) {
        expect(
          getSkillSafetyFindingDetail(
            t,
            {
              code: "secret-access",
              detail,
            },
            scanMethod,
          ),
        ).toBe(zh.skill.safetyFindingDetail["secret-access"]);

        expect(
          getSkillSafetyFindingDetail(
            t,
            {
              code: "custom-unmapped-rule",
              detail,
            },
            scanMethod,
          ),
        ).toBe("");
      }
    }
  });

  it("uses Traditional Chinese wording for zh-TW prompt creation labels", () => {
    expect(zhTW.prompt.type).toBe("Prompt 類型");
    expect(zhTW.prompt.systemPromptLabel).toBe("系統提示詞");
    expect(zhTW.prompt.mismatchText).toBe(
      "目前 Prompt 為文字類型，請在設定中配置對話模型 (Chat Model)",
    );
  });
});

it("translates local skipped files even when the report combines AI and static findings", () => {
  const code = "skipped-referenced-file";
  for (const bundle of [en, zh, zhTW, ja, de, es, fr]) {
    expect(bundle.skill.safetyFinding[code]).toBeTruthy();
    expect(bundle.skill.safetyFindingDetail[code]).toBeTruthy();
    expect(bundle.skill.updateReviewSkippedReference).toBeTruthy();
  }
  expect(
    getSkillSafetyFindingDetail(
      t,
      {
        code,
        detail: en.skill.safetyFindingDetail[code],
      },
      "ai",
    ),
  ).toBe(zh.skill.safetyFindingDetail[code]);
});
