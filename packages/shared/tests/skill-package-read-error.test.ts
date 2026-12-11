import assert from "node:assert/strict";
import test from "node:test";

import {
  getSkillPackageReadErrorCode,
  stripElectronIpcErrorPrefix,
} from "@prompthub/shared/utils/skill-package-read-error";

test("strips single and nested Electron IPC remote-method wrapper prefixes", () => {
  assert.equal(
    stripElectronIpcErrorPrefix(
      "Error invoking remote method 'skill:scanRemoteGithub': Error: HTTP 401 fetching remote content",
    ),
    "HTTP 401 fetching remote content",
  );
  assert.equal(
    stripElectronIpcErrorPrefix(
      "Error: Error invoking remote method 'skill:scanRemoteGithub': TypeError: GitLab HTTP 401 fetching remote content",
    ),
    "GitLab HTTP 401 fetching remote content",
  );
  assert.equal(
    stripElectronIpcErrorPrefix(
      "Error invoking remote method 'outer': Error: Error invoking remote method 'skill:scanRemoteGithub': HTTP 429 fetching remote content",
    ),
    "HTTP 429 fetching remote content",
  );
  assert.equal(
    stripElectronIpcErrorPrefix("Plain business error"),
    "Plain business error",
  );
});

test("classifies Electron IPC-wrapped skill:scanRemoteGithub errors without channel-name false positives", () => {
  assert.equal(
    getSkillPackageReadErrorCode(
      new Error(
        "Error invoking remote method 'skill:scanRemoteGithub': Error: HTTP 401 fetching remote content",
      ),
    ),
    "permission-denied",
  );

  assert.equal(
    getSkillPackageReadErrorCode(
      new Error(
        "Error invoking remote method 'skill:scanRemoteGithub': Error: GitLab HTTP 401 fetching remote content",
      ),
    ),
    "gitlab-authentication",
  );

  assert.equal(
    getSkillPackageReadErrorCode(
      new Error(
        "Error invoking remote method 'skill:scanRemoteGithub': Error: GitHub HTTP 401 fetching remote content",
      ),
    ),
    "github-authentication",
  );

  const wrapped429Code = getSkillPackageReadErrorCode(
    new Error(
      "Error invoking remote method 'skill:scanRemoteGithub': Error: HTTP 429 fetching remote content",
    ),
  );
  assert.notEqual(wrapped429Code, "github-rate-limit");
  assert.equal(wrapped429Code, "network-unavailable");

  // Explicit SKILL_PACKAGE_READ marker still takes highest priority even inside an IPC wrapper.
  assert.equal(
    getSkillPackageReadErrorCode(
      new Error(
        "Error invoking remote method 'skill:scanRemoteGithub': Error: SKILL_PACKAGE_READ:gitlab-authentication; GitHub mirror 401",
      ),
    ),
    "gitlab-authentication",
  );
});
