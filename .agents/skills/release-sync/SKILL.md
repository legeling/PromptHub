---
name: release-sync
description: PromptHub release update skill. Use for `/update-readme`, version bumps, changelog updates, release dispatch verification, GUI screenshot/doc refresh, and multilingual release/documentation alignment.
---

# PromptHub Release Sync

Use this skill for version bumps, release preparation, changelog or README
updates, release metadata alignment, screenshots, and multilingual release material.

## Read First

1. `AGENTS.md`
2. `docs/subsystems/release-ci.md`
3. `release-channels.json`
4. `package.json`, workspace package manifests, and the newest relevant
   `CHANGELOG.md` section

Do not treat this skill as a second release-policy source. Stable release
semantics belong in `docs/subsystems/release-ci.md`; this skill is the
execution procedure.

## Establish Scope

Before editing, identify:

- target version and release date
- stable, prerelease, historical prerelease, or docs-only update
- affected distributions: desktop, CLI, self-hosted web, worker, mobile
- whether public copy, in-app copy, screenshots, installers, or signing changed

## Source And Sync Order

1. Update version-bearing manifests for affected distributions, including the
   root and workspace packages when the monorepo version changes.
2. Update `CHANGELOG.md` and, once a release is explicitly published (not merely
   prepared), update `release-channels.json`. Apply the Public Release Notes
   contract in `docs/subsystems/release-ci.md`; review the exact version section
   against shipped behavior before synchronizing public copies:
   - For **`0.6.5` and all subsequent releases**, use the **block-split bilingual
     format** (no interleaved bilingual bullets):
     - Upper half: pure English headings & entries (no Han characters).
     - Separator: `---` followed by a standalone `<!-- lang:zh -->` marker line.
     - Lower half: pure Chinese headings & entries matching the English half.
   - Keep `0.6.4` (and older archived sections) in their existing legacy format;
     the desktop updater falls back to legacy bilingual projection whenever
     `<!-- lang:zh -->` is absent.
3. Sync repository-facing documentation:
   - `README.md`
   - `docs/README.md`
   - `docs/README.en.md`
   - `docs/README.zh-TW.md`
   - `docs/README.ja.md`
   - `docs/README.de.md`
   - `docs/README.es.md`
   - `docs/README.fr.md`
4. Verify published release metadata stays aligned with `release-channels.json`
   and `CHANGELOG.md` via `scripts/release-metadata.test.mjs` and
   `scripts/version-alignment.test.mjs`. The standalone marketing site rebuilds
   automatically on stable releases via the `prompthub-release-published`
   `repository_dispatch` event in `.github/workflows/release.yml`.
5. When desktop user-facing copy changed, synchronize all locale files under
   `apps/desktop/src/renderer/i18n/locales/`.
6. When visible GUI or feature emphasis changed, inspect and update matching
   assets under `docs/imgs/`.
7. Synchronize durable contract changes into the owning living docs under
   `docs/subsystems/` (and `docs/adr/` when a cross-subsystem architecture
   decision changed).

## Release Semantics

- Stable-facing badges, default downloads, and install instructions continue
  to point to the latest published `stable` version in `release-channels.json`
  when preparing a prerelease.
- Historical prereleases below an existing stable version are manual testing
  artifacts, not the default upgrade path.
- Do not document a GUI state without matching current UI evidence or updated
  screenshots.
- Do not silently skip localized docs or locale files; record why a surface is
  unaffected.
- When mentioning CLI availability, distinguish the CLI/npm distribution (`prompthub-cli`) from
  desktop-bundled behavior.
- Rely on `release-channels.json` and the stable release `repository_dispatch` trigger instead of maintaining a duplicate site copy in this repository.

## Verification

Run the lowest relevant checks first, then:

- `pnpm docs:check` and `node --test scripts/release-metadata.test.mjs scripts/version-alignment.test.mjs`
- `pnpm verify:release:quick` for local release-impacting changes
- `pnpm verify:release` before tagging or publishing a release candidate
- platform signing/notarization checks required by
  `docs/subsystems/release-ci.md` for packaged macOS artifacts

The quick profile is diagnostic and does not grant release approval.

## Completion Report

Report:

- target version and release type
- affected distributions and manifests
- release metadata & dispatch alignment status
- screenshot status
- updated docs and locales
- verification results
- intentionally skipped surfaces and remaining release risk
