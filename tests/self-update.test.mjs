import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  SELF_UPDATE_EXIT_CODE,
  psQuote,
  sanitizePackageSpec,
  sanitizeRegistryUrl,
  readDaemonPidFromLock,
  parseDaemonArgv,
  buildWindowsDetachedNpmUpdateScript,
  launchWindowsDetachedNpmUpdate,
  readLastSelfUpdateStatus
} from "../hub/lib/self-update.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("self-update: quoting & sanitization block injection payloads", () => {
  assert.equal(psQuote("C:\\Users\\O'Brien\\hub\r\n"), "'C:\\Users\\O''Brien\\hub'");
  assert.equal(sanitizePackageSpec("gemini-local-master-hub@2.11.8"), "gemini-local-master-hub@2.11.8");
  assert.equal(sanitizePackageSpec("pkg; calc.exe"), "gemini-local-master-hub@latest");
  assert.equal(sanitizeRegistryUrl("https://registry.npmjs.org/"), "https://registry.npmjs.org");
  assert.equal(sanitizeRegistryUrl("javascript:alert(1)"), "https://registry.npmjs.org");
  assert.deepEqual(parseDaemonArgv('["--local", "--open-ui", 123, ""]'), ["--local", "--open-ui"]);
  assert.deepEqual(parseDaemonArgv("not-json"), []);
});

test("self-update: readDaemonPidFromLock extracts daemon pid and ignores self pid", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-upd-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockFile = path.join(dir, "hub-daemon.lock");

  fs.writeFileSync(lockFile, JSON.stringify({ pid: 45678, port: 28790 }), "utf8");
  assert.equal(readDaemonPidFromLock(lockFile, 11111), 45678);
  assert.equal(readDaemonPidFromLock(lockFile, 45678), 0);
  assert.equal(readDaemonPidFromLock(path.join(dir, "missing.lock"), 11111), 0);
});

test("self-update (Issue #17): buildWindowsDetachedNpmUpdateScript runs outside node_modules, retries EBUSY, and parses cleanly in PowerShell", () => {
  const script = buildWindowsDetachedNpmUpdateScript({
    serverPid: 12345,
    daemonPid: 12340,
    packageSpec: "gemini-local-master-hub@latest",
    registryUrl: "https://registry.npmjs.org",
    npmCmd: "npm.cmd",
    nodeExe: "C:\\Program Files\\nodejs\\node.exe",
    entryScriptName: "run-all.mjs",
    fallbackEntryScript: "C:\\Users\\test\\AppData\\Roaming\\npm\\node_modules\\gemini-local-master-hub\\run-all.mjs",
    restartArgs: ["--tunnel=tailscale-funnel"],
    restartCwd: "C:\\Users\\test\\.gemini-local-master-hub",
    workDir: "C:\\Temp",
    logFile: "C:\\Users\\test\\.gemini-local-master-hub\\self-update.log",
    statusFile: "C:\\Users\\test\\.gemini-local-master-hub\\self-update-status.json",
    lockFile: "C:\\Users\\test\\.gemini-local-master-hub\\hub-daemon.lock"
  });

  assert.match(script, /\$TargetPids = @\(12345, 12340\)/);
  assert.match(script, /Set-Location -LiteralPath \$WorkDir/);
  assert.match(script, /EBUSY\|EPERM\|ENOTEMPTY\|-4082/);
  assert.match(script, /Remove-Item -LiteralPath \$PSCommandPath/);
  assert.match(script, /--tunnel=tailscale-funnel/);

  if (process.platform === "win32") {
    const parseCmd =
      "$err = $null; $tokens = $null; " +
      "$inputText = [Console]::In.ReadToEnd(); " +
      "[void][System.Management.Automation.Language.Parser]::ParseInput($inputText, [ref]$tokens, [ref]$err); " +
      "if ($err -and $err.Count -gt 0) { $err | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }";
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", parseCmd], {
      input: script,
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000
    });
    assert.equal(res.status, 0, `PowerShell parser errors: ${res.stderr}`);
  }
});

test("self-update (Issue #17): launchWindowsDetachedNpmUpdate spawns detached updater from tmpDir and writes status", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-self-upd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rootDir = path.join(dir, "node_modules", "gemini-local-master-hub");
  const dataDir = path.join(dir, "data");
  const tmpDir = path.join(dir, "tmp");
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, "run-all.mjs"), "// stub", "utf8");
  fs.writeFileSync(path.join(dataDir, "hub-daemon.lock"), JSON.stringify({ pid: 99999 }), "utf8");

  let spawned = null;
  let unrefCalled = false;
  const mockSpawn = (exe, args, opts) => {
    spawned = { exe, args, opts };
    return {
      on: () => {},
      unref: () => { unrefCalled = true; }
    };
  };

  const res = launchWindowsDetachedNpmUpdate({
    rootDir,
    dataDir,
    serverPid: 55555,
    daemonArgv: ["--local"],
    tmpDir,
    spawnFn: mockSpawn,
    releaseUrl: "https://github.com/441777523/gemini-local-master-hub/releases/latest"
  });

  assert.equal(res.ok, true);
  assert.equal(res.method, "npm-global");
  assert.equal(res.updatingAsync, true);
  assert.equal(res.autoRestarting, true);
  assert.equal(unrefCalled, true);
  assert.ok(spawned, "spawnFn must be invoked");
  assert.equal(spawned.exe, "powershell.exe");
  assert.equal(spawned.opts.cwd, tmpDir, "detached updater cwd must be tmpDir, never node_modules");
  assert.equal(spawned.opts.detached, true);
  assert.equal(spawned.opts.windowsHide, true);
  assert.equal(fs.existsSync(res.scriptPath), true);

  // Verify UTF-8 BOM prefix on generated .ps1
  const rawBuf = fs.readFileSync(res.scriptPath);
  assert.deepEqual([...rawBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const scriptContent = rawBuf.subarray(3).toString("utf8");
  assert.match(scriptContent, /\$TargetPids = @\(55555, 99999\)/);
  assert.match(scriptContent, /\$EntryScriptName = 'run-all\.mjs'/);

  const savedStatus = readLastSelfUpdateStatus(dataDir);
  assert.equal(savedStatus?.status, "scheduled");
  assert.equal(savedStatus?.logFile, res.logFile);
});

test("self-update & PR #12 source contracts: server.mjs & run-all.mjs wire detached update exit code and MCP instructions", () => {
  const serverSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "server.mjs"), "utf8");
  const daemonSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "run-all.mjs"), "utf8");

  assert.equal(SELF_UPDATE_EXIT_CODE, 43);
  assert.match(serverSrc, /launchWindowsDetachedNpmUpdate/);
  assert.match(serverSrc, /gracefulShutdown\(SELF_UPDATE_EXIT_CODE\)/);
  assert.match(serverSrc, /cwd:\s*os\.tmpdir\(\)/);
  assert.match(daemonSrc, /const SELF_UPDATE_EXIT_CODE = 43/);
  assert.match(daemonSrc, /code === SELF_UPDATE_EXIT_CODE/);
  assert.match(serverSrc, /instructions:\s*\n?\s*"Tool routing policy:/);
});
