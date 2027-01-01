import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

describe("windows installer config", () => {
  const configPath = path.join(process.cwd(), "electron-builder.config.cjs");
  const guard = fs.readFileSync("resources/upgrade-data.nsh", "utf8");
  const hooks = fs.readFileSync("resources/installer.nsh", "utf8");

  // 从实际打包工具解析依赖，避免只检查补丁文本而漏掉安装时未生效的情况。
  const builder = require.resolve("app-builder-lib/package.json", {
    paths: [path.dirname(require.resolve("electron-builder/package.json"))],
  });
  const template = (name: string): string =>
    fs.readFileSync(
      path.join(path.dirname(builder), "templates", "nsis", name),
      "utf8",
    );

  const loadConfig = (releaseSign: boolean) => {
    const previousValue = process.env.PROMPTHUB_MAC_RELEASE_SIGN;
    process.env.PROMPTHUB_MAC_RELEASE_SIGN = releaseSign ? "true" : "false";

    delete require.cache[require.resolve(configPath)];
    const config = require(configPath) as {
      extraResources?: Array<{ from?: string; to?: string }>;
      mac?: {
        entitlements?: string;
        entitlementsInherit?: string;
        hardenedRuntime?: boolean;
        identity?: string | null;
        notarize?: boolean;
      };
      nsis?: { guid?: string; include?: string };
    };
    delete require.cache[require.resolve(configPath)];

    if (previousValue === undefined) {
      delete process.env.PROMPTHUB_MAC_RELEASE_SIGN;
    } else {
      process.env.PROMPTHUB_MAC_RELEASE_SIGN = previousValue;
    }

    return config;
  };

  it("pins a stable NSIS guid and custom include", () => {
    const config = loadConfig(false);

    expect(config.nsis?.guid).toBe("16181c11-b075-53d6-87cb-f192f9b74217");
    expect(config.nsis?.include).toBe("resources/installer.nsh");
  });

  it("keeps local mac packaging unsigned by default", () => {
    const config = loadConfig(false);

    expect(config.mac?.hardenedRuntime).toBe(false);
    expect(config.mac?.identity).toBeNull();
    expect(config.mac?.notarize).toBeUndefined();
    expect(config.mac?.entitlements).toBeUndefined();
    expect(config.mac?.entitlementsInherit).toBeUndefined();
  });

  it("enables hardened runtime, notarization, and entitlements for release mac builds", () => {
    const config = loadConfig(true);

    expect(config.mac?.hardenedRuntime).toBe(true);
    expect(config.mac?.notarize).toBe(true);
    expect(config.mac?.identity).toBeUndefined();
    expect(config.mac?.entitlements).toBe("resources/entitlements.mac.plist");
    expect(config.mac?.entitlementsInherit).toBe(
      "resources/entitlements.mac.inherit.plist",
    );
  });

  it("ships the NSIS fallback include script", () => {
    const includePath = path.join(process.cwd(), "resources/installer.nsh");
    const contents = fs.readFileSync(includePath, "utf8");

    expect(contents).toContain("PROMPTHUB_INSTALL_STATE_KEY");
    expect(contents).toContain("customInit");
    expect(contents).toContain("customInstall");
  });

  it("copies the per-user Programs path up to its terminator and frees the Shell allocation", () => {
    const multiUser = template("multiUser.nsh");
    const instructions = multiUser
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .join("\n");

    // Shell 仅保证返回以 NUL 结尾的路径，按固定长度解引用可能读到未映射内存。
    expect(multiUser).not.toMatch(/\*\$\d+\s*\(\s*&w/i);
    expect(instructions).toContain(
      [
        'StrCpy $0 "$LocalAppData\\Programs"',
        "Push $1",
        "Push $2",
        "StrCpy $2 0",
        `System::Call 'SHELL32::SHGetKnownFolderPath(g "\${FOLDERID_UserProgramFiles}", i \${KF_FLAG_CREATE}, p 0, *p .r2)i.r1'`,
        "${If} $1 == 0",
        "System::Call 'KERNEL32::lstrcpynW(w .r0, p r2, i ${NSIS_MAX_STRLEN})p'",
        "${endif}",
        "${If} $2 != 0",
        "System::Call 'OLE32::CoTaskMemFree(p r2)'",
        "${endif}",
        "Pop $2",
        "Pop $1",
        'StrCpy $INSTDIR "$0\\${APP_FILENAME}"',
      ].join("\n"),
    );
  });

  it("protects data before either old uninstaller and restores it before launch", () => {
    const installer = template("installer.nsi");
    const section = template("installSection.nsh");
    const util = template("include/installUtil.nsh");
    expect(util).toContain("!insertmacro customUnInstallCheckCurrentUser");
    expect(util).toContain("!insertmacro customUnInstallCheck");

    // 若上游调整宏的执行位置，必须复核安装顺序，不能仅检查自定义脚本存在。
    expect(installer).toMatch(
      /!insertmacro customHeader[\s\S]*Section "install"[\s\S]*!include "installSection.nsh"/,
    );
    expect(section).toMatch(
      /!insertmacro uninstallOldVersion SHELL_CONTEXT[\s\S]*!insertmacro uninstallOldVersion HKEY_CURRENT_USER[\s\S]*!insertmacro customInstall[\s\S]*!insertmacro doStartApp/,
    );
    expect(hooks).toContain('!include "upgrade-data.nsh"');
    expect(hooks).toMatch(/!macro customInstall\s+Call phRestoreData/);
    expect(guard).toMatch(
      /!macro customHeader[\s\S]*Section "-Protect PromptHub data"[\s\S]*!insertmacro customCheckAppRunning[\s\S]*Call phCheckTree[\s\S]*Rename "\$INSTDIR\\data"/,
    );
    expect(guard).toContain('!define PH_PARK_SUFFIX ".prompthub-upgrade-data"');
    expect(guard).toContain('Rename "$phParked" "$INSTDIR\\data"');
    expect(guard).toMatch(/Function \.onInstFailed\s+Call phRestoreData/);
    expect(guard).toMatch(/Function \.onGUIEnd\s+Call phRestoreData/);
    expect(guard).not.toMatch(/taskkill|\/REBOOTOK/i);
  });

  it("normalizes absent directories without NSIS file lookup or truncated output", () => {
    const normalize = guard
      .split("Function phNormalizeRoot")[1]
      .split("FunctionEnd")[0];
    expect(guard).not.toMatch(/^\s*GetFullPathName\b/im);
    expect(normalize).toMatch(
      /Exch \$0\s+Push \$2\s+Push \$3\s+Push \$4\s+Push \$5\s+Push \$6/,
    );
    expect(normalize).toContain(
      "kernel32::GetFullPathNameW(w r0, i ${NSIS_MAX_STRLEN}, w .r2, p 0) i.r3",
    );
    expect(normalize).toMatch(
      /GetFullPathNameW[^\n]+\s+\S+ \$3 <= 0\s+\S+ \$3 >= \$\{NSIS_MAX_STRLEN\}\s+!insertmacro phStop/,
    );
    expect(normalize).toMatch(
      /PathIsRootW[\s\S]*StrCpy \$0 "\$0" -1[\s\S]*phAttributes "\$0"[\s\S]*\$4 == -1[\s\S]*Call GetFileParent[\s\S]*GetLongPathNameW/,
    );
    expect(normalize).toMatch(
      /GetLongPathNameW\(w r0, w \.r2, i \$\{NSIS_MAX_STRLEN\}\) i\.r3 \?e'\s+Pop \$4[\s\S]*\$4 != 2[\s\S]*\$4 != 3[\s\S]*\$3 >= \$\{NSIS_MAX_STRLEN\}/,
    );
    expect(normalize).toMatch(
      /StrCpy \$6 "\$6" "" \$4\s+StrLen \$4 \$6\s+IntOp \$3 \$3 \+ \$4\s+\S+ \$3 >= \$\{NSIS_MAX_STRLEN\}[\s\S]*!insertmacro phStop[\s\S]*StrCpy \$6 "\$2\$6"/,
    );
    expect(normalize).not.toContain("CreateDirectory");
    expect(guard).toMatch(
      /!macro phAttributes[\s\S]*\$5 != 2\s+\S+ \$5 != 3\s+!insertmacro phStop[\s\S]*PH_REPARSE_POINT/,
    );
    expect(guard).toMatch(
      /phAttributes "\$INSTDIR"\s+\S+ \$4 != -1\s+StrCpy \$phCheckingTarget "1"\s+Push "\$INSTDIR"\s+Call phCheckTree/,
    );
    expect(normalize).toMatch(
      /Pop \$6\s+Pop \$5\s+Pop \$4\s+Pop \$3\s+Pop \$2\s+Exch \$0\s+ClearErrors/,
    );
  });

  it("runs clean default and explicit installs before both existing acceptance paths", () => {
    const workflow = fs.readFileSync(
      "../../.github/workflows/windows-installer-acceptance.yml",
      "utf8",
    );
    expect(workflow).toMatch(
      /test-windows-clean-install\.ps1 -Installer \$installer[\s\S]*Invoke-CandidateSetup \$previousRoot 0/,
    );
    expect(workflow).toMatch(
      /test-windows-clean-install\.ps1 -Installer \$candidate[\s\S]*Install-PromptHubCandidate \$baseline \$origin/,
    );
    const probe = fs.readFileSync(
      "scripts/test-windows-clean-install.ps1",
      "utf8",
    );
    expect(probe).toContain("github-hosted");
    expect(probe).toContain("Join-Path $env:LOCALAPPDATA 'Programs'");
    expect(probe).toContain("Join-Path $parent 'PromptHub'");
    expect(probe).toContain("Join-Path $target 'Uninstall PromptHub.exe'");
    expect(probe).toContain("Join-Path $target 'PromptHub.exe'");
    expect(probe).toContain('if ($Explicit) { $arguments += "/D=$target" }');
    expect(probe).not.toMatch(/New-Item|CreateDirectory|Remove-Item/);
    expect(probe).toContain("$env:ProgramFiles");
    for (const scope of ["/currentuser", "/allusers"]) {
      expect(probe).toContain("Invoke-CleanInstall '" + scope + "' -Default");
      expect(probe).toContain("Invoke-CleanInstall '" + scope + "' -Explicit");
    }
    expect(probe).toMatch(
      /Test-Path -LiteralPath \$parent[\s\S]*'\/S', \$Scope[\s\S]*\/D=\$target[\s\S]*Test-Path -LiteralPath \$target[\s\S]*Start-Process -FilePath \$Installer[\s\S]*ExitCode -ne 0[\s\S]*InstallLocation[\s\S]*smoke-windows-packaged-startup\.mts[\s\S]*finally[\s\S]*Start-Process -FilePath \$uninstaller[\s\S]*ExitCode -ne 0[\s\S]*Test-Path -LiteralPath \$target/,
    );
  });

  it("normalizes both roots and scans a distinct existing install before allowing a move", () => {
    expect(hooks).toMatch(
      /StrCpy \$installMode all\s+StrCpy \$hasPerMachineInstallation "1"/,
    );
    expect(guard).toContain("!insertmacro phNormalizeRoot $INSTDIR");
    expect(guard).toMatch(
      /phNormalizeRoot \$1\s+!insertmacro phAttributes "\$1"\s+\S+ \$4 != -1\s+\S+ \$1 != \$INSTDIR\s+!insertmacro phAttributes "\$1\\data"[\s\S]*?Push "\$1"\s+Call phCheckTree/,
    );
    expect(guard).toMatch(
      /phAttributes "\$2"\s+\S+ \$4 == -1\s+StrCpy \$phMissing/,
    );
  });

  it("restores synchronously on both uninstall failures and second process timeout", () => {
    const failure = guard
      .split("!macro phCheckUninstallResult")[1]
      .split("!macroend")[0];
    expect(failure).toMatch(
      /\$\{Errors\}[\s\S]*\$R0 == 0[\s\S]*Call phRestoreData[\s\S]*SetErrorLevel [^\n]+\s+Quit/,
    );
    expect(guard).toMatch(
      /!macro customUnInstallCheck\s+[\s\S]*?phCheckUninstallResult \$phMissingHKLM/,
    );
    expect(guard).toMatch(
      /!macro customUnInstallCheckCurrentUser\s+!insertmacro phCheckUninstallResult \$phMissingHKCU/,
    );
    expect(guard).toMatch(
      /IDRETRY phWaitAgain\s+!ifndef BUILD_UNINSTALLER\s+Call phRestoreData\s+!endif\s+SetErrorLevel/,
    );
    const restore = guard
      .split("Function phRestoreData")[1]
      .split("FunctionEnd")[0];
    expect(restore).toMatch(
      /phRestoring != "1"\s+StrCpy \$phRestoring "1"\s+Push \$4\s+Push \$5/,
    );
    expect(restore).toMatch(
      /PH_RESTORE_ATTEMPTS[\s\S]*Rename [^\n]+[\s\S]*IntOp \$5 \$5 - 1[\s\S]*Sleep [^\n]+\s+Goto phRetryRestore/,
    );
    expect(restore).toMatch(/StrCpy \$phRestoring ""\s+Pop \$5\s+Pop \$4/);
  });

  it("checks only registrations removed by the selected installation scope", () => {
    const section = guard.split('Section "-Protect PromptHub data"')[1];
    expect(
      section.match(/!insertmacro phCheckRegistration HKLM/g),
    ).toHaveLength(1);
    expect(section).toMatch(
      /!insertmacro phCheckRegistration HKCU\s+\$\{if\} \$installMode == "all"\s+!insertmacro phCheckRegistration HKLM\s+\$\{endif\}/,
    );
  });

  it("checks the final uninstall directory in a mandatory section before template deletion", () => {
    expect(template("installer.nsi")).toMatch(
      /!insertmacro customHeader[\s\S]*!include "uninstaller.nsh"/,
    );
    expect(template("assistedInstaller.nsh")).toMatch(
      /GetOptions\} \$R0 "\/currentuser" \$R1\s+\S+ \S+\s+StrCpy \$hasPerMachineInstallation "0"\s+StrCpy \$hasPerUserInstallation "1"[\s\S]*!insertmacro setInstallModePerUser/,
    );
    expect(template("installSection.nsh")).toMatch(
      /!insertmacro uninstallOldVersion SHELL_CONTEXT[\s\S]*\$\{if\} \$installMode == "all"\s+!insertmacro uninstallOldVersion HKEY_CURRENT_USER/,
    );
    expect(template("multiUserUi.nsh")).toMatch(
      /MultiUser.InstallModeLeave_[\s\S]*!insertmacro setInstallModePerAllUsers[\s\S]*!insertmacro setInstallModePerUser/,
    );
    expect(template("uninstaller.nsh")).toMatch(
      /Function un.onInit[\s\S]*!insertmacro initMultiUser[\s\S]*!insertmacro customUnInit[\s\S]*Section "un.install"[\s\S]*Call un.atomicRMDir[\s\S]*RMDir \/r \$INSTDIR/,
    );
    expect(guard).not.toContain("!macro customUnInit");
    expect(guard).toMatch(
      /!macro customHeader\s+!ifdef BUILD_UNINSTALLER[\s\S]*Section "un.-Protect PromptHub data"\s+SectionIn RO\s+!insertmacro phAttributes "\$INSTDIR"\s+\S+ \$4 != -1[\s\S]*phAttributes "\$INSTDIR\\data"\s+\S+ \$4 != -1\s+!insertmacro phStop[\s\S]*Call un.phCheckTree\s+\S+endif\}\s+ClearErrors\s+SectionEnd/,
    );
    expect(guard).toMatch(/FindClose \$1\s+ClearErrors/);
    expect(guard).toContain("Uninstall stopped");
  });

  it("checks the candidate installer hooks and runs the isolated NSIS upgrade probe", () => {
    const workflow = fs.readFileSync(
      path.resolve("../../.github/workflows/windows-installer-acceptance.yml"),
      "utf8",
    );
    expect(workflow).toContain("apps/desktop/resources/installer.nsh");
    expect(workflow).toContain("apps/desktop/resources/upgrade-data.nsh");
    expect(workflow).toContain("apps/desktop/electron-builder.config.cjs");
    expect(workflow).toContain("realpathSync.native(process.env.RUNNER_TEMP)");
    expect(workflow).toContain("$env:RUNNER_TEMP = $runnerRoot");
    expect(workflow).toMatch(
      /Invoke-CandidateSetup \$previousRoot 0[\s\S]*'IndexedDB'[\s\S]*Invoke-CandidateSetup \$installRoot 2[\s\S]*::Delete\(\$marker, \$false\)[\s\S]*Invoke-CandidateSetup \$installRoot 0/,
    );
    const smoke = fs.readFileSync(
      "scripts/smoke-windows-packaged-startup.mts",
      "utf8",
    );
    expect(smoke).toMatch(
      /fixture\?\.target \?\? defaultRoot[\s\S]*seedUpgradeProfile\(userDataPath\)[\s\S]*path.join\(userDataPath, "logs", STARTUP_LOG\)/,
    );
    expect(smoke).toMatch(
      /verifyInstallerUpgrade\(fixture, root\)[\s\S]*mkdirSync\(path.join\(defaultRoot, "logs"\)[\s\S]*secondLaunch = await launchPackagedApp[\s\S]*eventOffset: firstLaunch.nextEventOffset[\s\S]*verifyUpgradeData\(userDataPath\)/,
    );
    expect(smoke).toMatch(
      /renameSync\(uninstaller, held\)[\s\S]*upgradeFingerprint\(target\)[\s\S]*finally[\s\S]*renameSync\(held, uninstaller\)/,
    );
    expect(smoke).toContain('const CURRENT_USER = "/currentuser"');
    expect(smoke).toMatch(/"\/S",\s*CURRENT_USER,\s*"--updated",\s*`\/D=/);
    expect(smoke).toMatch(
      /spawnSync\(\s*uninstaller,[\s\S]*?CURRENT_USER,[\s\S]*?_\?=[\s\S]*?removal.status !== PROTECTION_STOP_CODE[\s\S]*?upgradeFingerprint\(target\) !== before/,
    );
    expect(smoke).toContain(
      "ownedPaths.push(fixture.target, fixture.parked, fixture.sentinel)",
    );
    expect(workflow).toContain(
      "scripts/smoke-windows-packaged-startup.mts $env:PROMPTHUB_E2E_EXECUTABLE_PATH --verify-installer $installer",
    );
  });

  it("ships the pinned Codex Dream Skin runtime outside the asar archive", () => {
    const config = loadConfig(false);
    const runtimeRoot = path.join(
      process.cwd(),
      "resources",
      "codex-dream-skin",
    );

    expect(config.extraResources).toContainEqual({
      from: "resources/codex-dream-skin",
      to: "codex-dream-skin",
    });
    expect(
      fs.readFileSync(path.join(runtimeRoot, "VERSION"), "utf8").trim(),
    ).toBe("1.2.0");
    expect(
      fs.existsSync(
        path.join(runtimeRoot, "macos", "scripts", "start-dream-skin-macos.sh"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(runtimeRoot, "windows", "scripts", "start-dream-skin.ps1"),
      ),
    ).toBe(true);
  });
});
