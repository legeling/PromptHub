import { beforeAll, describe, expect, it } from "vitest";

import {
  getPluginBatchInstallResultMessage,
  getPluginInstallErrorMessage,
} from "../../../src/renderer/components/plugin/plugin-manager-utils";

import { createTestI18n } from "../../helpers/i18n";

describe("Plugin install error presentation", () => {
  let t: Awaited<ReturnType<typeof createTestI18n>>["t"];
  beforeAll(async () => {
    t = (await createTestI18n("en")).t;
  });

  it("replaces proxy and download internals with one actionable message", () => {
    const message = getPluginInstallErrorMessage(
      new Error(
        "Error invoking remote method 'plugin:market:install': CorePluginError: Git command failed (128): CONNECT tunnel failed, response 503",
      ),
      t,
    );

    expect(message).toBe(
      "Could not download the Plugin. Check the proxy mode in Settings > Network Settings, then try again.",
    );
    expect(message).not.toContain("plugin:market:install");
    expect(message).not.toContain("Git");
  });

  it("explains source access failures", () => {
    expect(
      getPluginInstallErrorMessage(
        new Error("fatal: repository 'https://example.test/private' not found"),
        t,
      ),
    ).toBe(
      "Plugin source is unavailable or access was denied. Check the repository address and permissions, then try again.",
    );
  });

  it("classifies the IPC Git clone timeout as a network failure", () => {
    const message = getPluginInstallErrorMessage(
      new Error(
        "Error invoking remote method 'plugin:source:updateStatus': CorePluginError: Git clone timed out after 30s for URL: https://github.com/openai/plugins",
      ),
      t,
    );
    expect(message).toBe(
      "Could not download the Plugin. Check the proxy mode in Settings > Network Settings, then try again.",
    );
    expect(message).not.toMatch(/CorePluginError|plugin:source|github.com/);
  });

  it("explains package validation failures", () => {
    expect(
      getPluginInstallErrorMessage(new Error("Plugin manifest is invalid"), t),
    ).toBe(
      "The Plugin package failed validation. Its manifest, size, or file paths are invalid; choose another source or report the store item.",
    );
  });

  it("explains duplicate and local storage failures", () => {
    expect(
      getPluginInstallErrorMessage(
        new Error("CorePluginError: Plugin 已安装: Linear"),
        t,
      ),
    ).toBe("This Plugin is already installed. Open My Plugins to manage it.");
    expect(
      getPluginInstallErrorMessage(
        new Error("ENOSPC: no space left on device"),
        t,
      ),
    ).toBe(
      "PromptHub could not save the Plugin locally. Check disk space and folder permissions, then try again.",
    );
  });

  it("explains Git failures without exposing command internals", () => {
    const message = getPluginInstallErrorMessage(
      new Error("CorePluginError: GIT_FAILED: spawn git ENOENT"),
      t,
    );

    expect(message).toBe(
      "PromptHub could not run Git to download the Plugin. Check that Git is available and the source can be reached.",
    );
    expect(message).not.toContain("ENOENT");

    const unavailableMessage = getPluginInstallErrorMessage(
      new Error(
        "Error invoking remote method 'plugin:source:import': CorePluginError: GIT_EXECUTABLE_UNAVAILABLE: Git is not installed or is not available in PATH; this source cannot use public HTTPS archive fallback — install Git and retry",
      ),
      t,
    );
    expect(unavailableMessage).toBe(
      "PromptHub could not run Git to download the Plugin. Check that Git is available and the source can be reached.",
    );
    expect(unavailableMessage).not.toContain("GIT_EXECUTABLE_UNAVAILABLE");
  });

  it("classifies dual-transport network, SSRF source, and archive validation errors accurately", () => {
    expect(
      getPluginInstallErrorMessage(
        new Error(
          "CorePluginError: HTTPS archive fallback failed: Remote content request timed out; Git transport failed: GIT_EXECUTABLE_UNAVAILABLE: Git is not installed",
        ),
        t,
      ),
    ).toBe(
      "Could not download the Plugin. Check the proxy mode in Settings > Network Settings, then try again.",
    );

    expect(
      getPluginInstallErrorMessage(
        new Error(
          "CorePluginError: Access to internal or local network addresses is not allowed for Plugin archive fallback",
        ),
        t,
      ),
    ).toBe(
      "Plugin source is unavailable or access was denied. Check the repository address and permissions, then try again.",
    );

    expect(
      getPluginInstallErrorMessage(
        new Error(
          "CorePluginError: Plugin archive contains unsupported symbolic link or special file",
        ),
        t,
      ),
    ).toBe(
      "The Plugin package failed validation. Its manifest, size, or file paths are invalid; choose another source or report the store item.",
    );

    expect(
      getPluginInstallErrorMessage(
        new Error("CorePluginError: Plugin archive is not a valid ZIP file"),
        t,
      ),
    ).toBe(
      "The Plugin package failed validation. Its manifest, size, or file paths are invalid; choose another source or report the store item.",
    );

    expect(
      getPluginInstallErrorMessage(
        new Error(
          "Error invoking remote method 'plugin:market:install': CorePluginError: Plugin archive exceeds package file count",
        ),
        t,
      ),
    ).toBe(
      "The Plugin package failed validation. Its manifest, size, or file paths are invalid; choose another source or report the store item.",
    );

    expect(
      getPluginInstallErrorMessage(
        new Error(
          "CorePluginError: Plugin archive total extracted size exceeds limit",
        ),
        t,
      ),
    ).toBe(
      "The Plugin package failed validation. Its manifest, size, or file paths are invalid; choose another source or report the store item.",
    );

    expect(
      getPluginInstallErrorMessage(
        new Error(
          "CorePluginError: Downloaded Plugin manifest version (2.0.0) does not match preview (1.0.0)",
        ),
        t,
      ),
    ).toBe(
      "The Plugin package failed validation. Its manifest, size, or file paths are invalid; choose another source or report the store item.",
    );

    expect(
      getPluginInstallErrorMessage(
        new Error(
          "Error invoking remote method 'plugin:market:preview': CorePluginError: Remote Plugin manifest preview requires a supported repository URL",
        ),
        t,
      ),
    ).toBe(
      "Plugin source is unavailable or access was denied. Check the repository address and permissions, then try again.",
    );
  });

  it("keeps an actionable sanitized reason for unexpected failures", () => {
    expect(
      getPluginInstallErrorMessage(
        new Error(
          "Error invoking remote method 'plugin:market:install': CorePluginError: Plugin activation step failed",
        ),
        t,
      ),
    ).toBe(
      "Could not complete this Plugin operation. Reason: Plugin activation step failed. Review the reason and try again.",
    );
  });

  it("removes source URLs and local paths from unexpected failure details", () => {
    const message = getPluginInstallErrorMessage(
      new Error(
        "Activation failed for https://example.test/plugin at /Users/example/Library/Application Support/PromptHub/data/plugins/item",
      ),
      t,
    );

    expect(message).toContain("Reason: Activation failed for [Plugin source]");
    expect(message).toContain("[local path]");
    expect(message).not.toContain("example.test");
    expect(message).not.toContain("/Users/example");
  });

  it("includes the first explained failure in a batch result", () => {
    expect(
      getPluginBatchInstallResultMessage({
        failed: 2,
        firstFailure:
          "Plugin source is unavailable or access was denied. Check the repository address and permissions, then try again.",
        succeeded: 1,
        t,
      }),
    ).toBe(
      "Batch install finished: 1 succeeded, 2 failed. First failure: Plugin source is unavailable or access was denied. Check the repository address and permissions, then try again.",
    );
  });
});
