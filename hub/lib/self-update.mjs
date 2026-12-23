/**
 * self-update.mjs
 * Detached self-update helper for Windows global npm installations (`npm install -g gemini-local-master-hub`).
 *
 * On Windows, running `npm install -g` from inside the running Hub process (especially with cwd inside
 * `node_modules/gemini-local-master-hub`) fails with EBUSY (-4082) on rename because active node/child processes
 * hold directory and file locks. This module writes a self-cleaning PowerShell updater script to os.tmpdir(),
 * launches it fully detached, and lets the Hub exit cleanly (SELF_UPDATE_EXIT_CODE = 43) so all file locks
 * are released before npm swaps the global package and restarts the Hub.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

export const SELF_UPDATE_EXIT_CODE = 43;
export const DEFAULT_NPM_PACKAGE_SPEC = "gemini-local-master-hub@latest";
export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

export function psQuote(value) {
  const clean = String(value ?? "").replace(/[\0\r\n]/g, "");
  return `'${clean.replace(/'/g, "''")}'`;
}

export function sanitizePackageSpec(spec) {
  const s = String(spec || DEFAULT_NPM_PACKAGE_SPEC).trim();
  if (/^[a-z0-9@._/-]+$/i.test(s) && !s.includes("..")) return s;
  return DEFAULT_NPM_PACKAGE_SPEC;
}

export function sanitizeRegistryUrl(url) {
  const raw = String(url || DEFAULT_NPM_REGISTRY).trim();
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" || u.protocol === "http:") {
      return u.toString().replace(/\/$/, "");
    }
  } catch {}
  return DEFAULT_NPM_REGISTRY;
}

export function readDaemonPidFromLock(lockFile, selfPid = process.pid, fsMod = fs) {
  if (!lockFile) return 0;
  try {
    if (!fsMod.existsSync(lockFile)) return 0;
    const parsed = JSON.parse(fsMod.readFileSync(lockFile, "utf8"));
    const pid = Number(parsed?.pid || 0);
    if (Number.isInteger(pid) && pid > 0 && pid !== selfPid) return pid;
  } catch {}
  return 0;
}

export function parseDaemonArgv(rawJson) {
  if (!rawJson) return [];
  try {
    const arr = JSON.parse(String(rawJson));
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x) => typeof x === "string")
      .map((x) => x.replace(/[\0\r\n]/g, "").trim())
      .filter(Boolean)
      .slice(0, 16);
  } catch {
    return [];
  }
}

export function readLastSelfUpdateStatus(dataDir, fsMod = fs) {
  if (!dataDir) return null;
  const statusFile = path.join(dataDir, "self-update-status.json");
  try {
    if (!fsMod.existsSync(statusFile)) return null;
    const raw = fsMod.readFileSync(statusFile, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function buildWindowsDetachedNpmUpdateScript({
  serverPid,
  daemonPid = 0,
  packageSpec = DEFAULT_NPM_PACKAGE_SPEC,
  registryUrl = DEFAULT_NPM_REGISTRY,
  npmCmd = "npm.cmd",
  nodeExe = process.execPath,
  entryScriptName = "run-all.mjs",
  fallbackEntryScript = "",
  restartArgs = [],
  restartCwd = os.tmpdir(),
  workDir = os.tmpdir(),
  logFile,
  statusFile,
  lockFile = "",
  maxWaitSec = 15,
  maxRetries = 3
} = {}) {
  const safeSpec = sanitizePackageSpec(packageSpec);
  const safeRegistry = sanitizeRegistryUrl(registryUrl);
  const pids = [];
  for (const rawPid of [serverPid, daemonPid]) {
    const n = Number(rawPid);
    if (Number.isInteger(n) && n > 0 && !pids.includes(n)) pids.push(n);
  }
  const safeEntry = entryScriptName === "server.mjs" ? "server.mjs" : "run-all.mjs";
  const safeRestartArgs = Array.isArray(restartArgs)
    ? restartArgs.filter((x) => typeof x === "string" && x.trim()).slice(0, 16)
    : [];
  const waitLimit = Math.max(5, Math.min(60, Number(maxWaitSec) || 15));
  const retries = Math.max(1, Math.min(5, Number(maxRetries) || 3));

  const psPidsLiteral = pids.length > 0 ? `@(${pids.join(", ")})` : "@()";
  const psArgsLiteral = safeRestartArgs.length > 0
    ? `@(${safeRestartArgs.map((a) => psQuote(a)).join(", ")})`
    : "@()";

  const lines = [
    "$ErrorActionPreference = 'Continue'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    `$TargetPids = ${psPidsLiteral}`,
    `$PackageSpec = ${psQuote(safeSpec)}`,
    `$RegistryUrl = ${psQuote(safeRegistry)}`,
    `$NpmCmd = ${psQuote(npmCmd || "npm.cmd")}`,
    `$NodeExe = ${psQuote(nodeExe || "node.exe")}`,
    `$EntryScriptName = ${psQuote(safeEntry)}`,
    `$FallbackEntryScript = ${psQuote(fallbackEntryScript || "")}`,
    `$ExtraRestartArgs = ${psArgsLiteral}`,
    `$RestartCwd = ${psQuote(restartCwd || workDir)}`,
    `$WorkDir = ${psQuote(workDir)}`,
    `$LogFile = ${psQuote(logFile)}`,
    `$StatusFile = ${psQuote(statusFile)}`,
    `$LockFile = ${psQuote(lockFile || "")}`,
    `$MaxWaitSec = ${waitLimit}`,
    `$MaxRetries = ${retries}`,
    "",
    "function Write-Log([string]$msg) {",
    "  $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')",
    "  $line = \"[$ts] $msg\"",
    "  try { Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8 } catch {}",
    "}",
    "",
    "function Write-Status([hashtable]$obj) {",
    "  try {",
    "    $json = $obj | ConvertTo-Json -Depth 4 -Compress",
    "    [System.IO.File]::WriteAllText($StatusFile, $json, [System.Text.UTF8Encoding]::new($false))",
    "  } catch {}",
    "}",
    "",
    "try {",
    "  $logDir = Split-Path -Parent $LogFile",
    "  if ($logDir -and -not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }",
    "  Write-Log \"Starting detached Windows npm self-update for $PackageSpec (pids: $($TargetPids -join ','))\"",
    "  Write-Status @{ status = 'waiting_exit'; ok = $false; packageSpec = $PackageSpec; startedAt = (Get-Date).ToString('o'); logFile = $LogFile }",
    "  Start-Sleep -Milliseconds 1200",
    "",
    "  # Wait for running Hub server/daemon processes to exit and release file locks",
    "  $deadline = (Get-Date).AddSeconds($MaxWaitSec)",
    "  $forceAfter = (Get-Date).AddSeconds(4)",
    "  while ((Get-Date) -lt $deadline) {",
    "    $alive = @()",
    "    foreach ($p in $TargetPids) {",
    "      if ($p -gt 0 -and $p -ne $PID) {",
    "        $proc = Get-Process -Id $p -ErrorAction SilentlyContinue",
    "        if ($proc) { $alive += $p }",
    "      }",
    "    }",
    "    if ($alive.Count -eq 0) { break }",
    "    if ((Get-Date) -ge $forceAfter) {",
    "      foreach ($p in $alive) {",
    "        Write-Log \"Process $p still holding locks; requesting termination\"",
    "        try { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue } catch {}",
    "      }",
    "    }",
    "    Start-Sleep -Milliseconds 400",
    "  }",
    "",
    "  if ($LockFile -and (Test-Path -LiteralPath $LockFile)) {",
    "    try { Remove-Item -LiteralPath $LockFile -Force -ErrorAction SilentlyContinue } catch {}",
    "  }",
    "  Start-Sleep -Milliseconds 800",
    "",
    "  if ($WorkDir -and (Test-Path -LiteralPath $WorkDir)) {",
    "    Set-Location -LiteralPath $WorkDir",
    "  }",
    "",
    "  Write-Status @{ status = 'installing'; ok = $false; packageSpec = $PackageSpec; updatedAt = (Get-Date).ToString('o'); logFile = $LogFile }",
    "  $exitCode = 1",
    "  $lastOutput = ''",
    "  for ($attempt = 1; $attempt -le $MaxRetries; $attempt++) {",
    "    Write-Log \"Running attempt $attempt/${MaxRetries}: $NpmCmd install -g $PackageSpec --registry=$RegistryUrl\"",
    "    $outLines = & $NpmCmd install -g $PackageSpec \"--registry=$RegistryUrl\" 2>&1 | ForEach-Object { $_.ToString() }",
    "    $exitCode = $LASTEXITCODE",
    "    $lastOutput = ($outLines -join \"`n\")",
    "    if ($lastOutput) { Write-Log $lastOutput }",
    "    if ($exitCode -eq 0) { break }",
    "    if ($attempt -lt $MaxRetries -and ($lastOutput -match 'EBUSY|EPERM|ENOTEMPTY|-4082')) {",
    "      $waitSec = 2 * $attempt",
    "      Write-Log \"Detected transient file lock (exit=$exitCode); retrying in ${waitSec}s...\"",
    "      Start-Sleep -Seconds $waitSec",
    "    } else {",
    "      break",
    "    }",
    "  }",
    "",
    "  # Resolve freshly installed global entry script and relaunch Hub",
    "  $entryPath = ''",
    "  try {",
    "    $globalRoot = (& $NpmCmd root -g 2>$null | Select-Object -First 1)",
    "    if ($globalRoot) {",
    "      $candidate = Join-Path (Join-Path $globalRoot.Trim() 'gemini-local-master-hub') $EntryScriptName",
    "      if (Test-Path -LiteralPath $candidate) { $entryPath = $candidate }",
    "    }",
    "  } catch {}",
    "  if (-not $entryPath -and $FallbackEntryScript -and (Test-Path -LiteralPath $FallbackEntryScript)) {",
    "    $entryPath = $FallbackEntryScript",
    "  }",
    "",
    "  $restarted = $false",
    "  if ($entryPath -and $NodeExe) {",
    "    $launchArgs = @($entryPath) + $ExtraRestartArgs",
    "    $launchCwd = if ($RestartCwd -and (Test-Path -LiteralPath $RestartCwd)) { $RestartCwd } else { Split-Path -Parent $entryPath }",
    "    Write-Log \"Relaunching Hub: $NodeExe $($launchArgs -join ' ')\"",
    "    try {",
    "      Start-Process -FilePath $NodeExe -ArgumentList $launchArgs -WorkingDirectory $launchCwd -WindowStyle Hidden | Out-Null",
    "      $restarted = $true",
    "    } catch {",
    "      Write-Log \"Failed to relaunch Hub: $($_.Exception.Message)\"",
    "    }",
    "  } else {",
    "    Write-Log 'Could not locate Hub entry script to relaunch automatically.'",
    "  }",
    "",
    "  $ok = ($exitCode -eq 0)",
    "  Write-Log \"Self-update finished: ok=$ok exitCode=$exitCode restarted=$restarted\"",
    "  Write-Status @{",
    "    status = if ($ok) { 'completed' } else { 'failed' }",
    "    ok = $ok",
    "    exitCode = $exitCode",
    "    restarted = $restarted",
    "    packageSpec = $PackageSpec",
    "    finishedAt = (Get-Date).ToString('o')",
    "    logFile = $LogFile",
    "    summary = if ($lastOutput.Length -gt 800) { $lastOutput.Substring($lastOutput.Length - 800) } else { $lastOutput }",
    "  }",
    "} catch {",
    "  Write-Log \"Unexpected updater exception: $($_.Exception.Message)\"",
    "  Write-Status @{ status = 'failed'; ok = $false; error = $_.Exception.Message; finishedAt = (Get-Date).ToString('o'); logFile = $LogFile }",
    "} finally {",
    "  try { if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) { Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue } } catch {}",
    "}"
  ];

  return lines.join("\r\n") + "\r\n";
}

export function launchWindowsDetachedNpmUpdate({
  rootDir,
  dataDir,
  serverPid = process.pid,
  daemonPid = 0,
  daemonArgv = [],
  packageSpec = DEFAULT_NPM_PACKAGE_SPEC,
  registryUrl = DEFAULT_NPM_REGISTRY,
  npmCmd = "npm.cmd",
  nodeExe = process.execPath,
  releaseUrl = "",
  tmpDir = os.tmpdir(),
  spawnFn = spawn,
  fsMod = fs
} = {}) {
  fsMod.mkdirSync(dataDir, { recursive: true });
  fsMod.mkdirSync(tmpDir, { recursive: true });

  const lockFile = path.join(dataDir, "hub-daemon.lock");
  const resolvedDaemonPid = daemonPid || readDaemonPidFromLock(lockFile, serverPid, fsMod);
  const useDaemonEntry = resolvedDaemonPid > 0 && fsMod.existsSync(path.join(rootDir, "run-all.mjs"));
  const entryScriptName = useDaemonEntry ? "run-all.mjs" : "server.mjs";
  const fallbackEntryScript = path.join(rootDir, entryScriptName);
  const logFile = path.join(dataDir, "self-update.log");
  const statusFile = path.join(dataDir, "self-update-status.json");

  const scriptText = buildWindowsDetachedNpmUpdateScript({
    serverPid,
    daemonPid: resolvedDaemonPid,
    packageSpec,
    registryUrl,
    npmCmd,
    nodeExe,
    entryScriptName,
    fallbackEntryScript,
    restartArgs: useDaemonEntry ? daemonArgv : [],
    restartCwd: dataDir,
    workDir: tmpDir,
    logFile,
    statusFile,
    lockFile
  });

  const scriptPath = path.join(
    tmpDir,
    `gemini-hub-self-update-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.ps1`
  );
  // Write UTF-8 with BOM so Windows PowerShell 5.1 decodes non-ASCII paths/text reliably
  const bomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(scriptText, "utf8")]);
  fsMod.writeFileSync(scriptPath, bomBuf, { mode: 0o600 });

  try {
    fsMod.writeFileSync(
      statusFile,
      JSON.stringify({
        status: "scheduled",
        ok: false,
        packageSpec: sanitizePackageSpec(packageSpec),
        startedAt: new Date().toISOString(),
        logFile
      }),
      { encoding: "utf8", mode: 0o600 }
    );
  } catch {}

  const child = spawnFn(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", scriptPath],
    {
      cwd: tmpDir,
      detached: true,
      stdio: "ignore",
      windowsHide: true
    }
  );
  if (child && typeof child.on === "function") {
    child.on("error", () => {});
  }
  if (child && typeof child.unref === "function") {
    child.unref();
  }

  return {
    ok: true,
    method: "npm-global",
    updatingAsync: true,
    restartNeeded: true,
    autoRestarting: true,
    scriptPath,
    logFile,
    statusFile,
    releaseUrl,
    output: [
      `已启动 Windows 脱离式后台更新（避免 EBUSY 文件占用），当前服务将短暂退出以释放目录锁，随后自动执行 npm install -g ${sanitizePackageSpec(packageSpec)} 并重启。`,
      `更新日志: ${logFile}`
    ].join("\n")
  };
}
