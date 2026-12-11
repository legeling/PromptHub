// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  formatMcpImportParseErrorText,
  MCP_IMPORT_ERROR_CODES,
} from "@prompthub/shared/utils/mcp-import-errors";
import { McpCreateModal } from "../../../src/renderer/components/mcp/McpCreateModal";
import {
  formatMcpImportErrorMessage,
  sanitizeHandshakeReason,
} from "../../../src/renderer/components/mcp/mcp-address-utils";
import de from "../../../src/renderer/i18n/locales/de.json";
import en from "../../../src/renderer/i18n/locales/en.json";
import es from "../../../src/renderer/i18n/locales/es.json";
import fr from "../../../src/renderer/i18n/locales/fr.json";
import ja from "../../../src/renderer/i18n/locales/ja.json";
import zhTW from "../../../src/renderer/i18n/locales/zh-TW.json";
import zh from "../../../src/renderer/i18n/locales/zh.json";
import { createTestI18n, renderWithI18n } from "../../helpers/i18n";

const ALL_LOCALES = [
  { language: "en", bundle: en },
  { language: "zh", bundle: zh },
  { language: "zh-TW", bundle: zhTW },
  { language: "ja", bundle: ja },
  { language: "de", bundle: de },
  { language: "es", bundle: es },
  { language: "fr", bundle: fr },
] as const;

afterEach(() => {
  cleanup();
});

describe("MCP paste import localized error handling", () => {
  it("maps all 4 structured IPC parse error codes into localized copy across all 7 locales", async () => {
    const ipcJsonError = new Error(
      `Error invoking remote method 'mcp:server:createFromSource': Error: ${formatMcpImportParseErrorText(
        MCP_IMPORT_ERROR_CODES.INVALID_JSON,
      )}`,
    );
    const ipcTomlError = new Error(
      `Error invoking remote method 'mcp:server:createFromSource': Error: ${formatMcpImportParseErrorText(
        MCP_IMPORT_ERROR_CODES.INVALID_TOML,
      )}`,
    );
    const ipcYamlError = new Error(
      `Error invoking remote method 'mcp:server:createFromSource': Error: ${formatMcpImportParseErrorText(
        MCP_IMPORT_ERROR_CODES.INVALID_YAML,
      )}`,
    );
    const ipcUnknownError = new Error(
      `Error invoking remote method 'mcp:server:createFromSource': Error: ${formatMcpImportParseErrorText(
        MCP_IMPORT_ERROR_CODES.UNRECOGNIZED_FORMAT,
      )}`,
    );

    for (const locale of ALL_LOCALES) {
      const instance = await createTestI18n(locale.language);
      const t = instance.getFixedT(locale.language);

      expect(formatMcpImportErrorMessage(ipcJsonError, t)).toBe(
        locale.bundle.mcp.importErrorInvalidJson,
      );
      expect(formatMcpImportErrorMessage(ipcTomlError, t)).toBe(
        locale.bundle.mcp.importErrorInvalidToml,
      );
      expect(formatMcpImportErrorMessage(ipcYamlError, t)).toBe(
        locale.bundle.mcp.importErrorInvalidYaml,
      );
      expect(formatMcpImportErrorMessage(ipcUnknownError, t)).toBe(
        locale.bundle.mcp.importErrorUnrecognizedFormat,
      );
    }
  });

  it("renders localized JSON error in McpCreateModal without exposing Invalid TOML document", async () => {
    const ipcJsonError = new Error(
      `Error invoking remote method 'mcp:server:createFromSource': Error: ${formatMcpImportParseErrorText(
        MCP_IMPORT_ERROR_CODES.INVALID_JSON,
      )}`,
    );
    const onCreateFromSource = vi.fn().mockRejectedValue(ipcJsonError);

    await renderWithI18n(
      <McpCreateModal
        onClose={vi.fn()}
        onManualSave={vi.fn().mockResolvedValue(undefined)}
        onCreateFromSource={onCreateFromSource}
      />,
      { language: "zh" },
    );

    fireEvent.click(screen.getByText(zh.mcp.pasteConfig));
    fireEvent.change(screen.getByLabelText(zh.mcp.rawConfigInput), {
      target: { value: "{not-json" },
    });
    fireEvent.click(screen.getByRole("button", { name: zh.mcp.importConfig }));

    expect(
      await screen.findByText(zh.mcp.importErrorInvalidJson),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Invalid TOML document/i)).not.toBeInTheDocument();
  });

  it("never echoes credentials from swapped Codex env_http_headers validation errors in UI or formatter", async () => {
    const testSecret = "sk-test-secret-credential-key-999";
    const coreValidationError = new Error(
      "Error invoking remote method 'mcp:server:createFromSource': Error: Codex env_http_headers values must be valid environment variable names",
    );
    const onCreateFromSource = vi.fn().mockRejectedValue(coreValidationError);

    await renderWithI18n(
      <McpCreateModal
        onClose={vi.fn()}
        onManualSave={vi.fn().mockResolvedValue(undefined)}
        onCreateFromSource={onCreateFromSource}
      />,
      { language: "zh" },
    );

    fireEvent.click(screen.getByText(zh.mcp.pasteConfig));
    fireEvent.change(screen.getByLabelText(zh.mcp.rawConfigInput), {
      target: {
        value: `[mcp_servers.secure]\nurl = "https://mcp.example.invalid"\nenv_http_headers = { "${testSecret}" = "not valid env" }`,
      },
    });
    fireEvent.click(screen.getByRole("button", { name: zh.mcp.importConfig }));

    const renderedError = await screen.findByText(
      /Codex env_http_headers values must be valid environment variable names/,
    );
    expect(renderedError).toBeInTheDocument();
    expect(renderedError.textContent).not.toContain(testSecret);

    const instance = await createTestI18n("en");
    const t = instance.getFixedT("en");

    // Known static errors are preserved verbatim.
    expect(
      formatMcpImportErrorMessage(
        new Error(
          "Error invoking remote method 'mcp:server:createFromSource': Error: MCP source path does not exist",
        ),
        t,
      ),
    ).toBe("MCP source path does not exist");

    // Unknown error messages must NEVER echo arbitrary user text or credentials; they fall back to localized generic copy.
    const unknownWithSecret = new Error(
      "Unexpected parser error: Authorization: Bearer fake-bearer-999 raw-untagged-secret-xyz /Users/demo/secret.toml",
    );
    for (const locale of ALL_LOCALES) {
      const localeI18n = await createTestI18n(locale.language);
      const localeT = localeI18n.getFixedT(locale.language);
      const formatted = formatMcpImportErrorMessage(unknownWithSecret, localeT);
      expect(formatted).toBe(locale.bundle.mcp.importErrorGeneric);
      expect(formatted).not.toContain("fake-bearer-999");
      expect(formatted).not.toContain("raw-untagged-secret-xyz");
      expect(formatted).not.toContain("/Users/demo/secret.toml");
    }
  });

  it("redacts multi-token Authorization and Proxy-Authorization schemes completely in sanitizeHandshakeReason", () => {
    const cases = [
      {
        raw: "HTTP 401 Authorization: Bearer fake-bearer-token-999 rejected",
        secret: "fake-bearer-token-999",
      },
      {
        raw: "HTTP 401 Authorization: Basic dXNlcjpzZWNyZXQ= rejected",
        secret: "dXNlcjpzZWNyZXQ=",
      },
      {
        raw: "HTTP 403 Authorization: Token ghp_fake_token_888 denied",
        secret: "ghp_fake_token_888",
      },
      {
        raw: "HTTP 401 Authorization: Digest fake-digest-777 failed",
        secret: "fake-digest-777",
      },
      {
        raw: "HTTP 407 Proxy-Authorization: Bearer fake-proxy-666 required",
        secret: "fake-proxy-666",
      },
    ];

    for (const item of cases) {
      const sanitized = sanitizeHandshakeReason(item.raw);
      expect(sanitized).toContain("[redacted]");
      expect(sanitized).not.toContain(item.secret);
    }
  });

  it("localizes high-frequency static MCP source errors across all 7 locales without relaxing credential/path redaction", async () => {
    const staticCases = [
      {
        raw: "MCP source is empty",
        key: "importErrorSourceEmpty",
      },
      {
        raw: "MCP source command is empty",
        key: "importErrorSourceCommandEmpty",
      },
      {
        raw: "MCP source path does not exist",
        key: "importErrorSourcePathNotFound",
      },
      {
        raw: "No package.json, pyproject.toml, or Dockerfile found",
        key: "importErrorNoManifestFound",
      },
      {
        raw: "Invalid MCP source URL",
        key: "importErrorInvalidSourceUrl",
      },
      {
        raw: "Invalid URL",
        key: "importErrorInvalidSourceUrl",
      },
    ] as const;

    for (const locale of ALL_LOCALES) {
      const instance = await createTestI18n(locale.language);
      const t = instance.getFixedT(locale.language);
      for (const item of staticCases) {
        const ipcError = new Error(
          `Error invoking remote method 'mcp:server:createFromSource': Error: ${item.raw}`,
        );
        expect(formatMcpImportErrorMessage(ipcError, t)).toBe(
          locale.bundle.mcp[item.key],
        );
      }
    }

    // 即使消息拼接了未授权路径或密钥，也不得命中白名单，仍回落通用脱敏文案
    const zhI18n = await createTestI18n("zh");
    const zhT = zhI18n.getFixedT("zh");
    const dirtyPathError = new Error(
      "MCP source path does not exist: /Users/demo/secret-key-123",
    );
    const formattedDirty = formatMcpImportErrorMessage(dirtyPathError, zhT);
    expect(formattedDirty).toBe(zh.mcp.importErrorGeneric);
    expect(formattedDirty).not.toContain("/Users/demo");
    expect(formattedDirty).not.toContain("secret-key-123");
  });
});
