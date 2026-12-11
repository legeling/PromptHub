import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_GITLAB_HOST,
  DEFAULT_GITLAB_USERNAME,
  isConfiguredGitLabRepoHost,
  isGitLabCustomUsername,
  matchesGitLabTargetHost,
  normalizeGitLabHost,
  resolveEffectiveGitLabHost,
  resolveGitLabAuthConfig,
  sanitizeGitLabCredentialField,
  sanitizeGitLabUsernameField,
} from "@prompthub/shared/utils/gitlab-auth";
import { getSkillPackageReadErrorCode } from "@prompthub/shared/utils/skill-package-read-error";

test("normalizes self-hosted GitLab host and origin values while rejecting unsafe inputs", () => {
  assert.equal(normalizeGitLabHost(""), "");
  assert.equal(normalizeGitLabHost("   "), "");
  assert.equal(normalizeGitLabHost("GitLab.Company.COM"), "gitlab.company.com");
  assert.equal(
    normalizeGitLabHost("https://GitLab.Company.COM:8443/"),
    "gitlab.company.com:8443",
  );
  assert.equal(normalizeGitLabHost("https://gitlab.com:443"), "gitlab.com");
  assert.equal(normalizeGitLabHost("http://gitlab.local:80"), "gitlab.local");
  assert.equal(normalizeGitLabHost("127.0.0.1:8080"), "127.0.0.1:8080");

  assert.equal(normalizeGitLabHost("user:pass@gitlab.company.com"), "");
  assert.equal(normalizeGitLabHost("https://gitlab.company.com/group"), "");
  assert.equal(normalizeGitLabHost("https://gitlab.company.com?a=1"), "");
  assert.equal(normalizeGitLabHost("gitlab.company.com\nInjected: 1"), "");
  assert.equal(normalizeGitLabHost("gitlab company.com"), "");
  assert.equal(resolveEffectiveGitLabHost(""), DEFAULT_GITLAB_HOST);
  // Explicit non-empty invalid gitlabHost must fail closed (never fall back to gitlab.com).
  assert.equal(
    resolveEffectiveGitLabHost("https://gitlab.company.com/group/repo"),
    "",
  );
  assert.equal(
    resolveEffectiveGitLabHost("user:pass@gitlab.company.com"),
    "",
  );
  assert.equal(
    matchesGitLabTargetHost(
      "https://gitlab.com/org/repo",
      "https://gitlab.company.com/group/repo",
    ),
    false,
  );
});

test("resolves GitLab auth defaults and enforces strict host[:port] scoping", () => {
  assert.equal(resolveGitLabAuthConfig({}), null);
  assert.equal(
    resolveGitLabAuthConfig({ gitlabToken: "glpat-\nbad" }),
    null,
  );
  // Control-character-only gitlabHost values must fail closed and NEVER fall back to gitlab.com.
  for (const controlHost of ["\r\n", "\u0000", " \n "]) {
    assert.equal(resolveEffectiveGitLabHost(controlHost), "");
    assert.equal(
      matchesGitLabTargetHost("https://gitlab.com/org/repo", controlHost),
      false,
    );
    assert.equal(
      resolveGitLabAuthConfig({
        gitlabHost: controlHost,
        gitlabToken: "glpat-enterprise-secret",
      }),
      null,
    );
  }
  // Invalid non-empty gitlabHost must NEVER silently rebind an enterprise token to gitlab.com.
  assert.equal(
    resolveGitLabAuthConfig({
      gitlabHost: "https://gitlab.corp.internal/group/repo",
      gitlabToken: "glpat-enterprise-secret",
    }),
    null,
  );
  assert.equal(
    resolveGitLabAuthConfig({
      gitlabHost: "user@gitlab.corp.internal",
      gitlabToken: "glpat-enterprise-secret",
    }),
    null,
  );
  assert.equal(
    resolveGitLabAuthConfig({
      gitlabHost: "ftp://gitlab.corp.internal",
      gitlabToken: "glpat-enterprise-secret",
    }),
    null,
  );
  // RFC 7617 forbids ':' in Basic Auth usernames.
  assert.equal(sanitizeGitLabUsernameField("alice:evil"), null);
  assert.equal(sanitizeGitLabUsernameField("alice\nbad"), null);
  assert.equal(sanitizeGitLabUsernameField("  alice  "), "alice");
  assert.equal(sanitizeGitLabUsernameField(""), "");
  assert.equal(
    resolveGitLabAuthConfig({
      gitlabHost: "gitlab.corp.internal",
      gitlabUsername: "alice:evil",
      gitlabToken: "glpat-enterprise-secret",
    }),
    null,
  );
  assert.equal(sanitizeGitLabCredentialField("  alice  "), "alice");
  assert.equal(sanitizeGitLabCredentialField("alice\r\nbad"), "");

  const defaultAuth = resolveGitLabAuthConfig({
    gitlabToken: "  glpat_default_token  ",
  });
  assert.deepEqual(defaultAuth, {
    host: DEFAULT_GITLAB_HOST,
    username: DEFAULT_GITLAB_USERNAME,
    token: "glpat_default_token",
    isCustomHost: false,
  });
  assert.equal(isGitLabCustomUsername(defaultAuth?.username), false);
  assert.equal(isGitLabCustomUsername(""), false);
  assert.equal(isGitLabCustomUsername("OAUTH2"), false);
  assert.equal(isGitLabCustomUsername("alice"), true);

  const customAuth = resolveGitLabAuthConfig({
    gitlabHost: "https://GitLab.Corp.Internal:8443",
    gitlabUsername: "alice",
    gitlabToken: "secret-pass",
  });
  assert.deepEqual(customAuth, {
    host: "gitlab.corp.internal:8443",
    username: "alice",
    token: "secret-pass",
    isCustomHost: true,
  });

  assert.equal(
    matchesGitLabTargetHost(
      "https://gitlab.corp.internal:8443/team/skills",
      customAuth?.host,
    ),
    true,
  );
  assert.equal(
    matchesGitLabTargetHost(
      "https://gitlab.corp.internal/team/skills",
      customAuth?.host,
    ),
    false,
  );
  assert.equal(
    matchesGitLabTargetHost("https://github.com/acme/skills", ""),
    false,
  );
  assert.equal(
    matchesGitLabTargetHost("https://gitlab.com.evil.example/a/b", ""),
    false,
  );

  assert.equal(isConfiguredGitLabRepoHost("gitlab.com", ""), true);
  assert.equal(
    isConfiguredGitLabRepoHost(
      "gitlab.corp.internal:8443",
      "https://gitlab.corp.internal:8443",
    ),
    true,
  );
  assert.equal(
    isConfiguredGitLabRepoHost("github.com", "gitlab.corp.internal:8443"),
    false,
  );
});

test("classifies GitLab HTTP 401/403 and auth failures into gitlab-authentication", () => {
  assert.equal(
    getSkillPackageReadErrorCode(
      new Error("GitLab HTTP 401 fetching remote content"),
    ),
    "gitlab-authentication",
  );
  assert.equal(
    getSkillPackageReadErrorCode(
      new Error("GitLab HTTP 403 fetching remote content"),
    ),
    "gitlab-authentication",
  );
  assert.equal(
    getSkillPackageReadErrorCode(
      new Error(
        "SKILL_PACKAGE_READ:gitlab-authentication; Git clone failed with code 128",
      ),
    ),
    "gitlab-authentication",
  );
});
