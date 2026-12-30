import {
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sqlite3Wasm from "node-sqlite3-wasm";
import {
  seedPackagedSkillRecovery,
  verifyBlockedSkillRecovery,
  verifyPackagedSkillRecovery,
} from "./packaged-skill-recovery-fixture.mts";

import {
  removePackagedStartupRoot,
  waitForPackagedProcessExit,
} from "./packaged-startup-cleanup.mts";

type SeedDatabase = {
  exec: (sql: string) => void;
  all: (sql: string) => Array<Record<string, unknown>>;
  close: () => void;
};

const SeedDatabase = sqlite3Wasm.Database as new (path: string) => SeedDatabase;

const STARTUP_TIMEOUT_MS = 60_000;
const INSTALLER_TIMEOUT_MS = 180_000;
const PARKED_SUFFIX = ".prompthub-upgrade-data";
const VERIFY_INSTALLER = "--verify-installer";
const INSTALL_DIRECTORY = "prompthub-installed-acceptance";
const DOWNLOAD_DIRECTORY = "candidate-download";
const OLD_INSTALL_SENTINEL = "acceptance-old-install.txt";
const UNINSTALLER_NAME = "Uninstall PromptHub.exe";
const STARTUP_LOG = "startup.log";
const PROTECTION_STOP_CODE = 2;
const POLL_INTERVAL_MS = 250;
const PROCESS_EXIT_GRACE_MS = 5_000;
const MAX_CAPTURED_OUTPUT_CHARS = 64 * 1024;
const MAX_DIAGNOSTIC_FILES = 200;
const MAX_DIAGNOSTIC_LOG_CHARS = 64 * 1024;
const PACKAGED_STARTUP_SMOKE_APP_DATA_ENV =
  "PROMPTHUB_PACKAGED_STARTUP_SMOKE_APP_DATA";
const PACKAGED_STARTUP_SMOKE_AUTO_EXIT_ENV =
  "PROMPTHUB_PACKAGED_STARTUP_SMOKE_AUTO_EXIT";

interface StartupEvent {
  event?: unknown;
  status?: unknown;
  error?: unknown;
}

function seedUpgradeProfile(userDataPath: string): void {
  fs.mkdirSync(userDataPath, { recursive: true });
  const database = new SeedDatabase(path.join(userDataPath, "prompthub.db"));
  try {
    database.exec("CREATE TABLE startup_smoke (value TEXT NOT NULL)");
    database.exec("INSERT INTO startup_smoke (value) VALUES ('0.5.9')");
    database.exec(
      "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    database.exec(
      "INSERT INTO settings (key, value) VALUES ('startup-smoke-preserved', '0.5.9')",
    );
  } finally {
    database.close();
  }

  const markerPath = path.join(
    userDataPath,
    "backups",
    "safety-points",
    "upgrades",
    ".last-run-version.json",
  );
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(
    markerPath,
    `${JSON.stringify({ version: "0.5.9", updatedAt: new Date().toISOString() }, null, 2)}\n`,
    "utf8",
  );
  seedPackagedSkillRecovery(userDataPath);
}

function readStartupEvents(logPath: string): StartupEvent[] {
  try {
    return fs
      .readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as StartupEvent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function verifyUpgradeData(userDataPath: string): void {
  verifyPackagedSkillRecovery(userDataPath);
  const file = path.join(userDataPath, "data", "prompthub.db");
  if (!fs.existsSync(file)) throw new Error("Migrated database is missing");
  if (fs.existsSync(path.join(userDataPath, "prompthub.db"))) {
    throw new Error("Startup recreated a stale root-level database");
  }
  const database = new SeedDatabase(file);
  try {
    const rows = database.all(
      "SELECT value FROM settings WHERE key = 'startup-smoke-preserved'",
    );
    // Settings migration converts legacy raw strings to the canonical JSON encoding.
    if (rows.length !== 1 || rows[0].value !== JSON.stringify("0.5.9")) {
      throw new Error(
        `Upgrade did not preserve the fixture setting: ${JSON.stringify(rows)}`,
      );
    }
  } finally {
    database.close();
  }
}

function appendBounded(current: string, chunk: Buffer): string {
  return `${current}${chunk.toString("utf8")}`.slice(
    -MAX_CAPTURED_OUTPUT_CHARS,
  );
}

function collectDiagnosticFiles(rootPath: string): string[] {
  const files: string[] = [];
  const pending = [rootPath];
  while (pending.length > 0 && files.length < MAX_DIAGNOSTIC_FILES) {
    const directoryPath = pending.shift();
    if (!directoryPath) break;
    let entries: fs.Dirent[];
    try {
      entries = fs
        .readdirSync(directoryPath, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= MAX_DIAGNOSTIC_FILES) break;
      const entryPath = path.join(directoryPath, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        pending.push(entryPath);
      } else if (entry.isFile()) {
        files.push(entryPath);
      }
    }
  }
  return files;
}

function formatFailureDiagnostics(rootPath: string, output: string): string {
  const files = collectDiagnosticFiles(rootPath);
  const relativeFiles = files.map((filePath) =>
    path.relative(rootPath, filePath),
  );
  const startupLogs = files
    .filter((filePath) => path.basename(filePath) === "startup.log")
    .map((filePath) => {
      let content: string;
      try {
        content = fs
          .readFileSync(filePath, "utf8")
          .slice(-MAX_DIAGNOSTIC_LOG_CHARS);
      } catch (error) {
        content = `<unreadable: ${error instanceof Error ? error.message : String(error)}>`;
      }
      return `--- ${path.relative(rootPath, filePath)} ---\n${content}`;
    });
  return [
    `Isolated root: ${rootPath}`,
    `Files (${relativeFiles.length}${files.length === MAX_DIAGNOSTIC_FILES ? "+" : ""}):`,
    relativeFiles.join("\n") || "<none>",
    "Startup logs:",
    startupLogs.join("\n") || "<none>",
    "Child output:",
    output || "<none>",
  ].join("\n");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

type ExpectedCanonicalStatus =
  | "waiting-renderer-migration"
  | "already-canonical";
type ExpectedMigrationStatus = "migrated" | "already-complete";

interface LaunchResult {
  events: StartupEvent[];
  nextEventOffset: number;
}

interface LaunchOptions {
  executablePath: string;
  environment: NodeJS.ProcessEnv;
  logPath: string;
  rootPath: string;
  eventOffset: number;
  expectedCanonicalStatus: ExpectedCanonicalStatus;
  expectedMigrationStatus: ExpectedMigrationStatus;
  expectedUpgradeStatus?: "snapshot-created" | "not-an-upgrade";
}

function readLaunchEvents(
  logPath: string,
  eventOffset: number,
): StartupEvent[] {
  return readStartupEvents(logPath).slice(eventOffset);
}

function findStartupFailure(events: StartupEvent[]): StartupEvent | undefined {
  return events.find((entry) =>
    [
      "startup:upgrade_backup_failed_to_bootstrap",
      "startup:canonical_storage_authority_failed",
    ].includes(String(entry.event)),
  );
}

function launchIsReady(
  events: StartupEvent[],
  expectedCanonicalStatus: ExpectedCanonicalStatus,
  expectedMigrationStatus: ExpectedMigrationStatus,
  expectedUpgradeStatus: "snapshot-created" | "not-an-upgrade",
): boolean {
  const windowReady = events.some(
    (entry) => entry.event === "startup:window_ready",
  );
  const canonicalReady = events.some(
    (entry) =>
      entry.event === "startup:canonical_storage_authority" &&
      entry.status === expectedCanonicalStatus,
  );
  const migrationReady = events.some(
    (entry) =>
      entry.event === "startup:renderer_persistence_migration" &&
      entry.status === expectedMigrationStatus,
  );
  if (expectedCanonicalStatus === "already-canonical") {
    return canonicalReady && migrationReady && windowReady;
  }
  const upgradeCreated = events.some(
    (entry) =>
      entry.event === "startup:upgrade_backup" &&
      entry.status === expectedUpgradeStatus,
  );
  return upgradeCreated && canonicalReady && migrationReady && windowReady;
}

async function waitForPackagedLaunch(
  child: ChildProcessWithoutNullStreams,
  logPath: string,
  eventOffset: number,
  expectedCanonicalStatus: ExpectedCanonicalStatus,
  expectedMigrationStatus: ExpectedMigrationStatus,
  expectedUpgradeStatus: "snapshot-created" | "not-an-upgrade",
  getOutput: () => string,
): Promise<StartupEvent[]> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const events = readLaunchEvents(logPath, eventOffset);
    const startupFailure = findStartupFailure(events);
    if (startupFailure) {
      throw new Error(
        `Packaged startup reported ${String(startupFailure.event)}: ${String(startupFailure.error ?? "unknown error")}`,
      );
    }
    if (
      launchIsReady(
        events,
        expectedCanonicalStatus,
        expectedMigrationStatus,
        expectedUpgradeStatus,
      )
    ) {
      return events;
    }
    if (child.exitCode !== null) {
      throw new Error(
        `Packaged app exited before startup completed (code ${child.exitCode}).\n${getOutput()}`,
      );
    }
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out waiting for packaged Windows upgrade startup.\n${getOutput()}`,
  );
}

function stopProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
  });
}

function spawnPackagedApp(
  executablePath: string,
  environment: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  return spawn(executablePath, [], {
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

async function launchPackagedApp({
  executablePath,
  environment,
  logPath,
  rootPath,
  eventOffset,
  expectedCanonicalStatus,
  expectedMigrationStatus,
  expectedUpgradeStatus = "snapshot-created",
}: LaunchOptions): Promise<LaunchResult> {
  let output = "";
  const child = spawnPackagedApp(executablePath, environment);
  child.stdout.on("data", (chunk: Buffer) => {
    output = appendBounded(output, chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output = appendBounded(output, chunk);
  });

  try {
    const events = await waitForPackagedLaunch(
      child,
      logPath,
      eventOffset,
      expectedCanonicalStatus,
      expectedMigrationStatus,
      expectedUpgradeStatus,
      () => output,
    );
    await waitForPackagedProcessExit(child, PROCESS_EXIT_GRACE_MS);
    if (child.exitCode !== 0) {
      throw new Error(
        `Packaged app did not exit cleanly after startup (code ${child.exitCode}).\n${output}`,
      );
    }
    return {
      events,
      nextEventOffset: readStartupEvents(logPath).length,
    };
  } catch (error) {
    console.error(formatFailureDiagnostics(rootPath, output));
    throw error;
  } finally {
    stopProcessTree(child);
    await waitForPackagedProcessExit(child, PROCESS_EXIT_GRACE_MS);
  }
}

async function reproduceReleasedSkillFailure(
  options: LaunchOptions,
  userDataPath: string,
): Promise<void> {
  try {
    await launchPackagedApp(options);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !error.message.includes("Unrecognized Skill directory requires recovery")
    )
      throw error;
    verifyBlockedSkillRecovery(userDataPath);
    console.log(
      "Confirmed released 0.6.2 reproduces #249; repairing the same profile without resetting its version marker.",
    );
    return;
  }
  throw new Error(
    "Released installer did not reproduce the expected #249 startup failure",
  );
}

/**
 * 只对隔离样本的主库和真实升级快照取指纹。没有快照时不允许空比较通过。
 * @throws 若缺少主库、清单、快照库或发现链接则终止验收。
 */
function upgradeFingerprint(directory: string): string {
  const upgrades = path.join(directory, "backups", "safety-points", "upgrades");
  const files = fs.readdirSync(upgrades, { recursive: true, encoding: "utf8" });
  const names = files.map((file) => path.basename(file));
  if (
    !names.includes("backup-manifest.json") ||
    !names.includes("prompthub.db")
  ) {
    throw new Error("Missing managed upgrade snapshot");
  }
  const digest = createHash("sha256");
  const database = path.join(directory, "data", "prompthub.db");
  for (const file of [
    database,
    ...files.sort().map((file) => path.join(upgrades, file)),
  ]) {
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      continue;
    }
    if (!stat.isFile()) {
      throw new Error("Unexpected link or special file in the upgrade fixture");
    }
    digest.update(JSON.stringify([path.relative(directory, file), stat.size]));
    digest.update(fs.readFileSync(file));
  }
  return digest.digest("hex");
}

interface InstallerFixture {
  installation: string;
  executable: string;
  installer: string;
  target: string;
  parked: string;
  sentinel: string;
}

/**
 * 仅允许托管验收机使用已知空闲路径，首次启动就在最终位置建立存储根身份。
 * @throws 非隔离环境、路径异常或已有数据时拒绝接管。
 */
function getInstallerFixture(executable: string): InstallerFixture | undefined {
  const argument = process.argv.indexOf(VERIFY_INSTALLER);
  if (argument < 0) {
    return;
  }
  const candidate = process.argv[argument + 1];
  const temp = process.env.RUNNER_TEMP;
  if (
    !candidate ||
    !temp ||
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.RUNNER_ENVIRONMENT !== "github-hosted"
  ) {
    throw new Error(
      "Installer acceptance requires an isolated GitHub-hosted runner",
    );
  }
  const root = fs.realpathSync.native(temp);
  const installer = fs.realpathSync.native(candidate);
  const installation = path.join(root, INSTALL_DIRECTORY);
  const target = path.join(installation, "data");
  const parked = installation + PARKED_SUFFIX;
  const sentinel = path.join(installation, OLD_INSTALL_SENTINEL);
  if (
    path.relative(
      fs.realpathSync.native(executable),
      path.join(installation, "PromptHub.exe"),
    ) ||
    path.relative(
      path.dirname(installer),
      path.join(root, DOWNLOAD_DIRECTORY),
    ) ||
    [target, parked, sentinel].some((file) =>
      fs.lstatSync(file, { throwIfNoEntry: false }),
    )
  ) {
    throw new Error("Refusing to change a non-isolated installation");
  }
  return {
    installation,
    executable,
    installer,
    target,
    parked,
    sentinel,
  };
}

/**
 * 检查暂存冲突和真实覆盖安装，保留原位的库供下一次打包启动验证。
 * @throws 卸载顺序异常、NSIS 失败、样本变化或遗留暂存目录时终止。
 */
function verifyInstallerUpgrade(
  fixture: InstallerFixture,
  scratch: string,
): void {
  const { installation, executable, installer, target, parked, sentinel } =
    fixture;
  const before = upgradeFingerprint(target);
  const runInstaller = () => {
    const result = spawnSync(
      installer,
      ["/S", "--updated", `/D=${installation}`],
      {
        windowsHide: true,
        timeout: INSTALLER_TIMEOUT_MS,
      },
    );
    if (result.error) {
      throw result.error;
    }
    return result.status;
  };

  // 普通文件应被旧卸载器移除，用于排除同版本安装直接跳过导致的假通过。
  fs.writeFileSync(sentinel, "old installation", { flag: "wx" });
  fs.mkdirSync(parked);
  if (
    runInstaller() !== PROTECTION_STOP_CODE ||
    !fs.existsSync(sentinel) ||
    upgradeFingerprint(target) !== before
  ) {
    throw new Error("Staging collision did not stop the old uninstall");
  }
  fs.rmdirSync(parked);
  // 暂时移走隔离安装的卸载器，强制走静默 ExecWait 失败分支，验证退出前已经归位。
  const uninstaller = path.join(installation, UNINSTALLER_NAME);
  const held = path.join(scratch, UNINSTALLER_NAME);
  fs.renameSync(uninstaller, held);
  try {
    if (
      runInstaller() !== PROTECTION_STOP_CODE ||
      fs.existsSync(parked) ||
      !fs.existsSync(sentinel) ||
      upgradeFingerprint(target) !== before
    ) {
      throw new Error("Silent uninstall failure did not restore the profile");
    }
  } finally {
    if (!fs.existsSync(uninstaller)) {
      fs.renameSync(held, uninstaller);
    }
  }
  const status = runInstaller();
  if (
    status !== 0 ||
    fs.existsSync(sentinel) ||
    !fs.existsSync(executable) ||
    fs.existsSync(parked) ||
    upgradeFingerprint(target) !== before
  ) {
    throw new Error(`Installer did not preserve the profile (exit ${status})`);
  }
  console.log("NSIS preserved the installed database and upgrade snapshot.");
}

async function main(): Promise<void> {
  if (process.platform !== "win32") {
    throw new Error("The packaged Windows startup smoke must run on Windows");
  }
  const executablePath = path.resolve(
    process.argv[2] ?? path.join("dist", "win-unpacked", "PromptHub.exe"),
  );
  if (!fs.existsSync(executablePath)) {
    throw new Error(
      `Packaged PromptHub executable not found: ${executablePath}`,
    );
  }

  const fixture = getInstallerFixture(executablePath);
  const runnerTemp = fs.realpathSync.native(
    process.env.RUNNER_TEMP ?? os.tmpdir(),
  );
  const root = fs.mkdtempSync(
    path.join(runnerTemp, "prompthub-win-startup-long-profile-"),
  );
  try {
    const appDataPath = path.join(root, "AppData", "Roaming");
    const localAppDataPath = path.join(root, "AppData", "Local");
    const userProfilePath = path.join(root, "User");
    fs.mkdirSync(localAppDataPath, { recursive: true });
    fs.mkdirSync(userProfilePath, { recursive: true });
    const defaultRoot = path.join(appDataPath, "PromptHub");
    const userDataPath = fixture?.target ?? defaultRoot;
    seedUpgradeProfile(userDataPath);
    const logPath = path.join(userDataPath, "logs", STARTUP_LOG);
    const environment = {
      ...process.env,
      RUNNER_TEMP: runnerTemp,
      APPDATA: appDataPath,
      LOCALAPPDATA: localAppDataPath,
      USERPROFILE: userProfilePath,
      HOME: userProfilePath,
      CI: "true",
      [PACKAGED_STARTUP_SMOKE_APP_DATA_ENV]: appDataPath,
      [PACKAGED_STARTUP_SMOKE_AUTO_EXIT_ENV]: "true",
      ELECTRON_ENABLE_LOGGING: "1",
    };
    let initialEventCount = readStartupEvents(logPath).length;
    const baselineArgument = process.argv.indexOf("--baseline-executable");
    const baseline =
      baselineArgument < 0 ? undefined : process.argv[baselineArgument + 1];
    if (baselineArgument >= 0 && (!baseline || !fs.existsSync(baseline)))
      throw new Error("Baseline executable is missing");
    if (baseline) {
      await reproduceReleasedSkillFailure(
        {
          executablePath: path.resolve(baseline),
          environment,
          logPath,
          rootPath: root,
          eventOffset: initialEventCount,
          expectedCanonicalStatus: "waiting-renderer-migration",
          expectedMigrationStatus: "migrated",
        },
        userDataPath,
      );
      initialEventCount = readStartupEvents(logPath).length;
    }
    const candidateVersion = JSON.parse(
      fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ).version;
    const previousVersion = JSON.parse(
      fs.readFileSync(
        path.join(
          userDataPath,
          "backups",
          "safety-points",
          "upgrades",
          ".last-run-version.json",
        ),
        "utf8",
      ),
    ).version;
    const firstLaunch = await launchPackagedApp({
      executablePath,
      environment,
      logPath,
      rootPath: root,
      eventOffset: initialEventCount,
      expectedCanonicalStatus: "waiting-renderer-migration",
      expectedMigrationStatus: "migrated",
      expectedUpgradeStatus:
        candidateVersion === previousVersion
          ? "not-an-upgrade"
          : "snapshot-created",
    });
    verifyUpgradeData(userDataPath);
    if (fixture) {
      verifyInstallerUpgrade(fixture, root);
      // 隔离首次启动留下的控制文件，只让空日志目录参与第二次启动选库。
      if (fs.existsSync(defaultRoot)) {
        if (
          fs.existsSync(path.join(defaultRoot, "prompthub.db")) ||
          fs.existsSync(path.join(defaultRoot, "data", "prompthub.db"))
        ) {
          throw new Error("First launch initialized the wrong database");
        }
        fs.renameSync(defaultRoot, path.join(root, "first-launch-default"));
      }
      fs.mkdirSync(path.join(defaultRoot, "logs"), { recursive: true });
    }
    const secondLaunch = await launchPackagedApp({
      executablePath,
      environment,
      logPath,
      rootPath: root,
      eventOffset: firstLaunch.nextEventOffset,
      expectedCanonicalStatus: "already-canonical",
      expectedMigrationStatus: "already-complete",
    });
    verifyUpgradeData(userDataPath);
    if (
      fixture &&
      (fs.existsSync(path.join(defaultRoot, "logs", STARTUP_LOG)) ||
        fs.existsSync(path.join(defaultRoot, "prompthub.db")) ||
        fs.existsSync(path.join(defaultRoot, "data", "prompthub.db")))
    ) {
      throw new Error("Second launch selected the logs-only default root");
    }
    console.log(
      "Packaged Windows 0.5.9 upgrade startup preserved data across two launches.",
    );
    console.log(
      JSON.stringify(
        { firstLaunch: firstLaunch.events, secondLaunch: secondLaunch.events },
        null,
        2,
      ),
    );
  } finally {
    // 所有候选路径在建样前均已确认不存在，任一路清理失败也不跳过其他路径。
    const ownedPaths = [root];
    if (fixture) {
      ownedPaths.push(fixture.target, fixture.parked, fixture.sentinel);
    }
    await Promise.all(
      ownedPaths.map((file) => removePackagedStartupRoot(file)),
    );
  }
}

await main();
