#!/usr/bin/env node
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync, execFile } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { configureCuaBridge, callCuaTool, getCuaStatus, closeCuaBridge } from "./cua-bridge.mjs";
import { configureDevtoolsBridge, callDevtoolsTool, getDevtoolsStatus, closeDevtoolsBridge, reconnectDevtoolsBridge } from "./devtools-bridge.mjs";
import {
  editFileSafe,
  findFilesSafe,
  grepSearchSafe,
  visionInspectGemini,
  detectProxyUrl,
  codeOutlineSafe,
  batchReadSafe,
  batchEditSafe,
  compactLogSafe,
  localMemorySafe,
  batchOutlineSafe,
  fsManageSafe,
  runProjectDiagnostics,
  batchSearchSafe,
  runChecksSafe,
  projectBootstrapSafe,
  pruneHubStorage,
  buildPowershellInvocation,
  buildShellInvocation,
  prepareTempScriptFile,
  configureEditBackupDir,
  resolveRipgrepPath,
  grepSearchRipgrep,
  grepSearchSmart,
  grepSearchSmartAsync,
  createSharedMemorySync,
  systemInspectSafe,
  formatBytesHuman,
  detectFileEncoding,
  formatLocalTimestamp,
  createCheckpointStore,
  notifyDesktop
} from "./local-tools.mjs";
import { createMcpHubManager, scanLocalMcpConfigs } from "./mcp-hub.mjs";
import {
  redactSecrets,
  redactMcpToolResult,
  checkSensitivePath,
  compileSensitivePathMatcher,
  checkContainsSensitivePath,
  resolvePathWithSecurity,
  evaluateToolPolicy,
  mergeSecurityProfile,
  createAuditLogger,
  createFileReceiptLedger,
  resolveResourceLockSlot,
  createClientResourceLocker
} from "./security-core.mjs";
import { createOAuth2Manager } from "./oauth2.mjs";
import { startAdminConsole } from "./admin-console.mjs";
import { ALL_TOOL_GROUP_NAMES, TOOL_GROUPS, normalizeToolGroups, isToolEnabledForGroups } from "./tools/tool-groups.mjs";
import { registerDesktopTools } from "./tools/desktop-tools.mjs";
import { registerBrowserTools } from "./tools/browser-tools.mjs";
import { registerSystemTools } from "./tools/system-tools.mjs";
import { registerAgentTaskTools } from "./tools/agent-task-tools.mjs";
import { registerPipelineTools } from "./tools/pipeline-tools.mjs";
import { registerTerminalTools } from "./tools/terminal-tools.mjs";
import { execPowershellAsync, atomicWriteFilePreserveMode, readAndVerifyEditBackup, stripPowershellClixml, killProcessTreeBestEffort } from "./lib/exec-utils.mjs";
import { createTerminalSessionManager } from "./lib/terminal-sessions.mjs";
import {
  suggestClosestTools,
  computeToolMetrics,
  validatePolicyPatch,
  applyCorsHeaders,
  buildOpenApiSpec
} from "./lib/openapi-bridge.mjs";
import {
  SELF_UPDATE_EXIT_CODE,
  launchWindowsDetachedNpmUpdate,
  readDaemonPidFromLock,
  parseDaemonArgv,
  readLastSelfUpdateStatus
} from "./lib/self-update.mjs";

const IS_WIN = process.platform === "win32";
const oauthClientIdHashCache = new Map();
function deriveOAuthClientBucketId(clientId) {
  const key = String(clientId || "oauth");
  const cached = oauthClientIdHashCache.get(key);
  if (cached) return cached;
  const digest = crypto.scryptSync(key, "gemini-hub-oauth-client-id-v1", 6).toString("hex");
  if (oauthClientIdHashCache.size >= 512) {
    const firstKey = oauthClientIdHashCache.keys().next().value;
    if (firstKey !== undefined) oauthClientIdHashCache.delete(firstKey);
  }
  oauthClientIdHashCache.set(key, digest);
  return digest;
}
const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
let HUB_VERSION = "2.11.8";
try {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8").replace(/^\uFEFF/, ""));
  if (pkgJson?.version) HUB_VERSION = String(pkgJson.version);
} catch {}

const IS_STDIO_MODE = process.argv.includes("--stdio") || process.env.MCP_TRANSPORT === "stdio";
const GITHUB_REPO = "441777523/gemini-local-master-hub";
const USER_HOME = process.env.USERPROFILE || process.env.HOME || os.homedir() || "";
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(USER_HOME, "AppData", "Local");
const IS_NPM_PKG = ROOT_DIR.split(path.sep).includes("node_modules");
const DATA_DIR = path.resolve(
  process.env.GEMINI_HUB_DATA_DIR ||
  (IS_NPM_PKG && USER_HOME ? path.join(USER_HOME, ".gemini-local-master-hub") : ROOT_DIR)
);
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const TASKS_DIR = path.join(DATA_DIR, "tasks");
const TMP_CAPTURES_DIR = path.join(DATA_DIR, "tmp_captures");
const TRASH_DIR = path.join(DATA_DIR, "trash");
const AUDIT_LOG = path.join(DATA_DIR, "audit.log");
const BRAIN_DIR = path.join(USER_HOME, ".gemini", "antigravity", "brain");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(TASKS_DIR, { recursive: true });
fs.mkdirSync(TMP_CAPTURES_DIR, { recursive: true });
const SPILL_DIR = path.join(DATA_DIR, "tmp_captures", "spills");
configureEditBackupDir(path.join(DATA_DIR, "edit_backups"));

function execFileAsync(exe, args, opts = {}) {
  const execOpts = {
    maxBuffer: opts?.maxBuffer ?? 8 * 1024 * 1024,
    windowsHide: true,
    shell: false
  };
  if (opts?.timeout !== undefined) execOpts.timeout = opts.timeout;
  if (opts?.cwd !== undefined) execOpts.cwd = opts.cwd;
  if (opts?.env !== undefined) execOpts.env = opts.env;
  if (opts?.encoding !== undefined) execOpts.encoding = opts.encoding;
  if (opts?.signal !== undefined) execOpts.signal = opts.signal;
  return new Promise((resolve, reject) => {
    execFile(exe, args, execOpts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

const EADDRINUSE_EXIT_CODE = 42;
const WIN32_DESKTOP_SCRIPT = path.join(ROOT_DIR, "win32-desktop.ps1");

function canUseWin32DesktopFallback() {
  return IS_WIN && fs.existsSync(WIN32_DESKTOP_SCRIPT);
}

const WIN32_NUMERIC_FLAGS = new Set([
  "TargetPid", "WindowId", "OnScreenOnly", "MaxDimension",
  "X", "Y", "ToX", "ToY", "DurationMs", "Steps", "HasPoint",
  "Count", "Amount", "IncludeText"
]);

function psArgsToWorkerPayload(psArgs) {
  const payload = {};
  for (let i = 0; i < psArgs.length; i++) {
    const flag = String(psArgs[i] || "");
    if (!flag.startsWith("-")) continue;
    const key = flag.slice(1);
    const val = i + 1 < psArgs.length ? psArgs[++i] : "";
    payload[key] = WIN32_NUMERIC_FLAGS.has(key) ? Number(val) : String(val);
  }
  return payload;
}

const WIN32_WORKER_IDLE_MS = 180_000;
let win32Worker = null;
let win32WorkerQueue = Promise.resolve();
let win32WorkerReqSeq = 0;

function closeWin32DesktopWorker() {
  const w = win32Worker;
  win32Worker = null;
  if (!w) return;
  if (w.idleTimer) {
    clearTimeout(w.idleTimer);
    w.idleTimer = null;
  }
  for (const [, pending] of w.pending.entries()) {
    clearTimeout(pending.timer);
    pending.reject(new Error("win32-desktop worker closed"));
  }
  w.pending.clear();
  try {
    if (w.child.stdin && !w.child.stdin.destroyed && w.child.stdin.writable) {
      w.child.stdin.write(JSON.stringify({ id: 0, Action: "quit" }) + "\n");
      w.child.stdin.end();
    }
  } catch {}
  const proc = w.child;
  const pid = proc?.pid;
  setTimeout(() => {
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      killProcessTreeBestEffort(pid, proc);
    }
  }, 400).unref();
}

function resetWin32WorkerIdleTimer(w) {
  if (!w || w !== win32Worker) return;
  if (w.idleTimer) clearTimeout(w.idleTimer);
  w.idleTimer = setTimeout(() => {
    if (win32Worker === w && w.pending.size === 0) {
      closeWin32DesktopWorker();
    }
  }, WIN32_WORKER_IDLE_MS);
  if (typeof w.idleTimer.unref === "function") w.idleTimer.unref();
}

function ensureWin32DesktopWorker() {
  if (win32Worker && win32Worker.ready && !win32Worker.closed) {
    return Promise.resolve(win32Worker);
  }
  if (win32Worker && win32Worker.readyPromise && !win32Worker.closed) {
    return win32Worker.readyPromise;
  }
  closeWin32DesktopWorker();
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", WIN32_DESKTOP_SCRIPT, "-Action", "worker"],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
  );
  const w = {
    child,
    ready: false,
    closed: false,
    buffer: "",
    stderrTail: "",
    pending: new Map(),
    idleTimer: null,
    readyPromise: null
  };
  win32Worker = w;

  w.readyPromise = new Promise((resolve, reject) => {
    let settled = false;
    const readyTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (win32Worker === w) closeWin32DesktopWorker();
      reject(new Error("win32-desktop worker startup timed out"));
    }, 15000);
    if (typeof readyTimer.unref === "function") readyTimer.unref();

    const failAll = (errMsg) => {
      w.closed = true;
      if (win32Worker === w) win32Worker = null;
      if (w.idleTimer) { clearTimeout(w.idleTimer); w.idleTimer = null; }
      if (!settled) {
        settled = true;
        clearTimeout(readyTimer);
        reject(new Error(errMsg));
      }
      for (const [, p] of w.pending.entries()) {
        clearTimeout(p.timer);
        p.reject(new Error(errMsg));
      }
      w.pending.clear();
    };

    child.stdin.on("error", (err) => failAll(`win32-desktop worker stdin error: ${err?.message || err}`));
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      w.stderrTail = (w.stderrTail + chunk).slice(-1024);
    });
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      w.buffer += chunk;
      let nlIdx;
      while ((nlIdx = w.buffer.indexOf("\n")) >= 0) {
        const line = w.buffer.slice(0, nlIdx).trim();
        w.buffer = w.buffer.slice(nlIdx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          if (w.ready && w.pending.size === 1) {
            failAll(`win32-desktop worker emitted malformed JSON frame: ${line.slice(0, 200)}`);
            try { killProcessTreeBestEffort(child?.pid, child); } catch {}
            return;
          }
          continue;
        }
        if (!w.ready && msg.ready) {
          w.ready = true;
          if (!settled) {
            settled = true;
            clearTimeout(readyTimer);
            resetWin32WorkerIdleTimer(w);
            resolve(w);
          }
          continue;
        }
        if (msg.id !== undefined && w.pending.has(msg.id)) {
          const p = w.pending.get(msg.id);
          w.pending.delete(msg.id);
          clearTimeout(p.timer);
          resetWin32WorkerIdleTimer(w);
          if (msg.ok) p.resolve(msg.result);
          else p.reject(new Error(msg.error || "win32-desktop worker action failed"));
        } else if (w.ready && msg && msg.ok === false && w.pending.size === 1) {
          const [[soleId, p]] = [...w.pending.entries()];
          w.pending.delete(soleId);
          clearTimeout(p.timer);
          resetWin32WorkerIdleTimer(w);
          p.reject(new Error(msg.error || "win32-desktop worker protocol error"));
        }
      }
    });
    child.on("error", (err) => failAll(`win32-desktop worker spawn error: ${err?.message || err}`));
    child.on("exit", (code) => failAll(`win32-desktop worker exited (code=${code})${w.stderrTail.trim() ? `: ${w.stderrTail.trim().slice(-300)}` : ""}`));
  });
  return w.readyPromise;
}

async function runWin32DesktopFallbackOneShot(psArgs, timeoutMs = 20000) {
  const { stdout } = await execPowershellAsync(
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", WIN32_DESKTOP_SCRIPT, ...psArgs],
    { timeout: timeoutMs }
  );
  const trimmed = String(stdout || "").trim();
  if (!trimmed) throw new Error("win32-desktop.ps1 returned empty output");
  return JSON.parse(trimmed);
}

async function runWin32DesktopFallback(psArgs, timeoutMs = 20000) {
  const prev = win32WorkerQueue;
  let release;
  win32WorkerQueue = new Promise((r) => { release = r; });
  await prev;
  try {
    const payload = psArgsToWorkerPayload(psArgs);
    try {
      const w = await ensureWin32DesktopWorker();
      const id = ++win32WorkerReqSeq;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          w.pending.delete(id);
          closeWin32DesktopWorker();
          reject(new Error(`win32-desktop worker timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
        w.pending.set(id, { resolve, reject, timer });
        try {
          w.child.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
        } catch (writeErr) {
          w.pending.delete(id);
          clearTimeout(timer);
          closeWin32DesktopWorker();
          reject(writeErr);
        }
      });
    } catch (workerErr) {
      // Only fall back to one-shot on worker startup/pipe failure; surface real action errors directly
      if (/worker (?:startup|spawn|exited|closed|timed out)|EPIPE|ERR_STREAM/i.test(String(workerErr?.message || ""))) {
        return await runWin32DesktopFallbackOneShot(psArgs, timeoutMs);
      }
      throw workerErr;
    }
  } finally {
    release();
  }
}

async function captureToTempPng({ pid, window_id }) {
  const file = path.join(TMP_CAPTURES_DIR, `cap_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.png`);
  if (!getCuaStatus().binaryExists && canUseWin32DesktopFallback()) {
    const psArgs = ["-Action", "capture", "-OutPath", file];
    if (pid) psArgs.push("-TargetPid", String(pid));
    if (window_id) psArgs.push("-WindowId", String(window_id));
    const info = await runWin32DesktopFallback(psArgs, 20000);
    if (!fs.existsSync(file)) {
      throw new Error("Win32 native screenshot capture completed without producing output image");
    }
    return {
      file,
      originX: Number.isFinite(Number(info?.originX)) ? Number(info.originX) : 0,
      originY: Number.isFinite(Number(info?.originY)) ? Number(info.originY) : 0
    };
  }
  let res;
  if (pid && window_id) {
    res = await callCuaTool("get_window_state", {
      pid,
      window_id,
      include_accessibility_tree: false,
      include_screenshot: true,
      max_image_dimension: 0,
      screenshot_out_file: file
    });
  } else {
    res = await callCuaTool("get_desktop_state", {
      max_image_dimension: 0,
      screenshot_out_file: file
    });
  }
  if (res.isError || !fs.existsSync(file)) {
    const errText = res.content?.map((c) => c.text).filter(Boolean).join(" ") || "Screenshot capture failed";
    throw new Error(errText);
  }
  return { file, originX: 0, originY: 0 };
}

async function clickWithFallback({ pid, window_id, x, y, delivery_mode }) {
  const isWindow = Boolean(pid && window_id);
  const hasAnyWindowTarget = Boolean(pid || window_id);
  if (!getCuaStatus().binaryExists && canUseWin32DesktopFallback()) {
    try {
      const psArgs = ["-Action", "click", "-X", String(Math.round(x)), "-Y", String(Math.round(y))];
      if (hasAnyWindowTarget) {
        if (pid) psArgs.push("-TargetPid", String(pid));
        if (window_id) psArgs.push("-WindowId", String(window_id));
      }
      const res = await runWin32DesktopFallback(psArgs, 15000);
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    } catch (err) {
      return { content: [{ type: "text", text: `[win32-desktop click error] ${err?.message || err}` }], isError: true };
    }
  }
  const baseArgs = isWindow
    ? { pid, window_id, x, y, scope: "window", delivery_mode: delivery_mode || "background" }
    : { x, y, scope: "desktop", delivery_mode: delivery_mode || "foreground" };

  let clickRes = await callCuaTool("click", baseArgs);
  const msg = clickRes.content?.map((c) => c.text).filter(Boolean).join(" ") || "";
  if (clickRes.isError && !delivery_mode && /background_unavailable/i.test(msg)) {
    clickRes = await callCuaTool("click", { ...baseArgs, delivery_mode: "foreground" });
  }
  return clickRes;
}

function loadOrCreateConfig() {
  if (fs.existsSync(CONFIG_PATH)) {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, "");
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Root value must be a JSON object.");
      }
      return parsed;
    } catch (err) {
      console.error(`[hub] Failed to parse config file "${CONFIG_PATH}": ${err?.message || err}`);
      console.error(`[hub] Fix the JSON syntax error in "${CONFIG_PATH}" or restore a backup before restarting.`);
      process.exit(1);
    }
  }
  const cfg = {
    host: "127.0.0.1",
    port: 28790,
    adminPort: 28791,
    disableAdminConsole: false,
    secretPath: `/mcp-${crypto.randomBytes(16).toString("hex")}`,
    bearerToken: crypto.randomBytes(24).toString("hex"),
    requireBearerHeader: false,
    authMode: "legacy",
    secretShield: true,
    sensitivePathGuard: true,
    readOnlyMode: false,
    disableShell: false,
    allowAllPaths: false,
    allowedRoots: [USER_HOME || process.cwd()],
    defaultWorkspaceDir: USER_HOME || process.cwd(),
    defaultCwd: USER_HOME || process.cwd(),
    tunnelMode: "",
    publicDomain: "",
    tunnelName: "gemini-hub",
    agyPath: IS_WIN ? path.join(LOCAL_APPDATA, "agy", "bin", "agy.exe") : "agy",
    agyStandardModel: "",
    agyHeavyModel: "",
    geminiCliPath: IS_WIN ? "gemini.cmd" : "gemini",
    geminiCliAuthMode: "auto",
    geminiCliDefaultModel: "",
    agents: {},
    cuaDriverPath: IS_WIN ? path.join(LOCAL_APPDATA, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe") : "",
    chromeDevtoolsBrowserUrl: "auto",
    cocosCreatorPath: "",
    safeCleanupScript: "",
    disableUpdateCheck: false,
    maxOutputChars: 32000
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { encoding: "utf8", mode: 0o600 });
  return cfg;
}

function atomicWriteJsonWithRetry(destPath, dataObj, mode = 0o600) {
  const content = JSON.stringify(dataObj, null, 2);
  const tmp = `${destPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmp, destPath);
        return;
      } catch (err) {
        lastErr = err;
        if (!err || (err.code !== "EPERM" && err.code !== "EBUSY" && err.code !== "EACCES") || attempt === 3) {
          break;
        }
        const until = Date.now() + 25 * (attempt + 1);
        while (Date.now() < until) { /* brief Windows file-lock backoff */ }
      }
    }
    if (lastErr && (lastErr.code === "EPERM" || lastErr.code === "EBUSY" || lastErr.code === "EACCES")) {
      fs.copyFileSync(tmp, destPath);
      try { fs.chmodSync(destPath, mode); } catch {}
      try { fs.unlinkSync(tmp); } catch {}
      return;
    }
    throw lastErr;
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

let config = loadOrCreateConfig();
let lastConfigMtimeMs = 0;
let lastConfigStatCheckMs = 0;
try { lastConfigMtimeMs = fs.statSync(CONFIG_PATH).mtimeMs; } catch {}

const BRIDGE_CONFIG_KEYS = [
  "cuaDriverPath",
  "cuaSocketPath",
  "chromeDevtoolsScript",
  "chromeDevtoolsBrowserUrl",
  "chromeDevtoolsWsEndpoint",
  "chromeDevtoolsAutoConnect",
  "chromeDevtoolsChannel",
  "chromeDevtoolsExecutablePath",
  "chromeDevtoolsFallbackToLaunch",
  "chromeDevtoolsUserDataDir",
  "chromeDevtoolsIsolated",
  "chromeDevtoolsPageIdRouting",
  "externalMcpServers"
];

function reconfigureBridgesFromConfig(cfg, prevCfg = null) {
  const cuaChanged = !prevCfg || prevCfg.cuaDriverPath !== cfg.cuaDriverPath || prevCfg.cuaSocketPath !== cfg.cuaSocketPath;
  if (cuaChanged) {
    configureCuaBridge(cfg.cuaDriverPath, cfg.cuaSocketPath);
  }
  const devtoolsKeys = [
    "chromeDevtoolsScript",
    "chromeDevtoolsBrowserUrl",
    "chromeDevtoolsWsEndpoint",
    "chromeDevtoolsAutoConnect",
    "chromeDevtoolsChannel",
    "chromeDevtoolsExecutablePath",
    "chromeDevtoolsFallbackToLaunch",
    "chromeDevtoolsUserDataDir",
    "chromeDevtoolsIsolated",
    "chromeDevtoolsPageIdRouting"
  ];
  if (!prevCfg || devtoolsKeys.some((k) => prevCfg[k] !== cfg[k])) {
    configureDevtoolsBridge({
      scriptPath: cfg.chromeDevtoolsScript || "",
      browserUrl: cfg.chromeDevtoolsBrowserUrl ?? "auto",
      wsEndpoint: cfg.chromeDevtoolsWsEndpoint || "",
      autoConnect: Boolean(cfg.chromeDevtoolsAutoConnect),
      channel: cfg.chromeDevtoolsChannel || "",
      executablePath: cfg.chromeDevtoolsExecutablePath || "",
      fallbackToLaunch: cfg.chromeDevtoolsFallbackToLaunch !== false,
      userDataDir: cfg.chromeDevtoolsUserDataDir || "",
      isolated: Boolean(cfg.chromeDevtoolsIsolated),
      pageIdRouting: Boolean(cfg.chromeDevtoolsPageIdRouting)
    });
  }
  if (!prevCfg || JSON.stringify(prevCfg.externalMcpServers || {}) !== JSON.stringify(cfg.externalMcpServers || {})) {
    mcpHub.syncConfig();
    if (prevCfg) mcpHub.warmDirectServers().catch(() => {});
  }
}

function syncConfigFromDiskIfChanged() {
  const now = Date.now();
  if (now - lastConfigStatCheckMs < 2000) return config;
  lastConfigStatCheckMs = now;
  try {
    const st = fs.statSync(CONFIG_PATH);
    if (st.mtimeMs !== lastConfigMtimeMs) {
      const fresh = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
      if (!fresh || typeof fresh !== "object" || Array.isArray(fresh)) return config;
      const prevCfg = config;
      config = fresh;
      lastConfigMtimeMs = st.mtimeMs;
      reconfigureBridgesFromConfig(config, prevCfg);
    }
  } catch {}
  return config;
}

const auditLogger = createAuditLogger({
  dataDir: DATA_DIR,
  getSecretShieldEnabled: () => config.secretShield !== false
});
const fileReceipts = createFileReceiptLedger({ dataDir: DATA_DIR });
const checkpointStore = createCheckpointStore({ dataDir: DATA_DIR });
const mcpHub = createMcpHubManager({
  getServersConfig: () => config.externalMcpServers || {},
  redactText: (s) => redactSecrets(s, { enabled: config.secretShield !== false }).text
});
const terminalSessions = createTerminalSessionManager({
  redactText: (s) => redactSecrets(s, { enabled: config.secretShield !== false }).text
});
const mcpCallContext = new AsyncLocalStorage();
const resourceLocker = createClientResourceLocker({
  defaultStickyMs: Number(config.resourceLockStickyMs) || 15000
});
function getMemoryPaths() {
  const homeDir = process.env.USERPROFILE || process.env.HOME || "";
  const defaultMemDir = path.join(homeDir, ".gemini", "config", "plugins", "agy-memory", "memory");
  const memoryPath = config.memoryFilePath || path.join(defaultMemDir, "MEMORY.md");
  const sidecarPath = path.join(path.dirname(memoryPath), "MEMORY.gemini.md");
  const handoffPath = path.join(path.dirname(memoryPath), "MEMORY.handoff.md");
  return { memoryPath, sidecarPath, handoffPath };
}
const memorySync = createSharedMemorySync({
  dataDir: DATA_DIR,
  getMemoryPaths,
  sanitize: (s) => redactSecrets(s, { enabled: config.secretShield !== false }).text
});
const oauth2 = createOAuth2Manager({
  dataDir: DATA_DIR,
  getConfig: () => config,
  onAudit: (tool, detail, meta) => {
    auditLogger.log(tool, detail, meta);
    if (!IS_STDIO_MODE && config.desktopNotifications !== false && (tool === "oauth_authorize_page" || tool === "oauth_token_issued")) {
      notifyDesktop("Gemini Hub OAuth 2.1", `OAuth event: ${tool}`);
    }
  }
});

function updateConfigLive(patch = {}) {
  const prevCfg = config;
  const prevPause = Boolean(config.pauseWrites);
  const currentOnDisk = readFreshConfigSafe();
  const merged = { ...currentOnDisk, ...patch };
  atomicWriteJsonWithRetry(CONFIG_PATH, merged, 0o600);
  config = merged;
  try { lastConfigMtimeMs = fs.statSync(CONFIG_PATH).mtimeMs; } catch {}
  if (!prevPause && Boolean(config.pauseWrites) && !IS_STDIO_MODE && config.desktopNotifications !== false) {
    notifyDesktop("Gemini Hub — Writes Paused (423)", "Emergency pauseWrites enabled; remote mutations are blocked.");
  }
  if (BRIDGE_CONFIG_KEYS.some((k) => Object.prototype.hasOwnProperty.call(patch, k))) {
    reconfigureBridgesFromConfig(config, prevCfg);
  }
  return config;
}

reconfigureBridgesFromConfig(config, null);
function getDefaultWorkspace() {
  return config.defaultWorkspaceDir || (config.allowedRoots?.[0]) || USER_HOME || process.cwd();
}
function getDefaultCwd() {
  return config.defaultCwd || getDefaultWorkspace();
}
const DEFAULT_WORKSPACE = getDefaultWorkspace();
const DEFAULT_CWD = getDefaultCwd();
const AGY_BIN = config.agyPath || (IS_WIN ? path.join(LOCAL_APPDATA, "agy", "bin", "agy.exe") : "agy");
const GEMINI_CLI_BIN = config.geminiCliPath || (IS_WIN ? "gemini.cmd" : "gemini");

// ---- Automatic Dual-Source Update Checker (GitHub Releases + npm registry fallback, every 2h) ----
let updateSnoozedUntilMs = 0;
const clientUpdateNotifiedAt = new Map();

function resolveGitRepoRoot() {
  try {
    if (fs.existsSync(path.join(ROOT_DIR, ".git"))) return ROOT_DIR;
    const parentDir = path.resolve(ROOT_DIR, "..");
    if (parentDir !== ROOT_DIR && fs.existsSync(path.join(parentDir, ".git"))) return parentDir;
  } catch {}
  return null;
}

function detectInstallType() {
  if (resolveGitRepoRoot()) return "git";
  const norm = ROOT_DIR.replace(/\\/g, "/").toLowerCase();
  if (norm.includes("/node_modules/gemini-local-master-hub")) return "npm-global";
  return "standalone";
}

let updateState = {
  current: HUB_VERSION,
  latest: null,
  updateAvailable: false,
  releaseUrl: `https://github.com/${GITHUB_REPO}/releases/latest`,
  releaseNotes: "",
  publishedAt: null,
  source: null,
  installType: detectInstallType(),
  simulated: false,
  checkedAt: null
};

function compareSemver(a, b) {
  const parse = (raw) => {
    const clean = String(raw || "").trim().replace(/^v/i, "").split("+")[0];
    const dashIdx = clean.indexOf("-");
    const coreStr = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
    const pre = dashIdx >= 0 ? clean.slice(dashIdx + 1) : "";
    const core = coreStr.split(".").map((n) => parseInt(n, 10) || 0);
    return { core, pre };
  };
  const va = parse(a);
  const vb = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((va.core[i] || 0) !== (vb.core[i] || 0)) return (va.core[i] || 0) - (vb.core[i] || 0);
  }
  if (!va.pre && vb.pre) return 1;
  if (va.pre && !vb.pre) return -1;
  if (va.pre && vb.pre) return va.pre.localeCompare(vb.pre, undefined, { numeric: true });
  return 0;
}

function shouldPromptUpdate() {
  if (!updateState.updateAvailable || !updateState.latest) return false;
  if (config.skippedUpdateVersion && String(config.skippedUpdateVersion) === String(updateState.latest)) return false;
  if (Date.now() < updateSnoozedUntilMs) return false;
  return true;
}

function getUpdateStatus() {
  return {
    ...updateState,
    installType: detectInstallType(),
    skippedVersion: config.skippedUpdateVersion || null,
    snoozedUntil: updateSnoozedUntilMs > Date.now() ? new Date(updateSnoozedUntilMs).toISOString() : null,
    shouldPrompt: shouldPromptUpdate(),
    disableUpdateCheck: Boolean(config.disableUpdateCheck),
    lastUpdateResult: readLastSelfUpdateStatus(DATA_DIR)
  };
}

function snoozeUpdatePrompt(hours = 6) {
  updateSnoozedUntilMs = Date.now() + Math.max(0.1, Number(hours) || 6) * 60 * 60 * 1000;
  emitLiveEvent("update_state", { update: getUpdateStatus() });
  return getUpdateStatus();
}

function skipUpdateVersion(ver) {
  const target = String(ver || updateState.latest || "").trim();
  if (target) {
    updateConfigLive({ skippedUpdateVersion: target });
  }
  emitLiveEvent("update_state", { update: getUpdateStatus() });
  return getUpdateStatus();
}

function simulateUpdateForTest(ver, notes) {
  const parts = String(HUB_VERSION).split(".").map((n) => parseInt(n, 10) || 0);
  const defaultNext = `${parts[0] || 2}.${parts[1] || 0}.${(parts[2] || 0) + 1}`;
  const latest = String(ver || defaultNext).replace(/^v/i, "").trim();
  updateSnoozedUntilMs = 0;
  clientUpdateNotifiedAt.clear();
  if (config.skippedUpdateVersion === latest) {
    updateConfigLive({ skippedUpdateVersion: "" });
  }
  updateState = {
    current: HUB_VERSION,
    latest,
    updateAvailable: true,
    releaseUrl: `https://github.com/${GITHUB_REPO}/releases/latest`,
    releaseNotes: String(notes || "【演示更新弹窗】本条为本地模拟更新：验证用户端自动弹出更新/暂不更新/跳过此版本交互。"),
    publishedAt: new Date().toISOString(),
    source: "simulated",
    installType: detectInstallType(),
    simulated: true,
    checkedAt: new Date().toISOString()
  };
  const st = getUpdateStatus();
  emitLiveEvent("update_available", { update: st });
  try { adminConsoleHandle?.notifyUpdateAvailable?.(st, "test"); } catch {}
  return st;
}

let selfUpdateInProgress = false;

async function performSelfUpdate() {
  const st = getUpdateStatus();
  if (st.simulated) {
    updateState = { ...updateState, updateAvailable: false, simulated: false };
    emitLiveEvent("update_state", { update: getUpdateStatus() });
    return {
      ok: true,
      simulated: true,
      method: "simulated",
      output: "模拟更新流程测试通过！真实环境中会根据安装方式自动执行 git pull 或 npm install -g gemini-local-master-hub@latest。",
      restartNeeded: false,
      releaseUrl: st.releaseUrl
    };
  }
  const installType = detectInstallType();
  if (selfUpdateInProgress) {
    return {
      ok: false,
      method: installType,
      error: "已有更新任务正在进行中，请稍候。",
      releaseUrl: st.releaseUrl
    };
  }
  selfUpdateInProgress = true;
  let keepBusyFlag = false;
  try {
    if (installType === "git") {
      const gitRoot = resolveGitRepoRoot() || ROOT_DIR;
      const statusOut = await execFileAsync("git", ["status", "--porcelain"], { cwd: gitRoot, timeout: 15000 });
      if (String(statusOut.stdout || "").trim()) {
        return {
          ok: false,
          method: "git",
          error: "本地仓库存在未提交改动，为防覆盖已取消自动 git pull。请手动合并或前往 Release 页面查看。",
          releaseUrl: st.releaseUrl
        };
      }
      const pullOut = await execFileAsync("git", ["pull", "--ff-only"], { cwd: gitRoot, timeout: 60000 });
      const npmCmd = IS_WIN ? "npm.cmd" : "npm";
      let npmLog = "";
      try {
        const resolvedNpm = resolveWindowsSpawn(npmCmd, ["install", "--omit=dev"]);
        const npmEnv = resolvedNpm.extraEnv ? { ...process.env, ...resolvedNpm.extraEnv } : process.env;
        const npmOut = await execFileAsync(resolvedNpm.exe, resolvedNpm.args, { cwd: ROOT_DIR, env: npmEnv, timeout: 120000 });
        npmLog = String(npmOut.stdout || "").trim();
      } catch (e) {
        npmLog = `npm install 提示: ${e?.message || e}`;
      }
      return {
        ok: true,
        method: "git",
        output: [String(pullOut.stdout || "").trim(), npmLog].filter(Boolean).join("\n"),
        restartNeeded: true,
        releaseUrl: st.releaseUrl
      };
    }
    if (installType === "npm-global") {
      if (IS_WIN) {
        const envDaemonPid = Number(process.env.GEMINI_HUB_DAEMON_PID || 0);
        const daemonPid = (Number.isInteger(envDaemonPid) && envDaemonPid > 0 && envDaemonPid !== process.pid)
          ? envDaemonPid
          : readDaemonPidFromLock(path.join(DATA_DIR, "hub-daemon.lock"), process.pid);
        const daemonArgv = parseDaemonArgv(process.env.GEMINI_HUB_DAEMON_ARGV);
        const launched = launchWindowsDetachedNpmUpdate({
          rootDir: ROOT_DIR,
          dataDir: DATA_DIR,
          serverPid: process.pid,
          daemonPid,
          daemonArgv,
          releaseUrl: st.releaseUrl
        });
        keepBusyFlag = true;
        // Let the HTTP response flush cleanly to the Admin Console before releasing all file locks.
        const exitDelay = setTimeout(() => gracefulShutdown(SELF_UPDATE_EXIT_CODE), 400);
        if (typeof exitDelay.unref === "function") exitDelay.unref();
        return launched;
      }
      const out = await execFileAsync("npm", ["install", "-g", "gemini-local-master-hub@latest", "--registry=https://registry.npmjs.org"], {
        cwd: os.tmpdir(),
        env: process.env,
        timeout: 120000
      });
      return {
        ok: true,
        method: "npm-global",
        output: String(out.stdout || out.stderr || "Updated via npm").trim(),
        restartNeeded: true,
        releaseUrl: st.releaseUrl
      };
    }
    return {
      ok: false,
      manualRequired: true,
      method: "standalone",
      error: "当前目录为独立单机安装（非 git 克隆或 npm 全局包），请点击「前往下载」获取新版，或运行 npm install -g gemini-local-master-hub@latest。",
      releaseUrl: st.releaseUrl
    };
  } catch (err) {
    return {
      ok: false,
      method: installType,
      error: err?.stderr || err?.message || String(err),
      releaseUrl: st.releaseUrl
    };
  } finally {
    if (!keepBusyFlag) selfUpdateInProgress = false;
  }
}

async function checkForUpdates({ force = false } = {}) {
  if (config.disableUpdateCheck && !force) return getUpdateStatus();
  let foundLatest = null;
  let releaseUrl = `https://github.com/${GITHUB_REPO}/releases/latest`;
  let releaseNotes = "";
  let publishedAt = null;
  let source = null;

  // Source 1: GitHub Releases API
  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": `gemini-local-master-hub/${HUB_VERSION}` },
      signal: AbortSignal.timeout(7000)
    });
    if (res.ok) {
      const j = await res.json();
      const tag = String(j.tag_name || "").replace(/^v/i, "").trim();
      if (tag) {
        foundLatest = tag;
        releaseUrl = j.html_url || releaseUrl;
        releaseNotes = String(j.body || "").trim().slice(0, 800);
        publishedAt = j.published_at || null;
        source = "github";
      }
    }
  } catch {}

  // Source 2: npm registry fallback (works reliably even when GitHub API is rate-limited)
  if (!foundLatest) {
    try {
      const res = await fetch("https://registry.npmjs.org/gemini-local-master-hub/latest", {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(7000)
      });
      if (res.ok) {
        const j = await res.json();
        const ver = String(j.version || "").replace(/^v/i, "").trim();
        if (ver) {
          foundLatest = ver;
          releaseUrl = `https://github.com/${GITHUB_REPO}/releases/tag/v${ver}`;
          releaseNotes = String(j.description || "").trim().slice(0, 400);
          source = "npm";
        }
      }
    } catch {}
  }

  if (foundLatest) {
    const avail = compareSemver(foundLatest, HUB_VERSION) > 0;
    updateState = {
      current: HUB_VERSION,
      latest: foundLatest,
      updateAvailable: avail,
      releaseUrl,
      releaseNotes,
      publishedAt,
      source,
      installType: detectInstallType(),
      simulated: false,
      checkedAt: new Date().toISOString()
    };
    if (avail) {
      console.error(`\n[update] New version v${foundLatest} available (current v${HUB_VERSION}, via ${source})! ${releaseUrl}\n`);
      if (shouldPromptUpdate()) {
        const st = getUpdateStatus();
        emitLiveEvent("update_available", { update: st });
        try { adminConsoleHandle?.notifyUpdateAvailable?.(st, "checker"); } catch {}
      }
    }
  } else {
    updateState = { ...updateState, checkedAt: new Date().toISOString() };
  }
  return getUpdateStatus();
}

function audit(tool, detail, meta = {}) {
  const activeCall = mcpCallContext.getStore();
  if (activeCall && activeCall.toolName === tool) {
    activeCall.detail = detail;
    return null;
  }
  return auditLogger.log(tool, detail, meta);
}

function resolvePathSafe(targetPath) {
  syncConfigFromDiskIfChanged();
  const callStore = mcpCallContext.getStore();
  const hasClientRoots = Array.isArray(callStore?.allowedRoots);
  return resolvePathWithSecurity(targetPath, {
    allowAllPaths: hasClientRoots ? false : Boolean(config.allowAllPaths),
    allowedRoots: hasClientRoots ? callStore.allowedRoots : (Array.isArray(config.allowedRoots) ? config.allowedRoots : []),
    sensitivePathGuard: config.sensitivePathGuard !== false,
    userHome: USER_HOME,
    dataDir: DATA_DIR,
    blockedPaths: Array.isArray(config.blockedPaths) ? config.blockedPaths : [],
    allowedSensitivePaths: Array.isArray(config.allowedSensitivePaths) ? config.allowedSensitivePaths : []
  });
}

function assertPathNotSensitiveSafe(targetPath) {
  syncConfigFromDiskIfChanged();
  return resolvePathWithSecurity(targetPath, {
    allowAllPaths: true,
    allowedRoots: [],
    sensitivePathGuard: config.sensitivePathGuard !== false,
    userHome: USER_HOME,
    dataDir: DATA_DIR,
    blockedPaths: Array.isArray(config.blockedPaths) ? config.blockedPaths : [],
    allowedSensitivePaths: Array.isArray(config.allowedSensitivePaths) ? config.allowedSensitivePaths : []
  });
}

let cachedSensitiveCfgRef = null;
let cachedSensitiveMatcher = null;

function isSensitivePathSafe(targetPath) {
  if (config.sensitivePathGuard === false) return false;
  if (cachedSensitiveCfgRef !== config || !cachedSensitiveMatcher) {
    cachedSensitiveCfgRef = config;
    cachedSensitiveMatcher = compileSensitivePathMatcher({
      userHome: USER_HOME,
      dataDir: DATA_DIR,
      blockedPaths: Array.isArray(config.blockedPaths) ? config.blockedPaths : [],
      allowedSensitivePaths: Array.isArray(config.allowedSensitivePaths) ? config.allowedSensitivePaths : []
    });
  }
  if (cachedSensitiveMatcher(targetPath).blocked) return true;
  const raw = String(targetPath || "");
  let needsDeepCheck = IS_WIN && (/~\d+(?:[\\/.]|$)/.test(raw) || /^[\\/]{2}[?.][\\/]/.test(raw));
  if (!needsDeepCheck && raw) {
    try {
      if (fs.lstatSync(raw).isSymbolicLink()) needsDeepCheck = true;
    } catch {}
  }
  if (needsDeepCheck) {
    try {
      assertPathNotSensitiveSafe(raw);
    } catch {
      return true;
    }
  }
  return false;
}

function hasRestrictedClientRoots({ sensitiveScan = false, workspacePath = false } = {}) {
  syncConfigFromDiskIfChanged();
  const cs = mcpCallContext.getStore();
  if (Array.isArray(cs?.allowedRoots)) return true;
  if (config.allowAllPaths) return false;
  if (workspacePath || config.strictBuiltInPaths === true) return true;
  const cid = String(cs?.clientId || "");
  const princ = String(cs?.principal || "");
  if (cid.startsWith("oauth_") || princ.startsWith("oauth:")) return true;
  if (cid && cid !== "legacy" && cid !== "local" && cid !== "stdio") return true;
  if (sensitiveScan) return config.allowBuiltInMcpScan !== true;
  return false;
}

function getEffectiveDefaultWorkspace() {
  syncConfigFromDiskIfChanged();
  const cs = mcpCallContext.getStore();
  if (Array.isArray(cs?.allowedRoots)) {
    return cs.allowedRoots.length > 0 ? cs.allowedRoots[0] : "";
  }
  return getDefaultWorkspace();
}

function getEffectiveDefaultCwd() {
  syncConfigFromDiskIfChanged();
  const cs = mcpCallContext.getStore();
  if (Array.isArray(cs?.allowedRoots)) {
    return cs.allowedRoots.length > 0 ? cs.allowedRoots[0] : "";
  }
  return getDefaultCwd();
}

function checkSensitiveParentSafe(targetDir) {
  if (config.sensitivePathGuard === false) return { blocked: false, reason: null };
  return checkContainsSensitivePath(targetDir, {
    userHome: USER_HOME,
    dataDir: DATA_DIR,
    blockedPaths: Array.isArray(config.blockedPaths) ? config.blockedPaths : [],
    allowedSensitivePaths: Array.isArray(config.allowedSensitivePaths) ? config.allowedSensitivePaths : []
  });
}

function readTailLinesSafe(filePath, tailLines, maxWindowBytes = 512 * 1024) {
  const st = fs.statSync(filePath);
  if (st.size === 0) return [];
  const readBytes = Math.min(st.size, maxWindowBytes);
  const startPos = st.size - readBytes;
  const buf = Buffer.alloc(readBytes);
  const fd = fs.openSync(filePath, "r");
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, buf, 0, readBytes, startPos);
  } finally {
    fs.closeSync(fd);
  }
  let text = buf.subarray(0, bytesRead).toString("utf8");
  if (startPos > 0) {
    const firstNl = text.indexOf("\n");
    if (firstNl >= 0) text = text.slice(firstNl + 1);
  }
  return text.trim().split(/\r?\n/).filter(Boolean).slice(-tailLines);
}

function readFileLineRangeSafe(filePath, startLine, endLine, maxFullReadBytes = 10 * 1024 * 1024) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) {
    throw new Error(`Path is not a regular file: ${filePath}`);
  }
  const s = Number(startLine);
  const eRaw = endLine !== undefined && endLine !== null ? Number(endLine) : (s + 249);
  if (!Number.isInteger(s) || s < 1) {
    throw new Error(`Invalid line range: startLine (${startLine}) must be an integer >= 1.`);
  }
  if (!Number.isInteger(eRaw) || eRaw < 1) {
    throw new Error(`Invalid line range: endLine (${endLine}) must be an integer >= 1.`);
  }
  if (eRaw < s) {
    throw new Error(`Invalid line range: endLine (${eRaw}) is less than startLine (${s}).`);
  }
  if (st.size <= maxFullReadBytes) {
    if (st.size === 0) {
      if (s > 1) {
        throw new Error(`Line range out of bounds: startLine (${s}) exceeds file length (0 lines).`);
      }
      return { startLine: 1, endLine: 0, totalLines: 0, totalLinesExact: true, lines: [] };
    }
    const allLines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    if (allLines.length > 1 && allLines[allLines.length - 1] === "") allLines.pop();
    if (s > allLines.length) {
      throw new Error(`Line range out of bounds: startLine (${s}) exceeds file length (${allLines.length} lines).`);
    }
    const e = Math.min(allLines.length, eRaw);
    return {
      startLine: s,
      endLine: e,
      totalLines: allLines.length,
      totalLinesExact: true,
      lines: allLines.slice(s - 1, e)
    };
  }
  // Streaming chunk scan for oversized (>10MB) files so we never OOM on giant logs
  const e = eRaw;
  const collected = [];
  const decoder = new StringDecoder("utf8");
  const CHUNK = 256 * 1024;
  const MAX_SCAN_BYTES = 16 * 1024 * 1024;
  const buf = Buffer.allocUnsafe(CHUNK);
  let pos = 0;
  let lineNo = 1;
  let leftover = "";
  let hitScanLimit = false;
  const fd = fs.openSync(filePath, "r");
  try {
    while (pos < st.size && lineNo <= e) {
      if (pos >= MAX_SCAN_BYTES) {
        hitScanLimit = true;
        break;
      }
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, st.size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const chunkStr = leftover + decoder.write(buf.subarray(0, n));
      const parts = chunkStr.split(/\r?\n/);
      leftover = parts.pop() || "";
      for (const ln of parts) {
        if (lineNo >= s && lineNo <= e) collected.push(ln);
        lineNo++;
        if (lineNo > e) break;
      }
    }
    if (pos >= st.size) leftover += decoder.end();
    if (!hitScanLimit && pos >= st.size && leftover.length > 0 && lineNo >= s && lineNo <= e) {
      collected.push(leftover);
      lineNo++;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (!hitScanLimit && s > lineNo - 1) {
    throw new Error(`Line range out of bounds: startLine (${s}) exceeds file length (${lineNo - 1} lines).`);
  }
  if (hitScanLimit && collected.length === 0) {
    return {
      startLine: s,
      endLine: 0,
      totalLines: `>${lineNo - 1} (file ${(st.size / (1024 * 1024)).toFixed(1)}MB; startLine ${s} lies beyond 16MB scan cap — use grep_search or run_shell)`,
      totalLinesExact: false,
      lines: []
    };
  }
  return {
    startLine: s,
    endLine: Math.min(e, s + Math.max(0, collected.length - 1)),
    totalLines: hitScanLimit ? `>${lineNo - 1} (file ${(st.size / (1024 * 1024)).toFixed(1)}MB; scan capped at 16MB)` : lineNo - 1,
    totalLinesExact: false,
    lines: collected
  };
}

const tasks = new Map();
const taskProcesses = new Map();
const activeTaskCancels = new Map();
const cocosProjectLocks = new Map();
const MAX_CACHED_TASKS = 200;

// =========================================================================
// Live Mission Control Telemetry (In-Flight Calls, Clients, Tasks & Health)
// =========================================================================
const inFlightCalls = new Map();
const recentActivity = [];
const clientActivity = new Map();
const liveEventListeners = new Set();
const MAX_RECENT_ACTIVITY = 60;

function emitLiveEvent(type, payload = {}) {
  if (!liveEventListeners.size) return;
  const evt = { type, ts: new Date().toISOString(), ...payload };
  for (const fn of liveEventListeners) {
    try { fn(evt); } catch {}
  }
}

function summarizeLiveArgs(toolName, toolArgs) {
  if (!toolArgs || typeof toolArgs !== "object") return "";
  const pick = (v, max = 90) => {
    if (v === undefined || v === null) return "";
    const s = String(v).replace(/\s+/g, " ").trim();
    return s.length > max ? s.slice(0, max - 1) + "…" : s;
  };
  let raw = "";
  if (toolName === "dispatch_agent") {
    const act = pick(toolArgs.action || "list", 20);
    const ag = pick(toolArgs.agent, 24);
    const pr = pick(toolArgs.prompt, 80);
    raw = [act, ag ? `→ ${ag}` : "", pr ? `"${pr}"` : ""].filter(Boolean).join(" ");
  } else if (toolName === "dispatch_antigravity" || toolName === "dispatch_gemini_cli") {
    raw = pick(toolArgs.prompt, 95);
  } else if (toolName === "run_shell") {
    raw = pick(toolArgs.command, 95);
  } else if (toolName === "run_script") {
    raw = `${pick(toolArgs.runtime, 12)} ${pick(toolArgs.code, 75)}`.trim();
  } else if (toolArgs.filePath || toolArgs.dirPath || toolArgs.rootDir || toolArgs.repoDir || toolArgs.workspaceDir) {
    raw = pick(toolArgs.filePath || toolArgs.dirPath || toolArgs.rootDir || toolArgs.repoDir || toolArgs.workspaceDir, 95);
  } else if (toolArgs.url) {
    raw = pick(toolArgs.url, 95);
  } else if (toolArgs.action) {
    const target = pick(toolArgs.server || toolArgs.tool || toolArgs.query || toolArgs.id || toolArgs.taskId || "", 60);
    raw = target ? `${toolArgs.action}: ${target}` : String(toolArgs.action);
  } else {
    const keys = Object.keys(toolArgs).slice(0, 4);
    raw = keys.length ? keys.join(", ") : "";
  }
  return raw ? redactSecrets(raw, { enabled: config.secretShield !== false }).text : "";
}

function inferTaskTarget(prefix, label, exe) {
  const lbl = String(label || "");
  if (prefix === "agy" || lbl.startsWith("Antigravity")) return "agy";
  if (prefix === "gemini" || lbl.startsWith("Gemini CLI")) return "gemini";
  if (prefix === "agent") {
    const m = lbl.match(/^(?:Agent\s+)?([a-z0-9_-]+)/i);
    if (m) return m[1].toLowerCase();
  }
  if (prefix === "cocos") return "cocos";
  if (prefix === "sh") return "shell";
  if (prefix === "script") return "script";
  if (prefix) return String(prefix).toLowerCase();
  return path.basename(String(exe || "process"));
}

function recordClientPresence(clientId, principal, event, toolName = null) {
  const id = String(clientId || "legacy").trim() || "legacy";
  const now = Date.now();
  const prev = clientActivity.get(id) || {
    id,
    principal: principal || id,
    firstSeenAt: new Date(now).toISOString(),
    lastSeenAt: new Date(now).toISOString(),
    lastSeenMs: now,
    lastEvent: event,
    lastTool: null,
    totalCalls: 0,
    errorCalls: 0
  };
  prev.principal = principal || prev.principal;
  prev.lastSeenAt = new Date(now).toISOString();
  prev.lastSeenMs = now;
  prev.lastEvent = event;
  if (toolName) prev.lastTool = toolName;
  if (event === "tool_start") prev.totalCalls += 1;
  if (event === "tool_error") prev.errorCalls += 1;
  clientActivity.set(id, prev);
  if (clientActivity.size > 256) {
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [k, v] of clientActivity.entries()) {
      if (k !== id && (v.lastSeenMs || 0) < oldestTs) {
        oldestTs = v.lastSeenMs || 0;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) clientActivity.delete(oldestKey);
  }
  emitLiveEvent("client_presence", { clientId: id, event, toolName });
  if (event === "connect" || event === "tool_start") {
    try { adminConsoleHandle?.notifyClientActivity?.(id, event, toolName); } catch {}
  }
}

const taskDiskMetaCache = new Map();

function listLiveTasks(limit = 30) {
  const byId = new Map();
  for (const [id, t] of tasks.entries()) {
    if (t) byId.set(id, reconcileTaskIfDead(t));
  }
  try {
    if (fs.existsSync(TASKS_DIR)) {
      const files = fs.readdirSync(TASKS_DIR)
        .filter((f) => f.endsWith(".json"))
        .map((f) => {
          const full = path.join(TASKS_DIR, f);
          let mtimeMs = 0;
          let size = 0;
          try {
            const st = fs.statSync(full);
            mtimeMs = st.mtimeMs;
            size = st.size;
          } catch {}
          return { f, full, mtimeMs, size };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, Math.max(limit * 2, 40));
      const activeNames = new Set(files.map((x) => x.f));
      if (taskDiskMetaCache.size > 200) {
        for (const k of taskDiskMetaCache.keys()) {
          if (!activeNames.has(k)) taskDiskMetaCache.delete(k);
        }
      }
      for (const item of files) {
        const id = item.f.slice(0, -5);
        if (byId.has(id)) continue;
        try {
          const cached = taskDiskMetaCache.get(item.f);
          let parsed;
          if (cached && cached.mtimeMs === item.mtimeMs && cached.size === item.size) {
            parsed = cached.task;
          } else {
            parsed = JSON.parse(fs.readFileSync(item.full, "utf8"));
            if (parsed && parsed.id) {
              taskDiskMetaCache.set(item.f, { mtimeMs: item.mtimeMs, size: item.size, task: parsed });
            }
          }
          if (parsed && parsed.id) byId.set(parsed.id, reconcileTaskIfDead(parsed));
        } catch {}
      }
    }
  } catch {}
  const now = Date.now();
  return [...byId.values()]
    .sort((a, b) => String(b.startedAt || "").localeCompare(String(a.startedAt || "")))
    .slice(0, limit)
    .map((t) => {
      const startMs = t.startedAt ? Date.parse(t.startedAt) : now;
      const endMs = t.finishedAt ? Date.parse(t.finishedAt) : now;
      const prefix = String(t.id || "").split("_")[0] || "";
      return {
        id: t.id,
        status: t.status || "unknown",
        requestedBy: t.requestedBy || "local",
        requestedTool: t.requestedTool || prefix || "task",
        target: t.target || inferTaskTarget(prefix, t.label, ""),
        label: t.label || t.id,
        cwd: t.cwd || "",
        pid: t.pid || null,
        startedAt: t.startedAt || null,
        finishedAt: t.finishedAt || null,
        elapsedMs: Math.max(0, (Number.isFinite(endMs) ? endMs : now) - (Number.isFinite(startMs) ? startMs : now)),
        exitCode: t.exitCode ?? null,
        stdoutTail: String(t.stdoutTail || "").slice(-600),
        stderrTail: String(t.stderrTail || "").slice(-400)
      };
    });
}

async function cancelLiveTask(taskId) {
  if (!isValidTaskId(taskId)) return { ok: false, error: "Invalid taskId" };
  const t = loadTask(taskId);
  if (!t) return { ok: false, error: "Task not found" };
  if (t.status !== "running") {
    return { ok: false, error: `Task is not running (status: ${t.status})` };
  }
  const cancelFn = activeTaskCancels.get(taskId);
  const child = taskProcesses.get(taskId);
  try {
    let killed = false;
    if (typeof cancelFn === "function") {
      const res = await cancelFn();
      killed = Boolean(res?.killed || res?.requested);
    } else if (child && child.pid && child.exitCode === null && child.signalCode === null) {
      killed = await killProcessTree(child.pid, child);
    } else {
      return { ok: false, error: "This Hub instance does not own the running process; cancellation skipped to avoid PID reuse hazards." };
    }
    if (t.status === "running") {
      t.status = "cancelled";
      t.finishedAt = new Date().toISOString();
      saveTask(t);
    }
    emitLiveEvent("task_update", { taskId, status: t.status, killed });
    return { ok: true, id: taskId, pid: child?.pid || t.pid || null, killed };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function getLiveSnapshot() {
  const now = Date.now();
  const inFlight = [...inFlightCalls.values()].map((c) => ({
    ...c,
    elapsedMs: Math.max(0, now - c.startedMs)
  }));
  const configuredClients = (config.clientPaths && typeof config.clientPaths === "object")
    ? Object.keys(config.clientPaths)
    : [];
  const allClientIds = new Set([...configuredClients, ...clientActivity.keys()]);
  const clients = [...allClientIds].map((id) => {
    const act = clientActivity.get(id);
    const activeCalls = inFlight.filter((c) => c.clientId === id);
    const entry = config.clientPaths?.[id];
    const ageMs = act ? Math.max(0, now - act.lastSeenMs) : Infinity;
    const status = activeCalls.length > 0 ? "busy" : (ageMs < 180000 ? "online" : (act ? "idle" : "standby"));
    return {
      id,
      configured: configuredClients.includes(id),
      status,
      activeCallsCount: activeCalls.length,
      currentTool: activeCalls[0]?.toolName || null,
      currentSummary: activeCalls[0]?.argsSummary || "",
      lastSeenAt: act?.lastSeenAt || null,
      lastEvent: act?.lastEvent || null,
      lastTool: act?.lastTool || null,
      totalCalls: act?.totalCalls || 0,
      errorCalls: act?.errorCalls || 0,
      readOnlyMode: Boolean(typeof entry === "object" && entry?.readOnlyMode),
      disableShell: Boolean(typeof entry === "object" && entry?.disableShell),
      securityProfile: (typeof entry === "object" && entry?.securityProfile) || config.securityProfile || "power",
      pauseWrites: Boolean((typeof entry === "object" && entry?.pauseWrites) || config.pauseWrites)
    };
  }).sort((a, b) => {
    const rank = { busy: 0, online: 1, idle: 2, standby: 3 };
    if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
    return String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || ""));
  });

  const allTasks = listLiveTasks(25);
  const runningTasks = allTasks.filter((t) => t.status === "running");

  return {
    ts: new Date(now).toISOString(),
    uptimeSec: Math.floor(process.uptime()),
    inFlight,
    recentActivity: recentActivity.slice(0, 30),
    clients,
    activeLocks: resourceLocker.getLocks(),
    tasks: allTasks,
    runningTasksCount: runningTasks.length,
    pauseWrites: Boolean(config.pauseWrites),
    securityProfile: config.securityProfile || "power"
  };
}

function buildHealthMatrix() {
  const effectiveGroups = normalizeToolGroups(config.enabledToolGroups) || ALL_TOOL_GROUP_NAMES;
  const secProfile = String(config.securityProfile || "power").toLowerCase();
  const readOnly = Boolean(config.readOnlyMode || secProfile === "readonly");
  const noShell = Boolean(config.disableShell || secProfile === "standard" || secProfile === "readonly");
  const paused = Boolean(config.pauseWrites);

  const cuaStatus = getCuaStatus();
  const cuaPathOk = Boolean(cuaStatus.binaryExists || (config.cuaDriverPath && fs.existsSync(config.cuaDriverPath)));
  const devtoolsStatus = getDevtoolsStatus();
  const pyOk = Boolean(config.pythonPath && fs.existsSync(config.pythonPath));
  const rgPath = resolveRipgrepPath(config.rgPath || "");
  const cocosOk = Boolean(config.cocosCreatorPath && fs.existsSync(config.cocosCreatorPath));
  const agentsList = Object.values(buildAgentRegistry().entries);
  const enabledAgents = agentsList.filter((a) => a.enabled);
  const readyAgents = enabledAgents.filter((a) => a.installed);
  const missingEnabledAgents = enabledAgents.filter((a) => !a.installed);
  const extServers = mcpHub.listServers();
  const extEnabled = extServers.filter((s) => s.enabled !== false);
  const extConnected = extEnabled.filter((s) => s.connected);

  const urlFile = path.join(DATA_DIR, "current-public-url.txt");
  const tunnelMode = String(config.tunnelMode || "").trim() || (config.publicDomain ? "cloudflare-named" : (fs.existsSync(urlFile) ? "cloudflare-quick" : "local"));

  const subsystems = [
    {
      id: "mcp_server",
      name: "MCP 主服务 / HTTP",
      status: "ok",
      detail: `127.0.0.1:${config.port || 28790} · ${resolveEffectiveAuthMode(config)}${config.publicDomain ? ` · ${config.publicDomain}` : ""}`,
      reason: "正在监听并接受客户端连接"
    },
    {
      id: "tunnel",
      name: "公网隧道穿透",
      status: tunnelMode === "none" || tunnelMode === "local" ? "off" : "ok",
      detail: config.publicDomain ? `https://${config.publicDomain}` : tunnelMode,
      reason: tunnelMode === "none" || tunnelMode === "local" ? "当前仅本机回环模式（未启用公网穿透）" : "已配置公网入口"
    },
    {
      id: "agents",
      name: "本机多智能体 (dispatch_agent)",
      status: missingEnabledAgents.length ? "warn" : (readyAgents.length ? "ok" : "off"),
      detail: `${readyAgents.length} 就绪 / ${enabledAgents.length} 已开启 / 共 ${agentsList.length}`,
      reason: missingEnabledAgents.length
        ? `已开启但未找到可执行文件: ${missingEnabledAgents.map((a) => a.id).join(", ")}`
        : (readyAgents.length ? `可派活: ${readyAgents.map((a) => a.id).join(", ")}` : "尚未开启任何 CLI 智能体")
    },
    {
      id: "cua",
      name: "桌面自动化桥 (CUA / Win32)",
      status: cuaStatus.attachedSocket ? "ok" : (cuaPathOk ? "ok" : (canUseWin32DesktopFallback() ? "ok" : "warn")),
      detail: cuaStatus.attachedSocket ? "CUA 已附着运行中" : (cuaPathOk ? "CUA 驱动就绪 (按需拉起)" : (canUseWin32DesktopFallback() ? "Win32 原生回退已就绪" : "未检测到 cua-driver")),
      reason: cuaPathOk ? (config.cuaDriverPath || cuaStatus.binaryPath) : (canUseWin32DesktopFallback() ? "已启用 win32-desktop.ps1 原生回退（窗口/截图/点击/键鼠/剪贴板/OCR 可用；如需 UIA 控件树可安装 cua-driver）" : "config.json -> cuaDriverPath 未配置或文件不存在，desktop_* 工具将降级/报错")
    },
    {
      id: "devtools",
      name: "浏览器 DevTools 桥",
      status: devtoolsStatus?.connected ? "ok" : (devtoolsStatus?.chromeExists ? "ok" : "off"),
      detail: devtoolsStatus?.connected
        ? `已连接 (${devtoolsStatus.attachMode || "CDP"}${devtoolsStatus.attachedUrl ? ` · ${devtoolsStatus.attachedUrl}` : ""})`
        : (devtoolsStatus?.configuredAutoConnect ? "按需连接 (优先日常 Chrome)" : "按需连接 (待机)"),
      reason: devtoolsStatus?.lastError
        ? `上次连接异常: ${devtoolsStatus.lastError}`
        : (devtoolsStatus?.configuredAutoConnect
          ? "已开启 autoConnect：日常 Chrome 开启远程调试时直接接入，未开时自动回退独立窗口"
          : "首次调用 browser_devtools 时自动探测本机 Chrome/Edge 调试端口")
    },
    {
      id: "python",
      name: "Python 脚本与视觉运行环境",
      status: pyOk ? "ok" : "warn",
      detail: pyOk ? config.pythonPath : "未配置 .venv",
      reason: pyOk ? "run_script(python) 可正常执行" : "pythonPath 不存在，Python 脚本可能回退系统 python 或失败"
    },
    {
      id: "ripgrep",
      name: "高速全文检索 (ripgrep)",
      status: rgPath ? "ok" : "warn",
      detail: rgPath ? "原生 rg 已就绪" : "纯 Node.js 回退模式",
      reason: rgPath ? rgPath : "未找到 rg 可执行文件，grep_search 自动降级为纯 Node 实现（仍可用但大仓略慢）"
    },
    {
      id: "vision",
      name: "视觉识别兜底代理",
      status: config.visionFallbackUrl ? "ok" : "off",
      detail: config.visionFallbackUrl || "未配置",
      reason: config.visionFallbackUrl ? `模型: ${(config.visionFallbackModels || []).join(", ") || "default"}` : "未配置 visionFallbackUrl，vision_inspect 仅依赖默认链路"
    },
    {
      id: "cocos",
      name: "Cocos Creator 构建引擎",
      status: cocosOk ? "ok" : "off",
      detail: cocosOk ? "已检测到编辑器" : "未配置",
      reason: cocosOk ? config.cocosCreatorPath : "未配置 cocosCreatorPath，仅影响 cocos_build 工具"
    },
    {
      id: "mcp_hub",
      name: "外部 MCP 聚合 (mcp_hub)",
      status: extEnabled.length === 0 ? "off" : (extConnected.length === extEnabled.length ? "ok" : "warn"),
      detail: extEnabled.length ? `${extConnected.length}/${extEnabled.length} 已连接` : "未配置外部 MCP",
      reason: extEnabled.length && extConnected.length < extEnabled.length
        ? `未连接: ${extEnabled.filter((s) => !s.connected).map((s) => s.id).join(", ")}`
        : (extEnabled.length ? "全部外部 MCP 正常" : "可在面板扫描本机 IDE 一键导入外部 MCP")
    }
  ];

  const groupMeta = {
    core: { label: "核心文件与代码检索", desc: "读写改码、目录、搜索、大纲、批量操作" },
    git: { label: "Git 与项目引导", desc: "git_inspect / git_action / project_bootstrap" },
    exec: { label: "命令与终端执行", desc: "run_shell / run_script / run_checks / terminal_session" },
    agents: { label: "多智能体派活", desc: "dispatch_agent / agy / gemini / 任务队列管理" },
    memory: { label: "跨端共享记忆", desc: "local_memory / Antigravity 会话读取" },
    desktop: { label: "桌面操控与视觉 OCR", desc: "窗口控制、点击输入、OCR、识图" },
    browser: { label: "浏览器自动化", desc: "browser_devtools / browser_cua" },
    cocos: { label: "Cocos 游戏构建", desc: "cocos_build 自动化打包" },
    mcp_hub: { label: "外部 MCP 聚合", desc: "mcp_hub 桥接其它本地 stdio MCP" }
  };

  let totalTools = 0;
  let loadedTools = 0;
  const groups = ALL_TOOL_GROUP_NAMES.map((g) => {
    const tools = TOOL_GROUPS[g] || [];
    totalTools += tools.length;
    const groupEnabled = effectiveGroups.includes(g);
    let status = groupEnabled ? "ok" : "off";
    let reason = groupEnabled ? "已加载" : "已在工具组裁剪中关闭（未向客户端暴露）";
    if (groupEnabled) {
      loadedTools += tools.length;
      if (paused && ["exec", "agents", "desktop", "browser", "cocos", "mcp_hub"].includes(g)) {
        status = "warn";
        reason = "已加载，但当前处于「紧急暂停写入 (423)」熔断状态";
      } else if (g === "exec" && noShell) {
        status = "warn";
        reason = `已加载，但当前策略 (${secProfile}${config.disableShell ? "/disableShell" : ""}) 已拦截命令执行`;
      } else if (g === "desktop" && !cuaPathOk) {
        if (canUseWin32DesktopFallback()) {
          reason = "已加载（Win32 原生回退就绪：窗口/截图/点击/键鼠/剪贴板/OCR）";
        } else {
          status = "warn";
          reason = "已加载，但未找到 cua-driver（桌面点击类工具不可用）";
        }
      } else if (g === "cocos" && !cocosOk) {
        status = "warn";
        reason = "已加载，但未配置 CocosCreator 路径";
      } else if (readOnly && ["desktop", "browser", "cocos"].includes(g)) {
        status = "warn";
        reason = "已加载，但只读模式会拦截写入/点击操作";
      }
    }
    return {
      id: g,
      label: groupMeta[g]?.label || g,
      desc: groupMeta[g]?.desc || "",
      enabled: groupEnabled,
      status,
      reason,
      toolCount: tools.length,
      tools
    };
  });

  const okSubsystems = subsystems.filter((s) => s.status === "ok").length;
  const warnSubsystems = subsystems.filter((s) => s.status === "warn").length;
  return {
    summary: {
      totalTools,
      loadedTools,
      unloadedTools: totalTools - loadedTools,
      okSubsystems,
      warnSubsystems,
      totalSubsystems: subsystems.length
    },
    subsystems,
    groups
  };
}

function pruneTaskCache() {
  if (tasks.size <= MAX_CACHED_TASKS) return;
  for (const [id, t] of tasks) {
    if (tasks.size <= MAX_CACHED_TASKS) break;
    if (!taskProcesses.has(id) && !activeTaskCancels.has(id) && t?.status !== "running") {
      tasks.delete(id);
    }
  }
}

function isValidTaskId(taskId) {
  return typeof taskId === "string" && /^[a-zA-Z0-9_-]{3,80}$/.test(taskId);
}

function saveTask(task) {
  tasks.set(task.id, task);
  pruneTaskCache();
  atomicWriteJsonWithRetry(path.join(TASKS_DIR, `${task.id}.json`), task, 0o600);
}

function reconcileTaskIfDead(task) {
  if (!task || task.status !== "running") return task;
  if (taskProcesses.has(task.id) || activeTaskCancels.has(task.id)) return task;
  const file = path.join(TASKS_DIR, `${task.id}.json`);
  try {
    if (fs.existsSync(file)) {
      const disk = JSON.parse(fs.readFileSync(file, "utf8"));
      if (disk && disk.status !== "running") {
        tasks.set(task.id, disk);
        return disk;
      }
      if (disk) task = disk;
    }
  } catch {}
  if (task.pid && isPidAlive(task.pid)) return task;
  task.status = "orphaned";
  task.finishedAt = task.finishedAt || new Date().toISOString();
  try {
    saveTask(task);
  } catch {}
  return task;
}

function loadTask(taskId) {
  if (!isValidTaskId(taskId)) return null;
  if (tasks.has(taskId) && (taskProcesses.has(taskId) || activeTaskCancels.has(taskId))) {
    return reconcileTaskIfDead(tasks.get(taskId));
  }
  const file = path.join(TASKS_DIR, `${taskId}.json`);
  if (fs.existsSync(file)) {
    try {
      const t = JSON.parse(fs.readFileSync(file, "utf8"));
      tasks.set(taskId, t);
      pruneTaskCache();
      return reconcileTaskIfDead(t);
    } catch {
      return null;
    }
  }
  if (tasks.has(taskId)) return reconcileTaskIfDead(tasks.get(taskId));
  return null;
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function killProcessTree(pid, child = null) {
  let killed = false;
  if (pid && process.platform === "win32") {
    try {
      await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 10000 });
      killed = true;
    } catch {
      // Fallback below if process already exited or taskkill failed
    }
  }
  if (!killed && pid && process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
      killed = true;
    } catch {}
  }
  if (!killed && child) {
    try {
      killed = child.kill("SIGKILL");
    } catch {}
  } else if (!killed && pid && process.platform !== "win32") {
    try {
      process.kill(pid, "SIGKILL");
      killed = true;
    } catch {}
  }
  return killed;
}

function resolveWindowsSpawn(exe, args = []) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(String(exe || ""))) {
    const psScript = "$a = @(); if ($env:HUB_SPAWN_ARGS_JSON) { $a = @(ConvertFrom-Json $env:HUB_SPAWN_ARGS_JSON) }; & $env:HUB_SPAWN_BIN @a; exit $LASTEXITCODE";
    return {
      exe: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(psScript, "utf16le").toString("base64")],
      extraEnv: {
        HUB_SPAWN_BIN: String(exe),
        HUB_SPAWN_ARGS_JSON: JSON.stringify(args || [])
      }
    };
  }
  return { exe, args, extraEnv: null };
}

function supportsWindowsSandbox() {
  if (process.platform !== "win32") return true;
  const parts = os.release().split(".").map((n) => parseInt(n, 10) || 0);
  // Antigravity --mode auto sandboxing requires Windows 11 24H2 (build 26100+)
  return (parts[0] || 0) > 10 || (parts[2] || 0) >= 26100;
}

function resolveAgyEffort(model, requestedEffort) {
  const m = String(model || "").trim().match(/-(low|medium|high|xhigh|max)$/i);
  if (m) {
    const baked = m[1].toLowerCase();
    const req = requestedEffort ? String(requestedEffort).toLowerCase() : null;
    return {
      passEffort: false,
      effectiveEffort: baked,
      note: req && req !== baked
        ? `Omitted --effort=${req} because model "${model}" already embeds effort "${baked}".`
        : null
    };
  }
  return {
    passEffort: true,
    effectiveEffort: requestedEffort || "medium",
    note: null
  };
}

function readFreshConfigSafe() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
    }
  } catch {}
  return config;
}

let FRESH_PATH_CACHE = { lastSuccessAt: 0, lastAttemptAt: 0, dirs: [], refreshing: false, pendingPromise: null };
const FRESH_PATH_TTL_MS = 30 * 60 * 1000;
const FRESH_PATH_FAIL_RETRY_MS = 30 * 1000;
const FRESH_PATH_MISS_REFRESH_MS = 15 * 1000;

function clearExecutableNegativeCache() {
  if (typeof EXEC_RESOLVE_CACHE === "undefined") return;
  for (const [k, v] of EXEC_RESOLVE_CACHE.entries()) {
    if (v && v.value === null) EXEC_RESOLVE_CACHE.delete(k);
  }
}

function refreshFreshPathDirsAsync({ force = false } = {}) {
  if (process.platform !== "win32") return Promise.resolve([]);
  if (FRESH_PATH_CACHE.pendingPromise) return FRESH_PATH_CACHE.pendingPromise;
  const now = Date.now();
  if (!force) {
    if (FRESH_PATH_CACHE.lastSuccessAt > 0 && (now - FRESH_PATH_CACHE.lastSuccessAt) < FRESH_PATH_TTL_MS) {
      return Promise.resolve(FRESH_PATH_CACHE.dirs);
    }
    if (FRESH_PATH_CACHE.lastAttemptAt > 0 && (now - FRESH_PATH_CACHE.lastAttemptAt) < FRESH_PATH_FAIL_RETRY_MS) {
      return Promise.resolve(FRESH_PATH_CACHE.dirs);
    }
  }
  FRESH_PATH_CACHE.refreshing = true;
  FRESH_PATH_CACHE.lastAttemptAt = now;
  const ps = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Environment]::GetEnvironmentVariable('Path','User'); [Environment]::GetEnvironmentVariable('Path','Machine')";
  const p = new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 6000 }, (err, stdout) => {
      FRESH_PATH_CACHE.refreshing = false;
      FRESH_PATH_CACHE.pendingPromise = null;
      if (err) {
        // Keep last valid dirs and do NOT update lastSuccessAt so short retry backoff applies
        return resolve(FRESH_PATH_CACHE.dirs);
      }
      const dirs = [];
      for (const line of String(stdout || "").split(/\r?\n/)) {
        for (const raw of line.split(";")) {
          const expanded = raw.trim().replace(/%([^%]+)%/g, (_, v) => process.env[v] ?? `%${v}%`);
          if (expanded && !expanded.includes("%")) dirs.push(expanded);
        }
      }
      const unique = [...new Set(dirs)];
      if (unique.length > 0) {
        FRESH_PATH_CACHE.dirs = unique;
        FRESH_PATH_CACHE.lastSuccessAt = Date.now();
        clearExecutableNegativeCache();
      }
      resolve(FRESH_PATH_CACHE.dirs);
    });
  });
  FRESH_PATH_CACHE.pendingPromise = p;
  return p;
}

if (process.platform === "win32") {
  setTimeout(() => {
    if (!FRESH_PATH_CACHE.lastSuccessAt && !FRESH_PATH_CACHE.pendingPromise) {
      refreshFreshPathDirsAsync();
    }
  }, 500).unref?.();
}

function getFreshPathDirs() {
  if (process.platform !== "win32") return [];
  const now = Date.now();
  const stale = FRESH_PATH_CACHE.lastSuccessAt === 0 || (now - FRESH_PATH_CACHE.lastSuccessAt) >= FRESH_PATH_TTL_MS;
  const retryDue = (now - FRESH_PATH_CACHE.lastAttemptAt) >= FRESH_PATH_FAIL_RETRY_MS;
  if (stale && retryDue) {
    refreshFreshPathDirsAsync();
  }
  return FRESH_PATH_CACHE.dirs;
}

async function waitFreshPathReady(maxWaitMs = 1500) {
  if (process.platform !== "win32") return [];
  if (FRESH_PATH_CACHE.lastSuccessAt > 0) return FRESH_PATH_CACHE.dirs;
  const p = FRESH_PATH_CACHE.pendingPromise || refreshFreshPathDirsAsync();
  await Promise.race([
    p,
    new Promise((r) => { const t = setTimeout(r, Math.max(50, maxWaitMs)); t.unref?.(); })
  ]);
  return FRESH_PATH_CACHE.dirs;
}

function mergeFreshPath(envPath = "") {
  const cur = String(envPath || "").split(path.delimiter).filter(Boolean);
  const curLower = new Set(cur.map((d) => d.toLowerCase()));
  const extra = getFreshPathDirs().filter((d) => !curLower.has(d.toLowerCase()));
  return extra.length ? [...cur, ...extra].join(path.delimiter) : envPath;
}

// Resolve patterns like C:\...\bin\*\codex.exe (single '*' segment), picking the newest match
function resolveGlobCandidate(patterns) {
  for (const pattern of patterns) {
    const parts = pattern.split(/[\\/]/);
    const starIdx = parts.indexOf("*");
    if (starIdx < 0) {
      if (fs.existsSync(pattern)) return pattern;
      continue;
    }
    const base = parts.slice(0, starIdx).join(path.sep);
    const rest = parts.slice(starIdx + 1).join(path.sep);
    try {
      const hits = fs.readdirSync(base, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => path.join(base, d.name, rest))
        .filter((p) => fs.existsSync(p))
        .map((p) => ({ p, m: fs.statSync(p).mtimeMs }))
        .sort((a, b) => b.m - a.m);
      if (hits.length) return hits[0].p;
    } catch {}
  }
  return null;
}

const EXEC_RESOLVE_CACHE = new Map();
function resolveExecutablePath(cmdOrPath) {
  const key = String(cmdOrPath || "").trim().toLowerCase();
  const hit = EXEC_RESOLVE_CACHE.get(key);
  if (hit && Date.now() - hit.at < 60000 && (hit.value === null || fs.existsSync(hit.value))) return hit.value;
  const value = resolveExecutablePathUncached(cmdOrPath);
  if (value === null && process.platform === "win32") {
    if (Date.now() - FRESH_PATH_CACHE.lastAttemptAt >= FRESH_PATH_MISS_REFRESH_MS) {
      refreshFreshPathDirsAsync({ force: true });
    }
  }
  EXEC_RESOLVE_CACHE.set(key, { at: Date.now(), value });
  return value;
}

function resolveExecutablePathUncached(cmdOrPath) {
  const raw = String(cmdOrPath || "").trim();
  if (!raw) return null;
  if (/[\\/]/.test(raw)) {
    const abs = path.resolve(raw);
    return fs.existsSync(abs) ? abs : null;
  }
  try {
    const locator = process.platform === "win32" ? "where.exe" : "which";
    const res = spawnSync(locator, [raw], { windowsHide: true, encoding: "utf8", timeout: 3000 });
    if (res.status === 0 && res.stdout) {
      const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const runnable = process.platform === "win32"
        ? lines.filter((p) => /\.(exe|cmd|bat|com)$/i.test(p))
        : lines;
      const found = runnable.find((p) => fs.existsSync(p));
      if (found) return found;
    }
  } catch {}
  // Fallback: daemon PATH may be stale (started before the user installed the CLI)
  if (process.platform === "win32") {
    const exts = /\.[a-z0-9]+$/i.test(raw) ? [""] : [".exe", ".cmd", ".bat", ".com"];
    for (const dir of getFreshPathDirs()) {
      for (const ext of exts) {
        const candidate = path.join(dir, raw + ext);
        if (/\.(exe|cmd|bat|com)$/i.test(candidate) && fs.existsSync(candidate)) return candidate;
      }
    }
  } else {
    const posixDirs = [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      path.join(USER_HOME, ".local", "bin"),
      path.join(USER_HOME, ".npm-global", "bin"),
      path.join(USER_HOME, ".bun", "bin")
    ];
    for (const dir of posixDirs) {
      const candidate = path.join(dir, raw);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function resolveCmdShimTarget(resolvedBin, knownRelJsPaths = []) {
  if (!resolvedBin) return null;
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(resolvedBin)) {
    const binDir = path.dirname(resolvedBin);
    for (const rel of knownRelJsPaths) {
      const candidate = path.resolve(binDir, rel);
      if (fs.existsSync(candidate)) {
        return { exe: process.execPath, argsPrefix: [candidate], unwrapped: "node-known" };
      }
    }
    try {
      const st = fs.statSync(resolvedBin);
      if (st.size <= 4096) {
        const text = fs.readFileSync(resolvedBin, "utf8");
        const exeMatch = text.match(/^\s*["']?%dp0%[\\/]([^"'\r\n]+?\.(?:exe|com))["']?\s+%\*\s*$/im);
        if (exeMatch) {
          const exePath = path.resolve(binDir, exeMatch[1]);
          if (fs.existsSync(exePath)) {
            return { exe: exePath, argsPrefix: [], unwrapped: "exe-shim" };
          }
        }
        const jsMatch = text.match(/["']?%_prog%["']?\s+["']?%dp0%[\\/]([^"'\r\n]+?)["']?\s+%\*\s*$/im);
        if (jsMatch) {
          const jsPath = path.resolve(binDir, jsMatch[1]);
          if (fs.existsSync(jsPath) && fs.statSync(jsPath).isFile()) {
            return { exe: process.execPath, argsPrefix: [jsPath], unwrapped: "node-shim" };
          }
        }
        // DeepSeek Harness (dsh) launcher: Electron-as-node + bundled cli.js
        if (/DeepSeek Harness\.exe/i.test(text) && /dsh-desktop-host/i.test(text)) {
          const hostExe = path.resolve(binDir, "..", "..", "..", "..", "DeepSeek Harness.exe");
          const rel = ["dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"];
          const entryCandidates = [
            path.resolve(binDir, "..", "..", "..", "app.asar", ...rel),
            path.resolve(binDir, "..", "..", "..", "app.asar.unpacked", ...rel),
            path.resolve(binDir, "..", "..", "..", "app", ...rel)
          ];
          const entry = entryCandidates.find((p) => fs.existsSync(p)) || entryCandidates[0];
          if (fs.existsSync(hostExe)) {
            return { exe: hostExe, argsPrefix: ["--expose-internals", entry], env: { ELECTRON_RUN_AS_NODE: "1" }, unwrapped: "dsh-electron" };
          }
        }
      }
    } catch {}
  }
  return { exe: resolvedBin, argsPrefix: [], unwrapped: "direct" };
}

function detectGeminiCliAuth(cfg = config) {
  const rawMode = String(cfg.geminiCliAuthMode || process.env.GEMINI_CLI_AUTH_MODE || "auto").trim().toLowerCase();
  const mode = ["auto", "oauth", "api_key"].includes(rawMode) ? rawMode : "auto";
  const oauthCredsPath = USER_HOME ? path.join(USER_HOME, ".gemini", "oauth_creds.json") : "";
  const settingsPath = USER_HOME ? path.join(USER_HOME, ".gemini", "settings.json") : "";
  const hasOauthCreds = Boolean(oauthCredsPath) && fs.existsSync(oauthCredsPath);
  let selectedType = "";
  try {
    if (settingsPath && fs.existsSync(settingsPath)) {
      const s = JSON.parse(fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, ""));
      selectedType = String(s?.security?.auth?.selectedType || "").trim().toLowerCase();
    }
  } catch {}
  const explicitCliKey = String(cfg.geminiCliApiKey || process.env.GEMINI_CLI_API_KEY || "").trim();
  const fallbackKey = String(cfg.geminiApiKey || process.env.GEMINI_API_KEY || "").trim();
  const apiKey = explicitCliKey || fallbackKey;

  if (mode === "oauth") {
    return { ok: true, authMode: "oauth", apiKey: "", hasOauthCreds, selectedType };
  }
  if (mode === "api_key") {
    if (!apiKey) {
      return {
        ok: false,
        authMode: "api_key",
        error: "geminiCliAuthMode is 'api_key' but GEMINI_CLI_API_KEY / GEMINI_API_KEY is not configured in config.json or environment variables."
      };
    }
    return { ok: true, authMode: "api_key", apiKey, hasOauthCreds, selectedType };
  }
  if (selectedType === "oauth-personal" || (hasOauthCreds && !explicitCliKey && selectedType !== "gemini-api-key")) {
    return { ok: true, authMode: "oauth", apiKey: "", hasOauthCreds, selectedType };
  }
  if (apiKey) {
    return { ok: true, authMode: "api_key", apiKey, hasOauthCreds, selectedType };
  }
  if (hasOauthCreds) {
    return { ok: true, authMode: "oauth", apiKey: "", hasOauthCreds, selectedType };
  }
  return {
    ok: false,
    authMode: "none",
    error: "Gemini CLI has neither Google OAuth credentials (~/.gemini/oauth_creds.json) nor GEMINI_CLI_API_KEY / GEMINI_API_KEY configured. Either run 'gemini' once in a terminal to sign in with Google OAuth (free high quota), or configure geminiCliApiKey / GEMINI_API_KEY."
  };
}

const BUILTIN_AGENT_PRESETS = {
  agy: {
    label: "Antigravity CLI",
    description: "Google Antigravity local CLI agent (agy.exe) for complex coding, GUI & multi-step workflows.",
    commandCandidates: [path.join(LOCAL_APPDATA, "agy", "bin", "agy.exe"), "agy.exe", "agy"],
    builtinRunner: "agy",
    defaultEnabledLegacy: true,
    timeoutSec: 600
  },
  gemini: {
    label: "Gemini CLI",
    description: "Official @google/gemini-cli for repo inspection, docs, scripts & coding (supports Google OAuth or API key).",
    commandCandidates: ["gemini.cmd", "gemini"],
    builtinRunner: "gemini",
    defaultEnabledLegacy: true,
    timeoutSec: 180
  },
  claude: {
    label: "Claude Code CLI",
    description: "Anthropic Claude Code CLI (claude -p) for autonomous multi-file coding, debugging & refactoring.",
    commandCandidates: ["claude.cmd", "claude.exe", "claude"],
    args: ["-p", "{{prompt}}", "--output-format", "text", "--dangerously-skip-permissions", "--no-session-persistence"],
    modelFlag: "--model",
    timeoutSec: 300
  },
  codex: {
    label: "OpenAI Codex CLI",
    description: "OpenAI Codex CLI (codex exec) for autonomous coding and repository tasks.",
    commandCandidates: ["codex.cmd", "codex.exe", "codex"],
    globCandidates: [path.join(LOCAL_APPDATA, "OpenAI", "Codex", "bin", "*", "codex.exe")],
    args: ["exec", "--skip-git-repo-check", "{{prompt}}"],
    modelFlag: "--model",
    timeoutSec: 300
  },
  cline: {
    label: "Cline CLI",
    description: "Cline terminal coding agent (cline -y) for automated code edits and checks.",
    commandCandidates: ["cline-cli.exe", "cline.cmd", "cline"],
    args: ["-y", "{{prompt}}"],
    modelFlag: "--model",
    timeoutSec: 300
  },
  opencode: {
    label: "OpenCode CLI",
    description: "OpenCode CLI (opencode run) for multi-provider autonomous coding.",
    commandCandidates: ["opencode.cmd", "opencode.exe", "opencode"],
    args: ["run", "{{prompt}}"],
    modelFlag: "--model",
    timeoutSec: 300
  },
  aider: {
    label: "Aider CLI",
    description: "Aider git-aware coding CLI (aider --yes-always --message) for targeted code changes.",
    commandCandidates: ["aider.exe", "aider"],
    args: ["--yes-always", "--no-auto-commits", "--message", "{{prompt}}"],
    modelFlag: "--model",
    timeoutSec: 300
  },
  dsh: {
    label: "DSH Headless CLI",
    description: "DeepSeek Harness headless CLI (dsh headless) for local autonomous tasks.",
    commandCandidates: ["dsh.cmd", "dsh.exe", "dsh"],
    args: ["headless", "{{prompt}}"],
    modelFlag: "",
    timeoutSec: 300
  }
};

function buildAgentRegistry() {
  const liveCfg = readFreshConfigSafe();
  const userAgents = (liveCfg.agents && typeof liveCfg.agents === "object" && !Array.isArray(liveCfg.agents))
    ? liveCfg.agents
    : {};
  // Presence of an 'agents' key (even {}) means the user manages agents explicitly; only legacy configs without the key keep agy/gemini enabled
  const hasExplicitAgentsBlock = Object.prototype.hasOwnProperty.call(liveCfg || {}, "agents");
  const entries = {};

  for (const [id, preset] of Object.entries(BUILTIN_AGENT_PRESETS)) {
    const ov = (userAgents[id] && typeof userAgents[id] === "object") ? userAgents[id] : {};
    const legacyPath = id === "agy"
      ? (liveCfg.agyPath || AGY_BIN)
      : (id === "gemini" ? (liveCfg.geminiCliPath || GEMINI_CLI_BIN) : "");
    const configuredCmd = String(ov.command || legacyPath || "").trim();
    const candidates = configuredCmd
      ? [configuredCmd, ...preset.commandCandidates.filter((c) => c !== configuredCmd)]
      : preset.commandCandidates;
    let resolvedCommand = null;
    for (const c of candidates) {
      const hit = resolveExecutablePath(c);
      if (hit) {
        resolvedCommand = hit;
        break;
      }
    }
    if (!resolvedCommand && Array.isArray(preset.globCandidates)) {
      resolvedCommand = resolveGlobCandidate(preset.globCandidates);
    }
    const enabled = typeof ov.enabled === "boolean"
      ? ov.enabled
      : (!hasExplicitAgentsBlock && Boolean(preset.defaultEnabledLegacy));
    const defaultModel = String(
      ov.defaultModel ??
      (id === "agy" ? (liveCfg.agyStandardModel || "") : id === "gemini" ? (liveCfg.geminiCliDefaultModel || "") : "")
    ).trim();
    entries[id] = {
      id,
      custom: false,
      enabled,
      installed: Boolean(resolvedCommand),
      label: String(ov.label || preset.label),
      description: String(ov.description || preset.description),
      command: configuredCmd || preset.commandCandidates[0],
      resolvedCommand,
      builtinRunner: Array.isArray(ov.args) ? null : (preset.builtinRunner || null),
      args: Array.isArray(ov.args) ? ov.args.map(String) : (preset.args ? [...preset.args] : []),
      modelFlag: typeof ov.modelFlag === "string" ? ov.modelFlag : (preset.modelFlag || ""),
      defaultModel,
      extraArgs: Array.isArray(ov.extraArgs) ? ov.extraArgs.map(String) : [],
      allowExtraArgs: Boolean(ov.allowExtraArgs),
      env: (ov.env && typeof ov.env === "object") ? ov.env : {},
      stripEnv: Array.isArray(ov.stripEnv) ? ov.stripEnv.map(String) : [],
      injectProxy: ov.injectProxy !== false,
      timeoutSec: Number(ov.timeoutSec) > 0 ? Number(ov.timeoutSec) : (preset.timeoutSec || 300)
    };
  }

  for (const [id, rawOv] of Object.entries(userAgents)) {
    if (entries[id] || !rawOv || typeof rawOv !== "object") continue;
    const safeId = String(id).trim();
    if (!/^[a-zA-Z0-9._-]{1,40}$/.test(safeId)) continue;
    const configuredCmd = String(rawOv.command || "").trim();
    const resolvedCommand = configuredCmd ? resolveExecutablePath(configuredCmd) : null;
    entries[safeId] = {
      id: safeId,
      custom: true,
      enabled: rawOv.enabled !== false,
      installed: Boolean(resolvedCommand),
      label: String(rawOv.label || safeId),
      description: String(rawOv.description || "User-configured custom CLI agent."),
      command: configuredCmd,
      resolvedCommand,
      builtinRunner: null,
      args: Array.isArray(rawOv.args) ? rawOv.args.map(String) : ["{{prompt}}"],
      modelFlag: typeof rawOv.modelFlag === "string" ? rawOv.modelFlag : "",
      defaultModel: String(rawOv.defaultModel || "").trim(),
      extraArgs: Array.isArray(rawOv.extraArgs) ? rawOv.extraArgs.map(String) : [],
      allowExtraArgs: Boolean(rawOv.allowExtraArgs),
      env: (rawOv.env && typeof rawOv.env === "object") ? rawOv.env : {},
      stripEnv: Array.isArray(rawOv.stripEnv) ? rawOv.stripEnv.map(String) : [],
      injectProxy: rawOv.injectProxy !== false,
      timeoutSec: Number(rawOv.timeoutSec) > 0 ? Number(rawOv.timeoutSec) : 300
    };
  }

  return { liveCfg, entries };
}

function collectLocalSkills(liveCfg = config) {
  const home = USER_HOME;
  const dirs = new Set();
  const custom = Array.isArray(liveCfg.skillDirs) ? liveCfg.skillDirs : [];
  for (const d of custom) if (d) dirs.add(path.resolve(String(d)));
  if (home) {
    for (const rel of [
      [".agents", "skills"],
      [".claude", "skills"],
      [".codex", "skills"],
      [".dsh", "skills"],
      [".gemini", "skills"],
      [".gemini", "antigravity", "skills"]
    ]) dirs.add(path.join(home, ...rel));
    const pluginRoot = path.join(home, ".gemini", "config", "plugins");
    try {
      for (const p of fs.readdirSync(pluginRoot, { withFileTypes: true })) {
        if (p.isDirectory()) dirs.add(path.join(pluginRoot, p.name, "skills"));
      }
    } catch {}
  }
  const skills = [];
  const seen = new Set();
  for (const dir of dirs) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.name.startsWith(".") && (e.isDirectory() || e.isSymbolicLink())) {
        // Junctions/symlinks report isDirectory()=false on Windows; resolve via stat
      } else {
        continue;
      }
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        try { if (!fs.statSync(full).isDirectory()) continue; } catch { continue; }
      }
      const skillFile = path.join(full, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      try {
        if (fs.lstatSync(skillFile).isSymbolicLink()) continue;
        const realSkill = fs.realpathSync(skillFile);
        if (path.basename(realSkill).toLowerCase() !== "skill.md") continue;
        if (e.isSymbolicLink() && isSensitivePathSafe(realSkill)) continue;
      } catch {
        continue;
      }
      let name = e.name;
      let description = "";
      try {
        const head = fs.readFileSync(skillFile, "utf8").replace(/^\uFEFF/, "").slice(0, 4000);
        const fm = head.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
        if (fm) {
          const nm = fm[1].match(/^name:\s*(.+)$/m);
          if (nm) name = nm[1].trim().replace(/^["']|["']$/g, "");
          const lines = fm[1].split(/\r?\n/);
          const di = lines.findIndex((l) => /^description:/.test(l));
          if (di >= 0) {
            const buf = [lines[di].replace(/^description:\s*(>-?|\|-?)?\s*/, "")];
            for (let j = di + 1; j < lines.length && /^\s+/.test(lines[j]); j++) buf.push(lines[j].trim());
            description = buf.join(" ").replace(/\s+/g, " ").trim().replace(/^["']|["']$/g, "");
          }
        }
      } catch {}
      let key = skillFile.toLowerCase();
      try { key = fs.realpathSync(skillFile).toLowerCase(); } catch {}
      if (seen.has(key)) continue;
      seen.add(key);
      skills.push({ name, description: description.slice(0, 240), source: dir, path: skillFile });
    }
  }
  return skills;
}

function expandAgentArgs(templateArgs, { prompt, cwd, model, modelFlag, extraArgs = [] }) {
  let usedPrompt = false;
  let usedModel = false;
  const out = [];
  for (const rawItem of templateArgs) {
    const template = String(rawItem);
    const hasPrompt = template.includes("{{prompt}}");
    const hasModel = template.includes("{{model}}");
    if (hasPrompt) usedPrompt = true;
    if (hasModel) {
      usedModel = true;
      if (!model) continue;
    }
    const expanded = template.replace(/\{\{(prompt|cwd|model)\}\}/g, (_m, key) => {
      if (key === "prompt") return prompt;
      if (key === "cwd") return cwd;
      if (key === "model") return model;
      return _m;
    });
    out.push(expanded);
  }
  if (model && modelFlag && !usedModel) {
    out.push(modelFlag, model);
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    out.push(...extraArgs.map(String));
  }
  if (!usedPrompt) {
    out.push(prompt);
  }
  return out;
}

async function launchAntigravityTask({ prompt, workspaceDir, tier = "standard", model, mode, effort, fullPermissions = true, conversationId, timeoutSec = 600, liveCfg = readFreshConfigSafe(), agyBinOverride = "", envOverride = null }) {
  const resolvedDir = resolvePathSafe(workspaceDir || getEffectiveDefaultWorkspace());
  const tierModel = tier === "heavy" ? (liveCfg.agyHeavyModel || "") : (liveCfg.agyStandardModel || "");
  const resolvedModel = (model && model.trim()) || (tierModel && tierModel.trim()) || "";
  const sandboxOk = supportsWindowsSandbox();
  const reqMode = mode || (sandboxOk ? "auto" : "accept-edits");
  const effectiveMode = reqMode === "auto" && !sandboxOk ? "accept-edits" : reqMode;
  const modeNote = reqMode === "auto" && !sandboxOk
    ? "Auto-switched --mode auto to accept-edits because current Windows build (<26100) does not support Antigravity sandboxing."
    : null;
  const effortDecision = resolveAgyEffort(resolvedModel, effort);

  const agyBin = resolveExecutablePath(agyBinOverride || liveCfg.agyPath || AGY_BIN);
  if (!agyBin) {
    return { content: [{ type: "text", text: `agy.exe not found at ${agyBinOverride || liveCfg.agyPath || AGY_BIN}` }], isError: true };
  }

  const args = ["-p", prompt];
  if (resolvedModel) args.push("--model", resolvedModel);
  args.push("--mode", effectiveMode);
  if (effortDecision.passEffort && effortDecision.effectiveEffort) {
    args.push("--effort", effortDecision.effectiveEffort);
  }
  args.push("--output-format", "text", "--add-dir", resolvedDir);
  if (fullPermissions) args.push("--dangerously-skip-permissions");
  if (conversationId) args.push("--resume", conversationId);

  const proxy = await detectProxyUrl();
  const agyEnvOverride = envOverride || liveCfg.agents?.agy?.env || {};
  const extraEnv = {
    ...(proxy && !process.env.HTTPS_PROXY ? { HTTPS_PROXY: proxy } : {}),
    ...(proxy && !process.env.HTTP_PROXY ? { HTTP_PROXY: proxy } : {}),
    ...Object.fromEntries(Object.entries(agyEnvOverride).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))
  };

  const task = spawnAsyncJob({
    prefix: "agy",
    exe: agyBin,
    args,
    cwd: resolvedDir,
    label: `[${resolvedModel || "default"}] ${prompt.slice(0, 90)}`,
    env: extraEnv,
    timeoutMs: timeoutSec * 1000
  });
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        taskId: task.id,
        agent: "agy",
        status: "running",
        tier,
        model: resolvedModel || "(agy default)",
        mode: effectiveMode,
        effort: effortDecision.effectiveEffort,
        effortPassedAsFlag: effortDecision.passEffort,
        ...(modeNote ? { modeNote } : {}),
        ...(effortDecision.note ? { effortNote: effortDecision.note } : {}),
        timeoutSec,
        workspaceDir: resolvedDir,
        tip: "Call wait_task(taskId) or get_task_status(taskId) to inspect progress/output."
      }, null, 2)
    }]
  };
}

async function launchGeminiCliTask({ prompt, workspaceDir, model, timeoutSec = 180, liveCfg = readFreshConfigSafe(), binOverride = "", envOverride = null }) {
  const resolvedDir = resolvePathSafe(workspaceDir || getEffectiveDefaultWorkspace());
  const resolvedModel = (model && model.trim()) || (liveCfg.geminiCliDefaultModel && String(liveCfg.geminiCliDefaultModel).trim()) || "";
  const auth = detectGeminiCliAuth(liveCfg);
  if (!auth.ok) {
    return { content: [{ type: "text", text: auth.error }], isError: true };
  }

  const configuredBin = binOverride || liveCfg.geminiCliPath || GEMINI_CLI_BIN;
  const resolvedBin = resolveExecutablePath(configuredBin);
  if (!resolvedBin) {
    return {
      content: [{ type: "text", text: `Gemini CLI binary not found (${configuredBin}). Install with 'npm i -g @google/gemini-cli' or set geminiCliPath in config.json.` }],
      isError: true
    };
  }

  const target = resolveCmdShimTarget(resolvedBin, [
    path.join("..", "@google", "gemini-cli", "bundle", "gemini.js"),
    path.join("node_modules", "@google", "gemini-cli", "bundle", "gemini.js")
  ]);
  const cliArgs = ["--skip-trust", "-y"];
  if (resolvedModel) cliArgs.push("-m", resolvedModel);
  cliArgs.push("-p", prompt);

  const proxy = await detectProxyUrl();
  const childEnv = { ...process.env };
  if (proxy && !childEnv.HTTPS_PROXY) childEnv.HTTPS_PROXY = proxy;
  if (proxy && !childEnv.HTTP_PROXY) childEnv.HTTP_PROXY = proxy;
  for (const [k, v] of Object.entries(envOverride || liveCfg.agents?.gemini?.env || {})) {
    if (v !== undefined && v !== null) childEnv[k] = String(v);
  }
  { const pk = Object.keys(childEnv).find((k) => k.toLowerCase() === "path") || "PATH"; childEnv[pk] = mergeFreshPath(childEnv[pk] || ""); }
  if (auth.authMode === "oauth") {
    delete childEnv.GEMINI_API_KEY;
    delete childEnv.GEMINI_CLI_API_KEY;
  } else if (auth.apiKey) {
    childEnv.GEMINI_API_KEY = auth.apiKey;
  }

  const task = spawnAsyncJob({
    prefix: "gcli",
    exe: target.exe,
    args: [...target.argsPrefix, ...cliArgs],
    cwd: resolvedDir,
    label: `[gcli:${resolvedModel || "default"}] ${prompt.slice(0, 90)}`,
    shell: false,
    env: childEnv,
    replaceEnv: true,
    timeoutMs: timeoutSec * 1000
  });
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        taskId: task.id,
        agent: "gemini",
        status: "running",
        authMode: auth.authMode,
        model: resolvedModel || "(cli default)",
        ...(resolvedModel || auth.authMode === "oauth" ? {} : { modelTip: "Set geminiCliDefaultModel in config.json (e.g. 'gemini-3.5-flash-lite') if older gemini-cli defaults fail with 404." }),
        timeoutSec,
        unwrappedMode: target.unwrapped,
        useBundle: target.unwrapped.startsWith("node"),
        workspaceDir: resolvedDir
      }, null, 2)
    }]
  };
}

function buildCleanCocosEnv() {
  const env = { ...process.env };
  for (const k of [
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "ELECTRON_RUN_AS_NODE"
  ]) {
    delete env[k];
  }
  return env;
}

function appendTaskOutput(task, stream, chunkStr) {
  const maxChars = config.maxOutputChars || 32000;
  if (stream === "stdout") {
    task.stdoutTotalChars = (task.stdoutTotalChars || 0) + chunkStr.length;
    const next = (task.stdoutTail || "") + chunkStr;
    task.stdoutTail = next.length > maxChars ? next.slice(-maxChars) : next;
  } else {
    task.stderrTotalChars = (task.stderrTotalChars || 0) + chunkStr.length;
    const next = (task.stderrTail || "") + chunkStr;
    task.stderrTail = next.length > maxChars ? next.slice(-maxChars) : next;
  }
}

function reconcileOrphanedTasks() {
  let fixed = 0;
  try {
    for (const f of fs.readdirSync(TASKS_DIR)) {
      if (!f.endsWith(".json")) continue;
      const full = path.join(TASKS_DIR, f);
      try {
        const t = JSON.parse(fs.readFileSync(full, "utf8"));
        if (t && t.status === "running" && !taskProcesses.has(t.id) && !activeTaskCancels.has(t.id) && !isPidAlive(t.pid)) {
          t.status = "orphaned";
          t.finishedAt = t.finishedAt || new Date().toISOString();
          fs.writeFileSync(full, JSON.stringify(t, null, 2), "utf8");
          fixed++;
        }
      } catch {}
    }
  } catch {}
  return fixed;
}

function sliceIncremental(tail, totalChars, offset) {
  const str = tail || "";
  const total = typeof totalChars === "number" ? totalChars : str.length;
  const tailStart = Math.max(0, total - str.length);
  const reqOffset = Math.max(0, Number(offset) || 0);
  return {
    text: str.slice(Math.max(0, reqOffset - tailStart)),
    nextOffset: total,
    firstOffset: tailStart,
    droppedBeforeTail: reqOffset < tailStart
  };
}

function spawnAsyncJob({
  prefix,
  exe,
  args,
  cwd,
  label,
  shell = false,
  env,
  replaceEnv = false,
  timeoutMs = 0,
  allowStdin,
  onFinish
}) {
  const taskId = `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const callStore = mcpCallContext.getStore();
  const task = {
    id: taskId,
    status: "running",
    pid: null,
    cwd,
    label,
    requestedBy: callStore?.clientId || "local",
    requestedPrincipal: callStore?.principal || "local",
    requestedTool: callStore?.toolName || prefix,
    target: inferTaskTarget(prefix, label, exe),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    stdoutTail: "",
    stderrTail: "",
    stdoutTotalChars: 0,
    stderrTotalChars: 0
  };
  saveTask(task);
  emitLiveEvent("task_update", { taskId, status: "running", requestedBy: task.requestedBy, target: task.target, label });

  const effectiveAllowStdin = typeof allowStdin === "boolean" ? allowStdin : prefix === "sh";
  const resolvedSpawn = shell ? { exe, args, extraEnv: null } : resolveWindowsSpawn(exe, args);
  const baseEnv = replaceEnv ? (env || { ...process.env }) : (env ? { ...process.env, ...env } : process.env);
  const spawnEnv = resolvedSpawn.extraEnv ? { ...baseEnv, ...resolvedSpawn.extraEnv } : baseEnv;

  const child = spawn(resolvedSpawn.exe, resolvedSpawn.args, {
    cwd,
    shell,
    env: spawnEnv,
    windowsHide: true,
    stdio: [effectiveAllowStdin ? "pipe" : "ignore", "pipe", "pipe"]
  });
  if (child.stdin) {
    child.stdin.on("error", () => {});
  }

  task.pid = child.pid || null;
  taskProcesses.set(taskId, child);
  saveTask(task);

  let timeoutTimer = null;
  let finishNotified = false;
  const notifyFinish = () => {
    if (finishNotified) return;
    finishNotified = true;
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    taskProcesses.delete(taskId);
    activeTaskCancels.delete(taskId);
    emitLiveEvent("task_update", { taskId, status: task.status, exitCode: task.exitCode });
    if (typeof onFinish === "function") {
      try { onFinish(task); } catch {}
    }
  };

  let cancelRequested = false;
  activeTaskCancels.set(taskId, async () => {
    if (cancelRequested) return { requested: true, killed: false };
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return { requested: false, killed: false };
    cancelRequested = true;
    const sent = await killProcessTree(child.pid, child);
    if (!sent) cancelRequested = false;
    return { requested: sent, killed: sent };
  });

  if (timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      if (task.status !== "running") return;
      task.status = "timeout";
      task.timedOut = true;
      task.finishedAt = new Date().toISOString();
      appendTaskOutput(task, "stderr", `\n[Timed out after ${Math.round(timeoutMs / 1000)}s; terminating process tree]`);
      saveTask(task);
      killProcessTree(child.pid, child).finally(() => {
        notifyFinish();
      });
    }, timeoutMs);
    if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();
  }

  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    appendTaskOutput(task, "stdout", chunk);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    appendTaskOutput(task, "stderr", chunk);
  });
  child.on("error", (err) => {
    if (task.status === "running") {
      task.status = "failed";
      task.finishedAt = new Date().toISOString();
    }
    appendTaskOutput(task, "stderr", `\nSpawn error: ${err.message}`);
    saveTask(task);
    notifyFinish();
  });
  child.on("close", (code) => {
    if (task.exitCode === null) task.exitCode = code;
    if (task.status === "running") {
      task.status = cancelRequested ? "cancelled" : code === 0 ? "done" : "failed";
      task.finishedAt = new Date().toISOString();
    }
    saveTask(task);
    notifyFinish();
  });

  return task;
}

function resolveCocosBuildOutputDir(projectDir, cfgFile, platform) {
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8").replace(/^\uFEFF/, ""));
    const rawBuildPath = typeof cfg.buildPath === "string" && cfg.buildPath.trim()
      ? cfg.buildPath.trim()
      : path.join(projectDir, "build");
    let baseBuildDir;
    if (/^project:\/\//i.test(rawBuildPath)) {
      baseBuildDir = path.resolve(projectDir, rawBuildPath.replace(/^project:\/\//i, ""));
    } else if (path.isAbsolute(rawBuildPath)) {
      baseBuildDir = path.resolve(rawBuildPath);
    } else {
      baseBuildDir = path.resolve(projectDir, rawBuildPath);
    }
    const outputName = typeof cfg.outputName === "string" && cfg.outputName.trim()
      ? cfg.outputName.trim()
      : platform;
    return path.join(baseBuildDir, outputName);
  } catch {
    return path.join(projectDir, "build", platform);
  }
}

function snapshotDirMetrics(dirPath) {
  let fileCount = 0;
  let totalBytes = 0;
  let maxMtimeMs = 0;
  if (!dirPath || !fs.existsSync(dirPath)) {
    return { exists: false, fileCount: 0, totalBytes: 0, maxMtimeMs: 0 };
  }
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(full);
          fileCount += 1;
          totalBytes += st.size;
          if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
        } catch {}
      }
    }
  }
  return { exists: true, fileCount, totalBytes, maxMtimeMs };
}

async function runManagedSyncProcess({ exe, args, cwd, env, timeoutMs, maxOutputChars, maxStderrChars = 8000 }) {
  const resolved = resolveWindowsSpawn(exe, args);
  return await new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stdoutHead = "";
    let stdoutTotal = 0;
    let spillStream = null;
    let spillPath = null;
    let spillBytes = 0;
    let spillTruncated = false;
    let spillWriteError = null;
    const MAX_SPILL_BYTES = 50 * 1024 * 1024;
    const headBudget = Math.max(1000, Math.floor(maxOutputChars * 0.4));
    const tailBudget = Math.max(1000, maxOutputChars - headBudget);
    let stderr = "";
    let timer = null;

    const closeSpillStream = () => {
      if (!spillStream) return Promise.resolve();
      const s = spillStream;
      return new Promise((res) => {
        let done = false;
        const fin = () => { if (!done) { done = true; res(); } };
        const t = setTimeout(fin, 1500);
        if (typeof t.unref === "function") t.unref();
        s.once("finish", fin);
        s.once("error", fin);
        try { s.end(); } catch { fin(); }
      });
    };

    const finish = async (exitCode, spawnErr = null) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (spawnErr) {
        stderr = (stderr + `\nSpawn error: ${spawnErr.message}`).slice(-maxStderrChars);
      }
      if (timedOut) {
        stderr = (stderr + `\n[Timed out after ${Math.round(timeoutMs / 1000)}s; process tree terminated]`).slice(-maxStderrChars);
      }
      await closeSpillStream();
      let finalStdout = stdoutHead + stdout;
      if (stdoutTotal > maxOutputChars) {
        const omitted = stdoutTotal - stdoutHead.length - stdout.length;
        let spillNote = "";
        if (spillPath) {
          if (spillWriteError) {
            spillNote = `; spill write failed (${spillWriteError}) at ${spillPath}`;
          } else if (spillTruncated) {
            spillNote = `; partial spill (50MB cap) saved to ${spillPath}`;
          } else {
            spillNote = `; full output saved to ${spillPath}`;
          }
        }
        finalStdout = `${stdoutHead}\n... [${Math.max(0, omitted)} chars omitted from middle (total ${stdoutTotal})${spillNote}] ...\n${stdout}`;
      }
      const finalStderr = IS_WIN ? stripPowershellClixml(stderr) : stderr;
      resolve({
        exitCode: timedOut ? 124 : (exitCode ?? (spawnErr ? 1 : 0)),
        timedOut,
        ...(timedOut ? { cleanupConfirmed: Boolean(cleanupConfirmed) } : {}),
        isError: timedOut || Boolean(spawnErr) || (exitCode !== 0),
        stdout: finalStdout,
        stderr: finalStderr,
        ...(spillPath ? { spillPath, spillComplete: !spillTruncated && !spillWriteError } : {})
      });
    };

    const syncEnv = resolved.extraEnv ? { ...(env || process.env), ...resolved.extraEnv } : (env || process.env);
    const child = spawn(resolved.exe, resolved.args, {
      cwd,
      env: syncEnv,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let cleanupConfirmed = false;
    if (timeoutMs > 0) {
      timer = setTimeout(async () => {
        if (settled) return;
        timedOut = true;
        cleanupConfirmed = Boolean(await killProcessTree(child.pid, child));
        try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
        finish(124);
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    }

    child.stdout.setEncoding("utf8").on("data", (s) => {
      stdoutTotal += s.length;
      if (spillStream && !spillWriteError) {
        if (spillBytes < MAX_SPILL_BYTES) {
          spillStream.write(s);
          spillBytes += s.length;
        } else {
          spillTruncated = true;
        }
      }
      if (stdoutHead.length < headBudget) {
        const take = s.slice(0, headBudget - stdoutHead.length);
        stdoutHead += take;
        const rest = s.slice(take.length);
        if (rest) stdout += rest;
      } else {
        stdout += s;
      }
      if (stdoutHead.length + stdout.length > maxOutputChars) {
        if (!spillStream && !spillWriteError) {
          try {
            fs.mkdirSync(SPILL_DIR, { recursive: true });
            spillPath = path.join(SPILL_DIR, `spill_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.log`);
            spillStream = fs.createWriteStream(spillPath, { encoding: "utf8" });
            spillStream.on("error", (err) => {
              spillWriteError = err?.message || "write error";
            });
            spillStream.write(stdoutHead + stdout);
            spillBytes = stdoutHead.length + stdout.length;
          } catch (err) {
            spillWriteError = err?.message || "open error";
            spillStream = null;
            spillPath = null;
          }
        }
        stdout = stdout.slice(-tailBudget);
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > maxStderrChars) stderr = stderr.slice(-maxStderrChars);
    });
    child.on("error", (err) => finish(1, err));
    child.on("close", (code, signal) => {
      if (timedOut) return;
      if (signal) {
        finish(128, new Error(`Process terminated by signal ${signal}`));
      } else {
        finish(code === null || code === undefined ? 1 : code);
      }
    });
  });
}

async function waitForDirSettle(dirPath, { maxWaitMs = 15000, intervalMs = 1500, isAborted = () => false } = {}) {
  const started = Date.now();
  let prev = snapshotDirMetrics(dirPath);
  let stableRounds = 0;
  while (Date.now() - started < maxWaitMs) {
    if (isAborted()) {
      return { aborted: true, settled: false, exists: prev.exists, fileCount: prev.fileCount, totalBytes: prev.totalBytes, maxMtimeMs: prev.maxMtimeMs, elapsedMs: Date.now() - started };
    }
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, Math.max(100, maxWaitMs - (Date.now() - started)))));
    if (isAborted()) {
      return { aborted: true, settled: false, exists: prev.exists, fileCount: prev.fileCount, totalBytes: prev.totalBytes, maxMtimeMs: prev.maxMtimeMs, elapsedMs: Date.now() - started };
    }
    const cur = snapshotDirMetrics(dirPath);
    if (
      cur.exists &&
      cur.fileCount > 0 &&
      prev.exists &&
      cur.fileCount === prev.fileCount &&
      cur.totalBytes === prev.totalBytes &&
      cur.maxMtimeMs === prev.maxMtimeMs
    ) {
      stableRounds += 1;
      if (stableRounds >= 1) {
        return { settled: true, exists: true, fileCount: cur.fileCount, totalBytes: cur.totalBytes, maxMtimeMs: cur.maxMtimeMs, elapsedMs: Date.now() - started };
      }
    } else {
      stableRounds = 0;
    }
    prev = cur;
  }
  return { settled: false, exists: prev.exists, fileCount: prev.fileCount, totalBytes: prev.totalBytes, maxMtimeMs: prev.maxMtimeMs, elapsedMs: Date.now() - started };
}

function startCocosBuildJob({
  cocosExe,
  projectDir,
  cfgFile,
  platform,
  runPostbuild,
  pyExe,
  postScript,
  timeoutSec,
  finishGraceSec
}) {
  const taskId = `cocos_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const lockKey = (IS_WIN || process.platform === "darwin") ? projectDir.toLowerCase() : projectDir;
  const outputDir = resolveCocosBuildOutputDir(projectDir, cfgFile, platform);
  const callStore = mcpCallContext.getStore();
  const task = {
    id: taskId,
    status: "running",
    pid: null,
    cwd: projectDir,
    label: `cocos_build ${platform} (${path.basename(projectDir)})`,
    requestedBy: callStore?.clientId || "local",
    requestedPrincipal: callStore?.principal || "local",
    requestedTool: "cocos_build",
    target: "cocos",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    stdoutTail: "",
    stderrTail: "",
    stdoutTotalChars: 0,
    stderrTotalChars: 0
  };
  saveTask(task);
  emitLiveEvent("task_update", { taskId, status: "running", requestedBy: task.requestedBy, target: task.target, label: task.label });
  cocosProjectLocks.set(lockKey, { taskId, platform, startedAt: task.startedAt });

  let cancelled = false;
  let timedOut = false;
  let currentChild = null;
  let cancelWakeup = null;

  const releaseLockAndCleanup = () => {
    taskProcesses.delete(taskId);
    activeTaskCancels.delete(taskId);
    if (cocosProjectLocks.get(lockKey)?.taskId === taskId) {
      cocosProjectLocks.delete(lockKey);
    }
  };

  activeTaskCancels.set(taskId, async () => {
    if (cancelled) return { requested: true, killed: false };
    cancelled = true;
    const target = currentChild;
    if (target?.pid && target.exitCode === null && target.signalCode === null) {
      const sent = await killProcessTree(target.pid, target);
      if (!sent) cancelled = false;
      return { requested: sent, killed: sent };
    }
    if (typeof cancelWakeup === "function") cancelWakeup();
    return { requested: true, killed: false };
  });

  const cleanEnv = buildCleanCocosEnv();
  const argMode = String(config.cocosBuildArgMode || "configPath").toLowerCase();
  let buildArg = `configPath=${cfgFile.replace(/\\/g, "/")}`;
  if (argMode === "inline") {
    try {
      const cfgJson = JSON.parse(fs.readFileSync(cfgFile, "utf8").replace(/^\uFEFF/, ""));
      const nestedKeys = Object.entries(cfgJson).filter(([, v]) => v !== null && typeof v === "object").map(([k]) => k);
      if (nestedKeys.length > 0) {
        // Inline args cannot carry nested objects/arrays (e.g. packages.wechatgame.appid, bundleConfigs); keep configPath so nothing is lost
        appendTaskOutput(task, "stdout", `[cocos_build] inline mode skipped: config has nested keys (${nestedKeys.join(", ")}); using configPath to preserve them.\n`);
      } else {
        const parts = [];
        for (const [k, v] of Object.entries(cfgJson)) {
          if (v === null) continue;
          const sv = String(v);
          if (/[;=]/.test(sv) || /[;=\s]/.test(k)) continue;
          parts.push(`${k}=${sv}`);
        }
        if (!parts.some((p) => p.startsWith("platform="))) parts.unshift(`platform=${platform}`);
        buildArg = parts.join(";");
      }
    } catch (inlineErr) {
      appendTaskOutput(task, "stderr", `[cocos_build] inline arg mode failed (${inlineErr?.message || inlineErr}); falling back to configPath.\n`);
    }
  }
  const preBuildSnapshot = snapshotDirMetrics(outputDir);

  // Background managed lifecycle: Cocos -> grace reap if hung -> output settle -> serial postbuild
  (async () => {
    let totalTimer = null;
    try {
      const cocosRes = await new Promise((resolve) => {
        let resolved = false;
        let sawFinished = false;
        let sawBuildFailed = false;
        let reapedAfterFinish = false;
        let rawExitCode = null;
        let recentText = "";
        let lastOutputAt = Date.now();
        let graceTimer = null;
        let exitDrainTimer = null;

        const done = (result) => {
          if (resolved) return;
          resolved = true;
          if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
          if (exitDrainTimer) { clearTimeout(exitDrainTimer); exitDrainTimer = null; }
          cancelWakeup = null;
          resolve(result);
        };

        const resolvedCocos = resolveWindowsSpawn(cocosExe, ["--project", projectDir, "--build", buildArg]);
        const cocosEnv = resolvedCocos.extraEnv ? { ...cleanEnv, ...resolvedCocos.extraEnv } : cleanEnv;
        const child = spawn(resolvedCocos.exe, resolvedCocos.args, {
          cwd: projectDir,
          env: cocosEnv,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"]
        });
        currentChild = child;
        task.pid = child.pid || null;
        taskProcesses.set(taskId, child);
        saveTask(task);

        cancelWakeup = () => done({ cancelled: true, rawExitCode, sawFinished, sawBuildFailed, reapedAfterFinish });

        totalTimer = setTimeout(async () => {
          if (resolved || cancelled) return;
          timedOut = true;
          appendTaskOutput(task, "stderr", `\n[cocos_build] Timed out after ${timeoutSec}s; terminating process tree (pid=${child.pid})...\n`);
          await killProcessTree(child.pid, child);
          try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
          done({ timedOut: true, rawExitCode, sawFinished, sawBuildFailed, reapedAfterFinish });
        }, timeoutSec * 1000);
        if (typeof totalTimer.unref === "function") totalTimer.unref();

        const inspectChunk = (str) => {
          lastOutputAt = Date.now();
          recentText = (recentText + str).slice(-4000);
          if (/\bbuild failed\b|build task\s*\([^)]*\)\s*failed/i.test(recentText)) {
            sawBuildFailed = true;
          }
          if (!sawFinished && /build Task\s*\([^)]*\)\s*Finished in\b/i.test(recentText)) {
            sawFinished = true;
            if (!sawBuildFailed && !graceTimer && !resolved && !cancelled && !timedOut) {
              graceTimer = setTimeout(async () => {
                graceTimer = null;
                if (resolved || cancelled || timedOut) return;
                reapedAfterFinish = true;
                appendTaskOutput(
                  task,
                  "stdout",
                  `\n[cocos_build] Detected "Finished in" but Cocos process remained alive for ${finishGraceSec}s; reaping process tree (pid=${child.pid})...\n`
                );
                await killProcessTree(child.pid, child);
                setTimeout(() => {
                  if (!resolved) {
                    try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
                    done({ rawExitCode: rawExitCode ?? 0, sawFinished, sawBuildFailed, reapedAfterFinish });
                  }
                }, 3000).unref?.();
              }, finishGraceSec * 1000);
              if (typeof graceTimer.unref === "function") graceTimer.unref();
            }
          }
        };

        // Guard against GUI launcher exiting early while builder child still writes output:
        // only drain/reap pipes once Finished in was observed (3s quiet) OR output goes completely quiet for 20s.
        const scheduleExitDrain = () => {
          if (resolved || exitDrainTimer) return;
          const quietLimitMs = sawFinished ? 3000 : 20000;
          const elapsedQuiet = Date.now() - lastOutputAt;
          const waitMs = Math.max(500, quietLimitMs - elapsedQuiet);
          exitDrainTimer = setTimeout(async () => {
            exitDrainTimer = null;
            if (resolved) return;
            const curLimit = sawFinished ? 3000 : 20000;
            if (Date.now() - lastOutputAt < curLimit) {
              scheduleExitDrain();
              return;
            }
            appendTaskOutput(
              task,
              "stdout",
              `\n[cocos_build] Main process exited (code=${rawExitCode}) and child pipes stayed idle for ${Math.round(curLimit / 1000)}s; closing pipes...\n`
            );
            await killProcessTree(child.pid, child);
            try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
            done({ rawExitCode, sawFinished, sawBuildFailed, reapedAfterFinish });
          }, waitMs);
          if (typeof exitDrainTimer.unref === "function") exitDrainTimer.unref();
        };

        child.stdout.setEncoding("utf8").on("data", (s) => {
          appendTaskOutput(task, "stdout", s);
          inspectChunk(s);
        });
        child.stderr.setEncoding("utf8").on("data", (s) => {
          appendTaskOutput(task, "stderr", s);
          inspectChunk(s);
        });
        child.on("error", (err) => {
          appendTaskOutput(task, "stderr", `\n[cocos_build] Spawn error: ${err.message}\n`);
          done({ spawnError: err.message, rawExitCode: 1, sawFinished, sawBuildFailed, reapedAfterFinish });
        });
        child.on("exit", (code) => {
          rawExitCode = code;
          scheduleExitDrain();
        });
        child.on("close", (code) => {
          if (rawExitCode === null) rawExitCode = code;
          done({ rawExitCode, sawFinished, sawBuildFailed, reapedAfterFinish });
        });
      });

      if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
      if (cancelled || task.status === "cancelled") {
        return;
      }
      if (timedOut || cocosRes.timedOut) {
        task.status = "timeout";
        task.timedOut = true;
        task.exitCode = cocosRes.rawExitCode ?? 1;
        task.finishedAt = new Date().toISOString();
        saveTask(task);
        return;
      }

      const buildOk = !cocosRes.spawnError && !cocosRes.sawBuildFailed && (
        (cocosRes.reapedAfterFinish && cocosRes.sawFinished) ||
        cocosRes.rawExitCode === 0 ||
        cocosRes.rawExitCode === 36
      );

      appendTaskOutput(
        task,
        "stdout",
        `\n[cocos_build] CocosCreator finished: exitCode=${cocosRes.rawExitCode}, sawFinished=${cocosRes.sawFinished}, reapedAfterFinish=${cocosRes.reapedAfterFinish}, buildOk=${buildOk}\n`
      );

      if (!buildOk) {
        task.status = "failed";
        task.exitCode = cocosRes.rawExitCode ?? 1;
        task.finishedAt = new Date().toISOString();
        saveTask(task);
        return;
      }

      // Wait for build output files to finish flushing to disk before postbuild
      const settle = await waitForDirSettle(outputDir, {
        maxWaitMs: 15000,
        intervalMs: 1500,
        isAborted: () => cancelled || task.status === "cancelled"
      });
      if (cancelled || task.status === "cancelled" || settle.aborted) {
        return;
      }
      if (settle.exists) {
        const mb = (settle.totalBytes / (1024 * 1024)).toFixed(2);
        appendTaskOutput(
          task,
          "stdout",
          `[cocos_build] Output ${settle.settled ? "settled" : "check timed out"} (${settle.fileCount} files, ${mb} MB, ${settle.elapsedMs}ms) at ${outputDir}\n`
        );
      }

      const outputChanged = settle.exists && settle.fileCount > 0 && (
        !preBuildSnapshot.exists ||
        settle.fileCount !== preBuildSnapshot.fileCount ||
        settle.totalBytes !== preBuildSnapshot.totalBytes ||
        settle.maxMtimeMs > preBuildSnapshot.maxMtimeMs
      );
      if (!settle.exists || settle.fileCount === 0 || (!cocosRes.sawFinished && !outputChanged)) {
        appendTaskOutput(
          task,
          "stderr",
          `\n[cocos_build] Artifact verification failed: code=${cocosRes.rawExitCode}, sawFinished=${cocosRes.sawFinished}, outputExists=${settle.exists}, fileCount=${settle.fileCount} at ${outputDir}.\n`
        );
        task.status = "failed";
        task.exitCode = 1;
        task.finishedAt = new Date().toISOString();
        saveTask(task);
        return;
      }

      // Serial postbuild_wechat.py strictly AFTER Cocos exits and output settles
      if (platform === "wechatgame" && runPostbuild && !fs.existsSync(postScript)) {
        appendTaskOutput(task, "stdout", `[cocos_build] Note: postbuild script not found at ${postScript}; skipping postbuild.\n`);
      }
      if (platform === "wechatgame" && runPostbuild && fs.existsSync(postScript)) {
        appendTaskOutput(task, "stdout", `[cocos_build] Running postbuild: ${pyExe} ${postScript}\n`);
        saveTask(task);

        const postRes = await new Promise((resolve) => {
          let postDone = false;
          let postTimer = null;
          const finishPost = (r) => {
            if (postDone) return;
            postDone = true;
            if (postTimer) { clearTimeout(postTimer); postTimer = null; }
            cancelWakeup = null;
            resolve(r);
          };

          const resolvedPy = resolveWindowsSpawn(pyExe, [postScript]);
          const postEnv = { ...cleanEnv, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", ...(resolvedPy.extraEnv || {}) };
          const postChild = spawn(resolvedPy.exe, resolvedPy.args, {
            cwd: projectDir,
            env: postEnv,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
          });
          currentChild = postChild;
          task.pid = postChild.pid || task.pid;
          taskProcesses.set(taskId, postChild);
          saveTask(task);

          cancelWakeup = () => finishPost({ cancelled: true, code: 1 });

          postTimer = setTimeout(async () => {
            if (postDone || cancelled) return;
            appendTaskOutput(task, "stderr", `\n[cocos_build] postbuild timed out after 120s; terminating...\n`);
            await killProcessTree(postChild.pid, postChild);
            finishPost({ timedOut: true, code: 1 });
          }, 120000);
          if (typeof postTimer.unref === "function") postTimer.unref();

          postChild.stdout.setEncoding("utf8").on("data", (chunk) => appendTaskOutput(task, "stdout", chunk));
          postChild.stderr.setEncoding("utf8").on("data", (chunk) => appendTaskOutput(task, "stderr", chunk));
          postChild.on("error", (err) => {
            appendTaskOutput(task, "stderr", `\n[cocos_build] postbuild spawn error: ${err.message}\n`);
            finishPost({ code: 1 });
          });
          postChild.on("close", (code) => {
            finishPost({ code: code ?? 1 });
          });
        });

        if (cancelled || task.status === "cancelled" || postRes.cancelled) {
          return;
        }
        if (postRes.timedOut) {
          task.status = "timeout";
          task.timedOut = true;
          task.exitCode = 1;
          task.finishedAt = new Date().toISOString();
          saveTask(task);
          return;
        }
        appendTaskOutput(task, "stdout", `[cocos_build] postbuild exit code: ${postRes.code}\n`);
        task.exitCode = postRes.code;
        task.status = postRes.code === 0 ? "done" : "failed";
        task.finishedAt = new Date().toISOString();
        saveTask(task);
        return;
      }

      task.exitCode = 0;
      task.status = "done";
      task.finishedAt = new Date().toISOString();
      saveTask(task);
    } catch (err) {
      if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
      if (task.status === "running") {
        task.status = "failed";
        task.exitCode = 1;
        task.finishedAt = new Date().toISOString();
        appendTaskOutput(task, "stderr", `\n[cocos_build] Internal error: ${err?.message || err}\n`);
        saveTask(task);
      }
    } finally {
      if (cancelled && task.status === "running") {
        task.status = "cancelled";
        task.finishedAt = new Date().toISOString();
        saveTask(task);
      }
      emitLiveEvent("task_update", { taskId, status: task.status, exitCode: task.exitCode, requestedBy: task.requestedBy, target: task.target, label: task.label });
      releaseLockAndCleanup();
    }
  })();

  return { task, outputDir };
}

reconcileOrphanedTasks();
const AUDIT_JSONL_PATH = path.join(DATA_DIR, "audit.jsonl");
pruneHubStorage({ auditLog: AUDIT_LOG, auditJsonl: AUDIT_JSONL_PATH, tasksDir: TASKS_DIR, trashDir: TRASH_DIR, spillDir: SPILL_DIR, tmpCapturesDir: TMP_CAPTURES_DIR });
if (!IS_STDIO_MODE) {
  setInterval(() => {
    try { pruneHubStorage({ auditLog: AUDIT_LOG, auditJsonl: AUDIT_JSONL_PATH, tasksDir: TASKS_DIR, trashDir: TRASH_DIR, spillDir: SPILL_DIR, tmpCapturesDir: TMP_CAPTURES_DIR }); } catch {}
  }, 6 * 60 * 60 * 1000).unref();
  checkForUpdates().catch(() => {});
  setInterval(() => checkForUpdates().catch(() => {}), 2 * 60 * 60 * 1000).unref();
}

function createMcpServer(requestContext = {}) {
  const requestPrincipal = requestContext.principal || (IS_STDIO_MODE ? "stdio" : "http");
  const requestClientId = requestContext.clientId || (IS_STDIO_MODE ? "stdio" : "legacy");
  const requestPolicyOverrides = requestContext.policyOverrides || {};
  const globalGroups = normalizeToolGroups(config.enabledToolGroups);
  let effectiveToolGroups = globalGroups;
  let emptyToolGroupsIntersection = Array.isArray(globalGroups) && globalGroups.length === 0;
  if (requestPolicyOverrides.enabledToolGroups !== undefined) {
    const baseGroups = globalGroups !== null ? globalGroups : ALL_TOOL_GROUP_NAMES;
    const overrideGroups = normalizeToolGroups(requestPolicyOverrides.enabledToolGroups);
    const inter = overrideGroups ? overrideGroups.filter((g) => baseGroups.includes(g)) : [];
    effectiveToolGroups = inter;
    emptyToolGroupsIntersection = inter.length === 0;
  }
  const hasExplicitEnabledTools = Array.isArray(requestPolicyOverrides.enabledTools);
  const explicitEnabledToolsSet = hasExplicitEnabledTools
    ? new Set(requestPolicyOverrides.enabledTools.map((t) => String(t || "").trim()).filter(Boolean))
    : null;
  const isToolAllowedForRequest = (name) => {
    if (emptyToolGroupsIntersection || !isToolEnabledForGroups(name, effectiveToolGroups)) return false;
    if (explicitEnabledToolsSet && !explicitEnabledToolsSet.has(name)) return false;
    return true;
  };
  const server = new McpServer(
    {
      name: "gemini-local-master-hub",
      version: HUB_VERSION
    },
    {
      instructions:
        "Tool routing policy: Prefer dedicated local tools (system_inspect, find_files, grep_search, batch_search, read_file, batch_read, code_outline, write_file, edit_file, batch_edit, fs_manage, run_script, run_checks, git_inspect, git_action, mcp_hub, etc.) and single-call multi-step run_pipeline over run_shell. Remote MCP timeout guard: When waiting on long-running or CPU-heavy background tasks (e.g. local transcription/OCR/transcoding), keep wait_task maxWaitSec within 10-15s (avoid >=45s blocking calls that risk DEADLINE_EXCEEDED over remote MCP/Tailscale Funnel), or poll with get_task_status / directory checks."
    }
  );
  const _origRegisterTool = server.tool.bind(server);
  const registeredToolNames = [];
  server.tool = (name, ...rest) => {
    if (!isToolAllowedForRequest(name)) return;
    registeredToolNames.push(name);
    return _origRegisterTool(name, ...rest);
  };
  const toolCtx = {
    IS_WIN,
    IS_STDIO_MODE,
    ROOT_DIR,
    BRAIN_DIR,
    TASKS_DIR,
    TRASH_DIR,
    TMP_CAPTURES_DIR,
    DEFAULT_CWD: getDefaultCwd(),
    DEFAULT_WORKSPACE: getDefaultWorkspace(),
    requestClientId,
    getConfig: () => config,
    getMemoryPaths,
    audit,
    resolvePathSafe,
    isSensitivePathSafe,
    assertPathNotSensitiveSafe,
    hasRestrictedClientRoots,
    redactText: (s) => redactSecrets(s, { enabled: config.secretShield !== false }).text,
    getEffectiveDefaultCwd,
    getEffectiveDefaultWorkspace,
    notifyDesktop,
    execFileAsync,
    execPowershellAsync,
    killProcessTree,
    buildPowershellInvocation,
    buildShellInvocation,
    readTailLinesSafe,
    readFreshConfigSafe,
    mergeFreshPath,
    resolveCmdShimTarget,
    supportsWindowsSandbox,
    isValidTaskId,
    detectProxyUrl,
    callCuaTool,
    getCuaStatus,
    canUseWin32DesktopFallback,
    runWin32DesktopFallback,
    callDevtoolsTool,
    getDevtoolsStatus,
    reconnectDevtoolsBridge,
    captureToTempPng,
    clickWithFallback,
    visionInspectGemini,
    startCocosBuildJob,
    fsManageSafe: (opts) => fsManageSafe({ ...opts, assertNotSensitiveParent: checkSensitiveParentSafe }),
    checkpointStore,
    mcpHub,
    terminalSessions,
    scanLocalMcpConfigs,
    systemInspectSafe,
    resolveRipgrepPath,
    launchAntigravityTask,
    launchGeminiCliTask,
    buildAgentRegistry,
    collectLocalSkills,
    expandAgentArgs,
    spawnAsyncJob,
    loadTask,
    reconcileTaskIfDead,
    sliceIncremental,
    compactLogSafe,
    taskProcesses,
    activeTaskCancels,
    cocosProjectLocks,
    tasks,
    localMemorySafe,
    memorySync,
    invokeInternalTool: async (name, args, extra) => {
      const h = server.server?._requestHandlers?.get("tools/call");
      if (typeof h !== "function") throw new Error("Internal tools/call handler unavailable");
      return await h({ method: "tools/call", params: { name, arguments: args || {} } }, { ...(extra || {}), __hubInternal: true });
    }
  };

  // 1. Full filesystem: list (includes exact byte size & last-modified timestamp)
  server.tool(
    "list_dir",
    "List files and subdirectories in any local directory with exact file sizes (human + bytes) and last-modified timestamps.",
    {
      dirPath: z.string().describe("Absolute directory path"),
      maxEntries: z.number().int().min(1).max(300).optional().default(100)
    },
    async ({ dirPath, maxEntries }) => {
      const resolved = resolvePathSafe(dirPath);
      audit("list_dir", resolved);
      if (!fs.existsSync(resolved)) {
        return { content: [{ type: "text", text: `Directory not found: ${resolved}` }], isError: true };
      }
      if (!fs.statSync(resolved).isDirectory()) {
        return { content: [{ type: "text", text: `Path is not a directory: ${resolved}` }], isError: true };
      }
      const allEntries = fs.readdirSync(resolved, { withFileTypes: true });
      const totalCount = allEntries.length;
      const entries = allEntries.slice(0, maxEntries);
      const lines = entries.map((e) => {
        const full = path.join(resolved, e.name);
        let tag = e.isDirectory() ? "[DIR] " : (e.isSymbolicLink() ? "[LINK]" : "[FILE]");
        try {
          const st = fs.lstatSync(full);
          const mtime = formatLocalTimestamp(st.mtime);
          if (st.isDirectory()) {
            return `${tag} ${e.name}  (${mtime})`;
          }
          return `${tag} ${e.name}  (${formatBytesHuman(st.size)} / ${st.size} B | ${mtime})`;
        } catch {
          return `${tag} ${e.name}`;
        }
      });
      const shownNote = totalCount > lines.length ? `${lines.length} shown / ${totalCount} total` : `${lines.length} shown`;
      return { content: [{ type: "text", text: `Directory: ${resolved} (${shownNote})\n\n${lines.join("\n")}` }] };
    }
  );

  // 2. Full filesystem: read
  server.tool(
    "read_file",
    "Read any local text file with optional line range (safely streams oversized >10MB files without OOM; returns helpful vision/stat guidance for images or binary files).",
    {
      filePath: z.string().describe("Absolute file path"),
      startLine: z.number().int().min(1).optional().default(1),
      endLine: z.number().int().min(1).optional().describe("Inclusive end line (defaults to startLine + 249; must be >= startLine)")
    },
    async ({ filePath, startLine, endLine }) => {
      const resolved = resolvePathSafe(filePath);
      const effectiveEndLine = endLine !== undefined ? endLine : (startLine + 249);
      audit("read_file", { resolved, startLine, endLine: effectiveEndLine });
      if (!fs.existsSync(resolved)) {
        return { content: [{ type: "text", text: `File not found: ${resolved}` }], isError: true };
      }
      try {
        const st = fs.statSync(resolved);
        if (!st.isFile()) {
          return { content: [{ type: "text", text: `Path is not a regular file: ${resolved}` }], isError: true };
        }
        const ext = path.extname(resolved).toLowerCase();
        const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".ico"]);
        const enc = detectFileEncoding(resolved, 4096);
        if (IMAGE_EXTS.has(ext) || enc === "binary") {
          const mtime = formatLocalTimestamp(st.mtime);
          const hint = IMAGE_EXTS.has(ext)
            ? `Use vision_inspect(imagePath=${JSON.stringify(resolved)}, prompt="...") to inspect its visual contents, or system_inspect(action="file_stat", filePath=${JSON.stringify(resolved)}, includeSha256=true) for metadata.`
            : `Use system_inspect(action="file_stat", filePath=${JSON.stringify(resolved)}, includeSha256=true) for metadata instead of read_file.`;
          return {
            content: [{
              type: "text",
              text: `[Binary${IMAGE_EXTS.has(ext) ? " image" : ""} file] ${resolved} (${formatBytesHuman(st.size)} / ${st.size} B | encoding=${enc} | mtime=${mtime})\n${hint}`
            }]
          };
        }
        const res = readFileLineRangeSafe(resolved, startLine, effectiveEndLine);
        const maxOut = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
        const outLines = [];
        let accLen = 0;
        let actualEndLine = res.startLine - 1;
        let truncated = false;
        for (let i = 0; i < res.lines.length; i++) {
          const lineNum = res.startLine + i;
          const formatted = `${lineNum}: ${res.lines[i]}`;
          const sepLen = outLines.length > 0 ? 1 : 0;
          if (accLen + sepLen + formatted.length > maxOut) {
            truncated = true;
            if (outLines.length === 0) {
              outLines.push(formatted.slice(0, maxOut));
              actualEndLine = lineNum;
            }
            break;
          }
          outLines.push(formatted);
          accLen += sepLen + formatted.length;
          actualEndLine = lineNum;
        }
        const effectiveEnd = res.lines.length === 0 ? res.endLine : actualEndLine;
        const singleLineTruncated = truncated && outLines.length === 1 && effectiveEnd === res.startLine;
        const rawNextLine = singleLineTruncated ? effectiveEnd + 1 : effectiveEnd + 1;
        const nextLine = typeof res.totalLines === "number" ? Math.min(res.totalLines, rawNextLine) : rawNextLine;
        const out = truncated
          ? `${outLines.join("\n")}\n...[truncated at ${maxOut} chars; next startLine=${nextLine}]`
          : outLines.join("\n");
        const rangeNote = truncated
          ? `lines ${res.startLine}-${effectiveEnd}/${res.totalLines} [truncated; requested up to ${res.endLine}]`
          : `lines ${res.startLine}-${res.endLine}/${res.totalLines}`;
        return { content: [{ type: "text", text: `File: ${resolved} (${rangeNote})\n\n${out}` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[read_file error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 3. Full filesystem: write (with idempotency receipt & duplicate-append protection)
  server.tool(
    "write_file",
    "Create or overwrite any local text file (creates parent directories automatically). Includes SHA-256 receipt logging and automatic 60s duplicate-append protection (or explicit idempotencyKey).",
    {
      filePath: z.string().describe("Absolute file path"),
      content: z.string().describe("Full UTF-8 content to write"),
      append: z.boolean().optional().default(false),
      idempotencyKey: z.string().optional().describe("Optional caller-supplied deduplication key to prevent accidental double-writes on network retry")
    },
    async ({ filePath, content, append, idempotencyKey }) => {
      const resolved = resolvePathSafe(filePath);
      audit("write_file", { resolved, len: content.length, append, ...(idempotencyKey ? { idempotencyKey } : {}) });
      const op = append ? "write_file:append" : "write_file:overwrite";
      const dupCheck = (append || idempotencyKey)
        ? fileReceipts.checkDuplicate({ op, filePath: resolved, payload: content, idempotencyKey })
        : { duplicate: false, key: "", payloadHash: "" };
      if (dupCheck.conflict) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: false,
              conflict: true,
              error: `Idempotency key "${idempotencyKey}" was already used for "${resolved}" with different content (prior receipt: ${dupCheck.priorReceipt?.id}). Use a new idempotencyKey for modified content.`,
              priorReceipt: dupCheck.priorReceipt
            }, null, 2)
          }],
          isError: true
        };
      }
      if (dupCheck.duplicate) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              changed: false,
              duplicateOf: dupCheck.priorReceipt.id,
              filePath: resolved,
              receipt: dupCheck.priorReceipt,
              note: "Skipped duplicate write retry because file still matches prior receipt."
            }, null, 2)
          }]
        };
      }
      const bytesBefore = fs.existsSync(resolved) ? fs.statSync(resolved).size : 0;
      const sha256Before = fileReceipts.computeFileSha256(resolved);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      if (append) {
        fs.appendFileSync(resolved, content, "utf8");
      } else {
        fs.writeFileSync(resolved, content, "utf8");
      }
      const bytesAfter = fs.statSync(resolved).size;
      const sha256After = fileReceipts.computeFileSha256(resolved);
      const receipt = fileReceipts.record({
        op,
        filePath: resolved,
        sha256Before,
        sha256After,
        bytesBefore,
        bytesAfter,
        changed: sha256Before !== sha256After,
        key: dupCheck.key,
        payloadHash: dupCheck.payloadHash
      });
      return {
        content: [{
          type: "text",
          text: `${append ? "Appended" : "Wrote"} ${content.length} chars to ${resolved} (receipt: ${receipt.id}, sha256: ${sha256After?.slice(0, 12)})`
        }]
      };
    }
  );

  // 4. Local shell execution (Windows PowerShell via UTF-16LE -EncodedCommand; macOS/Linux bash/sh)
  server.tool(
    "run_shell",
    "Execute a shell command on this machine (PowerShell with UTF-16LE -EncodedCommand on Windows; bash/sh on macOS/Linux). For Node.js or Python code, prefer run_script to avoid shell quoting issues. Set asyncMode=true for long-running builds/scripts.",
    {
      command: z.string().describe("Shell command to execute (PowerShell on Windows, bash/sh on macOS/Linux)"),
      cwd: z.string().optional().describe("Working directory"),
      asyncMode: z.boolean().optional().default(false),
      timeoutSec: z.number().int().min(5).max(120).optional().default(45).describe("Sync timeout in seconds (5-120, default 45)"),
      asyncTimeoutSec: z.number().int().min(0).max(3600).optional().default(0).describe("Optional max runtime for asyncMode=true (0 = no auto-timeout)")
    },
    async ({ command, cwd, asyncMode, timeoutSec, asyncTimeoutSec }) => {
      const resolvedCwd = resolvePathSafe(cwd || getEffectiveDefaultCwd());
      audit("run_shell", { cwd: resolvedCwd, asyncMode, command: command.slice(0, 300) });
      const inv = buildShellInvocation(command, { tmpDir: TMP_CAPTURES_DIR, prefix: "hub_sh" });

      if (asyncMode) {
        const task = spawnAsyncJob({
          prefix: "sh",
          exe: inv.exe,
          args: inv.args,
          cwd: resolvedCwd,
          label: command.slice(0, 100),
          timeoutMs: asyncTimeoutSec > 0 ? asyncTimeoutSec * 1000 : 0,
          onFinish: () => inv.cleanup()
        });
        return { content: [{ type: "text", text: JSON.stringify({ taskId: task.id, status: "running", shellMode: inv.mode }, null, 2) }] };
      }

      try {
        const res = await runManagedSyncProcess({
          exe: inv.exe,
          args: inv.args,
          cwd: resolvedCwd,
          timeoutMs: timeoutSec * 1000,
          maxOutputChars: config.maxOutputChars || 32000
        });
        return {
          content: [{
            type: "text",
            text: `ExitCode: ${res.exitCode}\n--- STDOUT ---\n${res.stdout}\n--- STDERR ---\n${res.stderr}`
          }],
          isError: res.isError
        };
      } finally {
        inv.cleanup();
      }
    }
  );

  // 4b. Native Node.js / Python script execution without any shell quoting layer
  server.tool(
    "run_script",
    "Execute Node.js or Python source code directly via a temporary UTF-8 script file with zero PowerShell/cmd quote stripping. Supports args, CJS (.cjs) or ESM (.mjs) for Node, UTF-8 I/O for Python, and sync or async execution.",
    {
      runtime: z.enum(["node", "python"]).describe("Target script runtime: 'node' or 'python'"),
      code: z.string().min(1).describe("Full UTF-8 script source code"),
      args: z.array(z.string()).optional().default([]).describe("Optional CLI arguments passed to the script"),
      cwd: z.string().optional().describe("Working directory"),
      esm: z.boolean().optional().default(false).describe("For runtime='node': run as ES module (.mjs) instead of CommonJS (.cjs)"),
      asyncMode: z.boolean().optional().default(false).describe("Run asynchronously and return taskId"),
      timeoutSec: z.number().int().min(5).max(600).optional().default(60).describe("Timeout in seconds (default 60)")
    },
    async ({ runtime, code, args, cwd, esm, asyncMode, timeoutSec }) => {
      const resolvedCwd = resolvePathSafe(cwd || getEffectiveDefaultCwd());
      audit("run_script", { runtime, cwd: resolvedCwd, esm, asyncMode, argCount: args.length, codeLen: code.length });
      const tmp = prepareTempScriptFile({ runtime, code, esm, tmpDir: TMP_CAPTURES_DIR });

      const rawExe = runtime === "node" ? process.execPath : (config.pythonPath || (IS_WIN ? "python" : "python3"));
      const rawArgs = [tmp.filePath, ...args];
      const extraEnv = runtime === "node"
        ? {
            NODE_PATH: [
              path.join(resolvedCwd, "node_modules"),
              process.env.NODE_PATH || ""
            ].filter(Boolean).join(path.delimiter)
          }
        : {
            PYTHONIOENCODING: "utf-8",
            PYTHONUTF8: "1",
            PYTHONPATH: [
              resolvedCwd,
              process.env.PYTHONPATH || ""
            ].filter(Boolean).join(path.delimiter)
          };

      if (asyncMode) {
        const firstLine = code.trim().split(/\r?\n/)[0]?.slice(0, 80) || "";
        const task = spawnAsyncJob({
          prefix: "script",
          exe: rawExe,
          args: rawArgs,
          cwd: resolvedCwd,
          label: `[${runtime}${runtime === "node" && esm ? ":esm" : ""}] ${firstLine}`,
          env: extraEnv,
          timeoutMs: timeoutSec * 1000,
          onFinish: () => tmp.cleanup()
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ taskId: task.id, status: "running", runtime, cwd: resolvedCwd, timeoutSec }, null, 2)
          }]
        };
      }

      try {
        const res = await runManagedSyncProcess({
          exe: rawExe,
          args: rawArgs,
          cwd: resolvedCwd,
          env: { ...process.env, ...extraEnv },
          timeoutMs: timeoutSec * 1000,
          maxOutputChars: config.maxOutputChars || 32000
        });
        return {
          content: [{
            type: "text",
            text: `Runtime: ${runtime}\nExitCode: ${res.exitCode}\n--- STDOUT ---\n${res.stdout}\n--- STDERR ---\n${res.stderr}`
          }],
          isError: res.isError
        };
      } finally {
        tmp.cleanup();
      }
    }
  );

  // Register modular domain tools (desktop, browser, system, agents/tasks, pipeline, terminal)
  registerDesktopTools(server, toolCtx);
  registerBrowserTools(server, toolCtx);
  registerSystemTools(server, toolCtx);
  registerAgentTaskTools(server, toolCtx);
  registerPipelineTools(server, toolCtx);
  registerTerminalTools(server, toolCtx);








  // =========================================================================
  // Plan A: Curated cua-driver 0.71.1 Desktop GUI Control Bridge (10 tools)
  // For quick/direct GUI control from Gemini Desktop; for heavy multi-step
  // visual workflows, prefer dispatch_antigravity (Plan B).
  // =========================================================================















  // 25. Surgical edit_file (preserves CRLF/LF and UTF-8 BOM, supports indentation-tolerant fuzzyMatch, dryRun & idempotency receipts)
  server.tool(
    "edit_file",
    "Perform substring replacement in a local text file while preserving CRLF/LF and UTF-8 BOM. Auto-backs up to .bak, supports unique indentation-tolerant fuzzyMatch fallback (default true), dryRun preview, replaceAll, and optional idempotencyKey.",
    {
      filePath: z.string().describe("Absolute file path"),
      target: z.string().describe("Text block to replace"),
      replacement: z.string().describe("Replacement text"),
      replaceAll: z.boolean().optional().default(false).describe("Replace all occurrences (default false; errors if target matches >1 time)"),
      dryRun: z.boolean().optional().default(false).describe("If true, validate match count and byte diff without modifying the file"),
      fuzzyMatch: z.boolean().optional().default(true).describe("If exact match fails and replaceAll=false, allow unique trimmed-whitespace block match while preserving real indentation (default true)"),
      expectedSha256: z.string().optional().describe("Optional expected SHA-256 hex of the file before editing (aborts with conflict if file changed on disk)"),
      idempotencyKey: z.string().optional().describe("Optional deduplication key to avoid repeating edits on retry")
    },
    async ({ filePath, target, replacement, replaceAll, dryRun, fuzzyMatch, expectedSha256, idempotencyKey }) => {
      const resolved = resolvePathSafe(filePath);
      audit("edit_file", { resolved, replaceAll, dryRun, fuzzyMatch, targetLen: target.length, repLen: replacement.length });
      try {
        let dupCheck = { duplicate: false, key: "", payloadHash: "" };
        if (!dryRun && idempotencyKey) {
          dupCheck = fileReceipts.checkDuplicate({ op: "edit_file", filePath: resolved, payload: `${target}\0${replacement}`, idempotencyKey });
          if (dupCheck.duplicate) {
            return {
              content: [{
                type: "text",
                text: JSON.stringify({ ok: true, changed: false, duplicateOf: dupCheck.priorReceipt.id, filePath: resolved, receipt: dupCheck.priorReceipt }, null, 2)
              }]
            };
          }
          if (dupCheck.conflict) {
            return {
              content: [{
                type: "text",
                text: JSON.stringify({ ok: false, error: `Idempotency key conflict: key "${idempotencyKey}" was already used with a different edit payload.`, priorReceipt: dupCheck.priorReceipt }, null, 2)
              }],
              isError: true
            };
          }
        }
        const sha256Before = !dryRun ? fileReceipts.computeFileSha256(resolved) : null;
        const res = editFileSafe({ filePath: resolved, target, replacement, replaceAll, dryRun, fuzzyMatch, expectedSha256 });
        if (res.ok && !dryRun) {
          const sha256After = fileReceipts.computeFileSha256(resolved);
          const receipt = fileReceipts.record({
            op: "edit_file",
            filePath: resolved,
            sha256Before,
            sha256After,
            bytesBefore: res.bytesBefore,
            bytesAfter: res.bytesAfter,
            changed: sha256Before !== sha256After,
            key: dupCheck.key,
            payloadHash: dupCheck.payloadHash
          });
          res.receiptId = receipt.id;
          res.sha256After = sha256After || res.sha256After;
          if (res.backupPath) {
            const cp = checkpointStore.recordCheckpoint({ tool: "edit_file", files: [res] });
            res.checkpointId = cp.id;
          }
        }
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          isError: !res.ok
        };
      } catch (err) {
        return { content: [{ type: "text", text: `[edit_file error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 26. Fast recursive find_files (auto-excludes library/, temp/, node_modules/, build/, _backup/, .git/)
  server.tool(
    "find_files",
    "Recursively search for files by wildcard pattern (e.g. '*.ts', '*Main*') using pure Node.js. Automatically excludes library/, temp/, node_modules/, build/, dist/, _backup/, and .git/.",
    {
      rootDir: z.string().describe("Absolute root directory to search"),
      pattern: z.string().optional().default("*").describe("Wildcard pattern (* and ?), matched against filename or relative path"),
      maxResults: z.number().int().min(1).max(300).optional().default(100),
      excludeDirs: z.array(z.string()).optional().default([]).describe("Extra directory names to exclude")
    },
    async ({ rootDir, pattern, maxResults, excludeDirs }) => {
      const resolved = resolvePathSafe(rootDir);
      audit("find_files", { resolved, pattern, maxResults });
      try {
        const res = findFilesSafe({ rootDir: resolved, pattern, maxResults, excludeDirs, isSensitivePath: isSensitivePathSafe });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[find_files error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 27. Pure Node zero-dependency grep_search (supports contextLines & filesOnly)
  server.tool(
    "grep_search",
    "Search text or regex across project files (uses ripgrep when available, auto-falls back to pure Node.js). If isRegex is omitted and literal search finds 0 matches on a regex-like query (e.g. 'foo|bar'), automatically retries as regex.",
    {
      rootDir: z.string().describe("Absolute root directory to search"),
      query: z.string().describe("Text or regex pattern to find"),
      isRegex: z.boolean().optional().describe("Treat query as regular expression (explicit false forces literal; omitted auto-retries regex on 0 literal matches for regex-like patterns)"),
      caseSensitive: z.boolean().optional().default(false),
      fileGlob: z.string().optional().default("*").describe("Optional filename wildcard filter, e.g. '*.ts' or '*.mjs'"),
      maxResults: z.number().int().min(1).max(200).optional().default(80),
      excludeDirs: z.array(z.string()).optional().default([]),
      contextLines: z.number().int().min(0).max(5).optional().default(0).describe("Optional surrounding context lines (0-5)"),
      filesOnly: z.boolean().optional().default(false).describe("If true, return matching relative file paths only")
    },
    async ({ rootDir, query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly }) => {
      const resolved = resolvePathSafe(rootDir);
      audit("grep_search", { resolved, query, isRegex: isRegex ?? "auto", fileGlob, maxResults, contextLines, filesOnly });
      try {
        const rgPath = (!contextLines || contextLines === 0) ? resolveRipgrepPath(config.rgPath || "") : null;
        const res = await grepSearchSmartAsync({ rgPath, rootDir: resolved, query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly, isSensitivePath: isSensitivePathSafe });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[grep_search error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 28. Read-only git_inspect (status / diff / log, never commits or mutates)
  server.tool(
    "git_inspect",
    "Read-only git inspection (status, diff_stat, diff, log). Never modifies git state or commits.",
    {
      repoDir: z.string().describe("Absolute path to git repository"),
      mode: z.enum(["status", "diff_stat", "diff", "log"]).optional().default("status"),
      filePath: z.string().optional().describe("Optional relative file path for mode='diff'"),
      limit: z.number().int().min(1).max(50).optional().default(10).describe("Commit count for mode='log'")
    },
    async ({ repoDir, mode, filePath, limit }) => {
      const resolved = resolvePathSafe(repoDir);
      const isCaseInsens = IS_WIN || process.platform === "darwin";
      const normGitCmp = (p) => (isCaseInsens ? p.toLowerCase() : p);
      let realRepo = resolved;
      try { realRepo = fs.realpathSync(resolved); } catch {}
      const realRepoPrefix = normGitCmp(realRepo).endsWith(path.sep) ? normGitCmp(realRepo) : normGitCmp(realRepo) + path.sep;
      if (mode === "diff" && filePath) {
        if (filePath.startsWith("-")) {
          return { content: [{ type: "text", text: `[git_inspect error] Invalid filePath: ${filePath}` }], isError: true };
        }
        const cand = path.resolve(resolved, filePath);
        const safeCand = resolvePathSafe(cand);
        let realCand = safeCand;
        try { if (fs.existsSync(safeCand)) realCand = fs.realpathSync(safeCand); } catch {}
        const nc = normGitCmp(realCand);
        if (nc !== normGitCmp(realRepo) && !nc.startsWith(realRepoPrefix)) {
          return { content: [{ type: "text", text: `[git_inspect error] filePath escapes repoDir: ${filePath}` }], isError: true };
        }
      } else if (mode === "diff" && !filePath && checkSensitiveParentSafe(resolved).blocked) {
        try {
          const { stdout: dirtyList } = await execFileAsync("git", ["-c", "core.quotepath=false", "-C", resolved, "diff", "--name-only", "-z"], { timeout: 8000 });
          for (const rel of (dirtyList || "").split("\0").filter(Boolean)) {
            const fullDirty = path.resolve(resolved, rel);
            if (isSensitivePathSafe(fullDirty)) {
              return { content: [{ type: "text", text: `[git_inspect error] Access denied (SensitivePathGuard): dirty diff includes sensitive file "${rel}". Pass a non-sensitive filePath explicitly.` }], isError: true };
            }
          }
        } catch (err) {
          return { content: [{ type: "text", text: `[git_inspect error] Failed to pre-check dirty files under sensitive parent dir: ${err?.stderr || err?.message || err}` }], isError: true };
        }
      }
      audit("git_inspect", { resolved, mode, filePath, limit });
      let args;
      if (mode === "status") args = ["-C", resolved, "status", "--short", "-b"];
      else if (mode === "diff_stat") args = ["-C", resolved, "diff", "--stat"];
      else if (mode === "diff") args = filePath ? ["-C", resolved, "diff", "--", filePath] : ["-C", resolved, "diff"];
      else args = ["-C", resolved, "log", `--oneline`, `-n`, String(limit)];

      try {
        const { stdout, stderr } = await execFileAsync("git", args, { timeout: 15000 });
        const cap = config.maxOutputChars || 32000;
        const text = (stdout || stderr || "(clean / empty)").slice(0, cap);
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[git_inspect error] ${err?.stderr || err?.message || err}` }], isError: true };
      }
    }
  );



  // =========================================================================
  // v2.5.0 Context-Saving & Shared-Memory Tools (4 tools)
  // =========================================================================

  server.tool(
    "code_outline",
    "Extract structural outline (classes, functions, methods, headings, JSON keys with line numbers) from a file without reading the whole file. Saves 80-90% context.",
    {
      filePath: z.string().describe("Absolute file path"),
      maxItems: z.number().int().min(10).max(500).optional().default(200)
    },
    async ({ filePath, maxItems }) => {
      const resolved = resolvePathSafe(filePath);
      audit("code_outline", { resolved, maxItems });
      try {
        const res = codeOutlineSafe(resolved, { maxItems, maxChars: 12000 });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[code_outline error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  server.tool(
    "batch_read",
    "Read multiple files or specific line ranges in a single MCP round-trip (up to 10 items, default 16000 chars total with max-min fair per-item quota so early large files never starve later entries).",
    {
      items: z.array(z.object({
        filePath: z.string().describe("Absolute file path"),
        startLine: z.number().int().min(1).optional().default(1),
        endLine: z.number().int().min(1).optional()
      })).min(1).max(10).describe("List of files/ranges to read"),
      maxTotalChars: z.number().int().min(1000).max(32000).optional().default(16000)
    },
    async ({ items, maxTotalChars }) => {
      audit("batch_read", { count: items.length, maxTotalChars });
      try {
        const res = batchReadSafe(items, resolvePathSafe, { maxTotalChars });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[batch_read error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  server.tool(
    "batch_edit",
    "Apply multiple exact substring replacements across one or more files atomically (validates all edits in memory first; preserves CRLF/LF & UTF-8 BOM). Optional verify command runs immediately after edits succeed.",
    {
      edits: z.array(z.object({
        filePath: z.string().describe("Absolute file path"),
        target: z.string().describe("Exact text block to replace"),
        replacement: z.string().describe("Replacement text"),
        replaceAll: z.boolean().optional().default(false),
        fuzzyMatch: z.boolean().optional().default(true).describe("Allow unique trimmed line-block match when exact match fails (default true; set false for strict exact match)"),
        expectedSha256: z.string().optional().describe("Optional expected SHA-256 hex before editing")
      })).min(1).max(20).describe("Ordered list of edits to apply atomically"),
      dryRun: z.boolean().optional().default(false).describe("Preview validation without writing files"),
      rollbackOnFail: z.boolean().optional().default(false).describe("If verify command exits non-zero, automatically restore all modified files from pre-edit backups"),
      verify: z.object({
        command: z.string().describe("PowerShell verification command to run after edits (e.g. 'npm test' or 'node --check server.mjs')"),
        cwd: z.string().optional().describe("Working directory for verify command"),
        timeoutSec: z.number().int().min(5).max(55).optional().default(30)
      }).optional().describe("Optional post-edit verification command (runs only when dryRun=false)")
    },
    async ({ edits, dryRun, rollbackOnFail, verify }) => {
      audit("batch_edit", { count: edits.length, dryRun, hasVerify: Boolean(verify), rollbackOnFail });
      try {
        const preValidatedVerifyCwd = (!dryRun && verify?.command && verify.cwd) ? resolvePathSafe(verify.cwd) : null;
        const res = batchEditSafe(edits, resolvePathSafe, { dryRun });
        if (!dryRun && Array.isArray(res.files) && res.files.length) {
          for (const f of res.files) {
            try {
              fileReceipts.record({
                op: "batch_edit",
                filePath: f.filePath,
                sha256Before: f.sha256Before || null,
                sha256After: f.sha256After || null,
                bytesBefore: f.bytesBefore ?? 0,
                bytesAfter: f.bytesAfter ?? 0,
                backupPath: f.backupPath || null,
                principal: requestPrincipal
              });
            } catch {}
          }
        }
        if (!dryRun && verify?.command) {
          const vCwd = preValidatedVerifyCwd || path.dirname(resolvePathSafe(edits[0].filePath));
          const checkRes = await runChecksSafe(
            [{ name: "verify", command: verify.command, cwd: vCwd, timeoutSec: verify.timeoutSec || 30 }],
            resolvePathSafe,
            { timeoutSec: verify.timeoutSec || 30 }
          );
          res.verify = checkRes.results[0];
          const verifyPassed = Boolean(res.verify && (res.verify.ok ?? res.verify.passed));
          if (res.verify) res.verify.passed = verifyPassed;
          res.verifyPassed = verifyPassed;
          if (res.verify && !verifyPassed) {
            if (rollbackOnFail) {
              const restoredFiles = [];
              const rollbackErrors = [];
              const rollbackPlan = [];
              // Phase 1: pre-validate ALL files & backups before restoring any file (atomic all-or-nothing rollback)
              for (const f of res.files || []) {
                if (!f.backupPath || !fs.existsSync(f.backupPath)) {
                  rollbackErrors.push(`Backup missing for ${f.filePath}`);
                  continue;
                }
                try {
                  if (!fs.existsSync(f.filePath)) {
                    rollbackErrors.push(
                      `Refused rollback for ${f.filePath}: file was deleted on disk after batch_edit. Backup kept at ${f.backupPath}.`
                    );
                    continue;
                  }
                  if (f.sha256After) {
                    const currentSha = crypto.createHash("sha256").update(fs.readFileSync(f.filePath)).digest("hex");
                    if (currentSha !== f.sha256After) {
                      rollbackErrors.push(
                        `Refused rollback for ${f.filePath}: file was modified on disk after batch_edit (expected sha256 ${f.sha256After.slice(0, 12)}, found ${currentSha.slice(0, 12)}). Backup kept at ${f.backupPath}.`
                      );
                      continue;
                    }
                  }
                  const verified = readAndVerifyEditBackup(f.backupPath, { expectedSha256: f.sha256Before || null });
                  let origMode = verified.originalMode;
                  if (origMode === null) {
                    try { origMode = fs.statSync(f.filePath).mode & 0o777; } catch {}
                  }
                  rollbackPlan.push({ f, verified, origMode });
                } catch (rbErr) {
                  rollbackErrors.push(`${f.filePath}: ${rbErr?.message || rbErr}`);
                }
              }
              // Phase 2: restore all files only if every file passed pre-validation (no partial/mixed rollback state)
              if (rollbackErrors.length === 0) {
                for (const item of rollbackPlan) {
                  try {
                    atomicWriteFilePreserveMode(item.f.filePath, item.verified.buf, item.origMode);
                    restoredFiles.push(item.f.filePath);
                  } catch (rbErr) {
                    rollbackErrors.push(`${item.f.filePath}: ${rbErr?.message || rbErr}`);
                  }
                }
              }
              const restoredSet = new Set(restoredFiles);
              const unrestoredFiles = (res.files || []).map((f) => f.filePath).filter((p) => !restoredSet.has(p));
              res.ok = false;
              res.editsApplied = true;
              res.rolledBack = rollbackErrors.length === 0 && unrestoredFiles.length === 0;
              res.partialRollback = restoredFiles.length > 0 && unrestoredFiles.length > 0;
              res.restoredFiles = restoredFiles;
              res.unrestoredFiles = unrestoredFiles;
              if (rollbackErrors.length) res.rollbackErrors = rollbackErrors;
              return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], isError: true };
            }
            // verify failed with rollbackOnFail=false: edits remain on disk (record checkpoint for undo), but report failure so pipelines halt
            if (res.files?.length) {
              const cp = checkpointStore.recordCheckpoint({ tool: "batch_edit", files: res.files });
              res.checkpointId = cp.id;
            }
            res.ok = false;
            res.editsApplied = true;
            res.rolledBack = false;
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], isError: true };
          }
        }
        if (!dryRun && res.ok && res.files?.length) {
          const cp = checkpointStore.recordCheckpoint({ tool: "batch_edit", files: res.files });
          res.checkpointId = cp.id;
        }
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[batch_edit error] ${err?.message || err}` }], isError: true };
      }
    }
  );


  // =========================================================================
  // v2.6.0 Parity Pack: Browser Dual-Stack, wait_task, fs_manage, git_action,
  // project_diagnostics, desktop_window_control, batch_outline (8 tools)
  // =========================================================================







  // 40. Structured Git write operations (add / commit / push / pull / stash / checkout / branch)
  server.tool(
    "git_action",
    "Run structured Git write operations (add, commit, push, pull, stash, checkout, branch) safely via execFile without PowerShell quoting or encoding issues.",
    {
      repoDir: z.string().describe("Absolute path to git repository"),
      action: z.enum(["add", "commit", "push", "pull", "stash", "checkout", "branch"]),
      paths: z.array(z.string()).optional().describe("File paths for action='add' (defaults to ['-A'])"),
      message: z.string().optional().describe("Commit or stash message"),
      remote: z.string().optional().default("origin"),
      branchName: z.string().optional().describe("Target branch name for push/pull/checkout/branch"),
      extraArgs: z.array(z.string()).optional().default([])
    },
    async ({ repoDir, action, paths, message, remote, branchName, extraArgs }) => {
      const resolved = resolvePathSafe(repoDir);
      audit("git_action", { resolved, action, branchName });
      const ACTION_SAFE_FLAGS = {
        add: new Set(["-u", "-A"]),
        commit: new Set(["--no-verify", "--amend", "--allow-empty", "-a"]),
        push: new Set(["-u", "--set-upstream", "--force-with-lease", "--tags", "--no-verify"]),
        pull: new Set(["--rebase", "--autostash", "--tags"]),
        stash: new Set(["-u", "pop", "list", "apply", "drop"]),
        checkout: new Set(["-b"]),
        branch: new Set(["-a", "-d", "-D"])
      };
      const allowedForAction = ACTION_SAFE_FLAGS[action] || new Set();
      for (const flag of extraArgs || []) {
        if (!allowedForAction.has(flag)) {
          return { content: [{ type: "text", text: `Disallowed git extraArg for action='${action}': ${flag}` }], isError: true };
        }
      }
      if (remote && remote.startsWith("-")) {
        return { content: [{ type: "text", text: `Invalid remote name: ${remote}` }], isError: true };
      }
      if (branchName && branchName.startsWith("-")) {
        return { content: [{ type: "text", text: `Invalid branchName: ${branchName}` }], isError: true };
      }
      const isCaseInsensGit = IS_WIN || process.platform === "darwin";
      const normGitPath = (p) => (isCaseInsensGit ? p.toLowerCase() : p);
      let realRepoRoot = resolved;
      try { realRepoRoot = fs.realpathSync(resolved); } catch {}
      const normRepo = normGitPath(resolved);
      const normRepoPrefix = normRepo.endsWith(path.sep) ? normRepo : normRepo + path.sep;
      const normRealRepo = normGitPath(realRepoRoot);
      const normRealRepoPrefix = normRealRepo.endsWith(path.sep) ? normRealRepo : normRealRepo + path.sep;
      const validateRepoPaths = (list) => {
        for (const p of list) {
          if (p.startsWith("-")) return `Invalid path: ${p}`;
          const rawAbs = path.resolve(resolved, p);
          const absP = normGitPath(rawAbs);
          if (absP !== normRepo && !absP.startsWith(normRepoPrefix)) return `Path escapes repoDir: ${p}`;
          try {
            const safeP = resolvePathSafe(rawAbs);
            let realP = safeP;
            if (fs.existsSync(safeP)) {
              try { realP = fs.realpathSync(safeP); } catch {}
            }
            const normRealP = normGitPath(realP);
            if (normRealP !== normRealRepo && !normRealP.startsWith(normRealRepoPrefix)) {
              return `Path resolves via symlink outside repoDir: ${p}`;
            }
          } catch (err) {
            return err?.message || `Blocked path: ${p}`;
          }
        }
        return null;
      };
      const collectPorcelainPaths = async (untrackedFlag) => {
        const { stdout: stOut } = await execFileAsync("git", ["-c", "core.quotepath=false", "-C", resolved, "status", "--porcelain", "-z", untrackedFlag], { timeout: 10000 });
        const entries = (stOut || "").split("\0");
        const candidateRels = [];
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (entry.length < 4) continue;
          const xy = entry.slice(0, 2);
          const rel = entry.slice(3);
          if (rel) candidateRels.push(rel);
          if ((xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") && i + 1 < entries.length) {
            const origRel = entries[++i];
            if (origRel) candidateRels.push(origRel);
          }
        }
        return candidateRels;
      };
      const gitArgs = ["-C", resolved];
      if (action === "add") {
        if (paths && paths.length) {
          const pathErr = validateRepoPaths(paths);
          if (pathErr) return { content: [{ type: "text", text: `git add error: ${pathErr}` }], isError: true };
          gitArgs.push("add", ...extraArgs, "--", ...paths);
        } else {
          const extraPathArgs = (extraArgs || []).filter((a) => typeof a === "string" && a.length > 0 && !a.startsWith("-"));
          if (extraPathArgs.length) {
            const extraPathErr = validateRepoPaths(extraPathArgs);
            if (extraPathErr) return { content: [{ type: "text", text: `git add error: ${extraPathErr}` }], isError: true };
          }
          if (checkSensitiveParentSafe(resolved).blocked) {
            try {
              const candidateRels = await collectPorcelainPaths("-uall");
              const bulkErr = validateRepoPaths(candidateRels);
              if (bulkErr) {
                return { content: [{ type: "text", text: `git add blocked: ${bulkErr}` }], isError: true };
              }
            } catch (err) {
              return { content: [{ type: "text", text: `git add blocked: failed to pre-check sensitive paths (${err?.stderr || err?.message || err})` }], isError: true };
            }
          }
          if (extraArgs && extraArgs.length) {
            gitArgs.push("add", ...extraArgs);
          } else {
            gitArgs.push("add", "-A");
          }
        }
      } else if (action === "commit") {
        if (!message) return { content: [{ type: "text", text: "message is required for git_action commit" }], isError: true };
        if ((extraArgs || []).includes("-a") && checkSensitiveParentSafe(resolved).blocked) {
          try {
            const candidateRels = await collectPorcelainPaths("-uno");
            const bulkErr = validateRepoPaths(candidateRels);
            if (bulkErr) {
              return { content: [{ type: "text", text: `git commit -a blocked: ${bulkErr}` }], isError: true };
            }
          } catch (err) {
            return { content: [{ type: "text", text: `git commit -a blocked: failed to pre-check sensitive paths (${err?.stderr || err?.message || err})` }], isError: true };
          }
        }
        gitArgs.push("commit", "-m", message, ...extraArgs);
      } else if (action === "push") {
        gitArgs.push("push", ...extraArgs, "--", remote, ...(branchName ? [branchName] : []));
      } else if (action === "pull") {
        gitArgs.push("pull", ...extraArgs, "--", remote, ...(branchName ? [branchName] : []));
      } else if (action === "stash") {
        const subCmds = (extraArgs || []).filter((f) => ["pop", "list", "apply", "drop"].includes(f));
        if (subCmds.length > 1) {
          return { content: [{ type: "text", text: `Conflicting stash subcommands: ${subCmds.join(", ")}` }], isError: true };
        }
        if (subCmds.length === 1) {
          if (message) {
            return { content: [{ type: "text", text: `Cannot combine message with git stash '${subCmds[0]}'. Omit message or use stash push.` }], isError: true };
          }
          gitArgs.push("stash", subCmds[0]);
        } else {
          if ((!paths || !paths.length) && checkSensitiveParentSafe(resolved).blocked) {
            try {
              const includeUntracked = (extraArgs || []).includes("-u");
              const candidateRels = await collectPorcelainPaths(includeUntracked ? "-uall" : "-uno");
              const bulkErr = validateRepoPaths(candidateRels);
              if (bulkErr) {
                return { content: [{ type: "text", text: `git stash blocked: ${bulkErr}` }], isError: true };
              }
            } catch (err) {
              return { content: [{ type: "text", text: `git stash blocked: failed to pre-check sensitive paths (${err?.stderr || err?.message || err})` }], isError: true };
            }
          }
          gitArgs.push("stash", "push", ...(extraArgs || []), ...(message ? ["-m", message] : []));
          if (paths && paths.length) {
            const pathErr = validateRepoPaths(paths);
            if (pathErr) return { content: [{ type: "text", text: `git stash error: ${pathErr}` }], isError: true };
            gitArgs.push("--", ...paths);
          }
        }
      } else if (action === "checkout") {
        if (!branchName) return { content: [{ type: "text", text: "branchName is required for git_action checkout" }], isError: true };
        gitArgs.push("checkout", ...extraArgs, branchName);
      } else if (action === "branch") {
        gitArgs.push("branch", ...extraArgs, ...(branchName ? [branchName] : []));
      }
      try {
        const { stdout, stderr } = await execFileAsync("git", gitArgs, {
          cwd: resolved,
          timeout: 45000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ ok: true, action, stdout: (stdout || "").trim(), stderr: (stderr || "").trim() }, null, 2)
          }]
        };
      } catch (err) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ ok: false, action, error: err?.message, stdout: (err.stdout || "").trim(), stderr: (err.stderr || "").trim() }, null, 2)
          }],
          isError: true
        };
      }
    }
  );

  // 41. Project diagnostics (tsc --noEmit / eslint / node --check)
  server.tool(
    "project_diagnostics",
    "Run static diagnostics on a project directory (auto-detects tsconfig.json -> tsc --noEmit, eslint, or node --check on JS/MJS files) and return structured error lines.",
    {
      projectDir: z.string().describe("Absolute path to project root"),
      kind: z.enum(["auto", "tsc", "eslint", "node_syntax"]).optional().default("auto"),
      timeoutSec: z.number().int().min(5).max(55).optional().default(45)
    },
    async ({ projectDir, kind, timeoutSec }) => {
      const resolved = resolvePathSafe(projectDir);
      audit("project_diagnostics", { resolved, kind });
      try {
        const res = await runProjectDiagnostics({ projectDir: resolved, kind, timeoutMs: timeoutSec * 1000, isSensitivePath: isSensitivePathSafe });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[project_diagnostics error] ${err?.message || err}` }], isError: true };
      }
    }
  );


  // 43. Batch structural outline across up to 40 files (Antigravity quick_outline parity)
  server.tool(
    "batch_outline",
    "Extract structural code outlines across up to 40 files in one MCP round-trip (capped at maxTotalChars to keep context lean).",
    {
      filePaths: z.array(z.string()).min(1).max(40).describe("List of absolute file paths"),
      maxItemsPerFile: z.number().int().min(5).max(200).optional().default(60),
      maxTotalChars: z.number().int().min(1000).max(24000).optional().default(16000)
    },
    async ({ filePaths, maxItemsPerFile, maxTotalChars }) => {
      audit("batch_outline", { count: filePaths.length, maxTotalChars });
      try {
        const res = batchOutlineSafe(filePaths, resolvePathSafe, { maxItemsPerFile, maxTotalChars });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[batch_outline error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // =========================================================================
  // v2.7.0 Efficiency Pack: batch_search, run_checks, project_bootstrap
  // =========================================================================

  // 44. Batch read-only search (pack up to 10 grep / find / git queries in one round-trip)
  server.tool(
    "batch_search",
    "Run up to 10 read-only queries (grep, find, git status/diff_stat/log) in a single MCP round-trip, capped at maxTotalChars.",
    {
      queries: z.array(z.object({
        kind: z.enum(["grep", "find", "git"]),
        rootDir: z.string().describe("Absolute root directory"),
        query: z.string().optional().describe("Pattern for kind='grep'"),
        pattern: z.string().optional().describe("Wildcard for kind='find'"),
        fileGlob: z.string().optional(),
        isRegex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
        contextLines: z.number().int().min(0).max(5).optional(),
        filesOnly: z.boolean().optional(),
        mode: z.enum(["status", "diff_stat", "log"]).optional().describe("Mode for kind='git'"),
        maxResults: z.number().int().min(1).max(100).optional()
      })).min(1).max(10),
      maxTotalChars: z.number().int().min(1000).max(24000).optional().default(16000)
    },
    async ({ queries, maxTotalChars }) => {
      audit("batch_search", { count: queries.length, maxTotalChars });
      try {
        const res = await batchSearchSafe(queries, resolvePathSafe, { maxTotalChars, rgPath: resolveRipgrepPath(config.rgPath || ""), isSensitivePath: isSensitivePathSafe });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[batch_search error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 45. Parallel verification checks (run up to 6 commands concurrently with compact summaries)
  server.tool(
    "run_checks",
    "Run up to 6 verification commands concurrently (UTF-8 PowerShell) and return a compact pass/fail summary.",
    {
      checks: z.array(z.object({
        name: z.string().optional(),
        command: z.string().describe("PowerShell command to execute"),
        cwd: z.string().optional(),
        timeoutSec: z.number().int().min(5).max(55).optional()
      })).min(1).max(6),
      timeoutSec: z.number().int().min(5).max(55).optional().default(45)
    },
    async ({ checks, timeoutSec }) => {
      audit("run_checks", { count: checks.length });
      try {
        const res = await runChecksSafe(checks, resolvePathSafe, { timeoutSec, defaultCwd: getEffectiveDefaultCwd() });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          ...(res && res.allPassed === false ? { isError: true } : {})
        };
      } catch (err) {
        return { content: [{ type: "text", text: `[run_checks error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  function canClientAccessSharedMemory() {
    if (!isToolAllowedForRequest("local_memory")) return false;
    const { memoryPath, sidecarPath, handoffPath } = getMemoryPaths();
    try {
      if (hasRestrictedClientRoots()) {
        resolvePathSafe(memoryPath);
        resolvePathSafe(sidecarPath);
        resolvePathSafe(handoffPath);
      } else {
        assertPathNotSensitiveSafe(memoryPath);
        assertPathNotSensitiveSafe(sidecarPath);
        assertPathNotSensitiveSafe(handoffPath);
      }
    } catch {
      return false;
    }
    if (isSensitivePathSafe(memoryPath) || isSensitivePathSafe(sidecarPath) || isSensitivePathSafe(handoffPath)) {
      return false;
    }
    return true;
  }

  // 46. One-shot project context bootstrap (dir + git + package.json + docs + MEMORY hits)
  server.tool(
    "project_bootstrap",
    "One-shot project context snapshot: top-level files, git status/recent commits, package.json scripts, AGENTS.md/README.md excerpts, and matching MEMORY.md notes.",
    {
      projectDir: z.string().describe("Absolute path to project directory"),
      maxChars: z.number().int().min(2000).max(24000).optional().default(14000)
    },
    async ({ projectDir, maxChars }) => {
      const resolved = resolvePathSafe(projectDir);
      audit("project_bootstrap", { resolved });
      try {
        const allowMem = canClientAccessSharedMemory();
        const { memoryPath, sidecarPath } = allowMem ? getMemoryPaths() : { memoryPath: "", sidecarPath: "" };
        const isSensitiveDeep = (p) => {
          if (isSensitivePathSafe(p)) return true;
          try {
            assertPathNotSensitiveSafe(p);
            return false;
          } catch {
            return true;
          }
        };
        const res = await projectBootstrapSafe(resolved, { memoryPath, sidecarPath, maxChars, resolvePathSafe, isSensitivePath: isSensitiveDeep });
        if (updateState.updateAvailable) {
          res.updateNotice = `New Gemini Local Master Hub v${updateState.latest} is available (current v${HUB_VERSION}). Update via 'git pull' or ${updateState.releaseUrl}`;
        }
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[project_bootstrap error] ${err?.message || err}` }], isError: true };
      }
    }
  );


  // Central MCP middleware:
  // 1) Trim per-tool JSON-Schema $schema boilerplate from tools/list
  // 2) Wrap tools/call for OS capability guard, Read-Only / Disable-Shell policy, Secret Shield redaction & structured JSONL audit
  const WINDOWS_ONLY_OCR_TOOLS = new Set(["desktop_ocr_find", "desktop_find_image"]);
  const CUA_TOOLS = new Set([
    "desktop_list_windows", "desktop_get_window_state", "desktop_get_desktop_state",
    "desktop_bring_to_front", "desktop_click", "desktop_drag", "desktop_type_text",
    "desktop_hotkey", "desktop_scroll", "desktop_clipboard", "desktop_run_steps",
    "desktop_window_control", "browser_cua"
  ]);
  const READ_ONLY_ANNOTATION_TOOLS = new Set([
    "list_dir", "read_file", "find_files", "grep_search", "code_outline",
    "batch_read", "batch_outline", "batch_search", "project_bootstrap", "git_inspect",
    "system_inspect",
    "list_antigravity_conversations", "read_conversation_transcript",
    "get_task_status", "list_tasks",
    "desktop_list_windows", "desktop_get_window_state", "desktop_get_desktop_state"
  ]);
  const NON_DESTRUCTIVE_MIXED_TOOLS = new Set([
    "run_checks", "project_diagnostics", "local_memory", "mcp_hub",
    "run_pipeline", "terminal_session", "browser_ask_user",
    "desktop_bring_to_front", "desktop_clipboard",
    "wait_task", "desktop_ocr_find", "desktop_find_image", "vision_inspect"
  ]);
  const handlers = server.server?._requestHandlers;
  if (!(handlers instanceof Map)) {
    throw new Error("Fatal security error: MCP SDK internal _requestHandlers Map is unavailable; refusing to start without security middleware (fail-closed).");
  }
  {
    const origList = handlers.get("tools/list");
    if (typeof origList === "function") {
      handlers.set("tools/list", async (request, extra) => {
        const res = await origList(request, extra);
        for (const t of res?.tools || []) {
          if (t?.inputSchema && typeof t.inputSchema === "object") delete t.inputSchema.$schema;
          if (t?.name && !t.annotations) {
            if (READ_ONLY_ANNOTATION_TOOLS.has(t.name)) {
              t.annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
            } else if (NON_DESTRUCTIVE_MIXED_TOOLS.has(t.name)) {
              t.annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
            } else {
              t.annotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
            }
          }
        }
        return res;
      });
    } else if (handlers instanceof Map) {
      try { server.server?.registerCapabilities?.({ tools: {} }); } catch {}
      handlers.set("tools/list", async () => ({ tools: [] }));
    }
    const origCall = handlers?.get("tools/call");
    if (handlers instanceof Map) {
      handlers.set("tools/call", async (request, extra) => {
        syncConfigFromDiskIfChanged();
        const toolName = String(request?.params?.name || "");
        const toolArgs = (request?.params?.arguments && typeof request.params.arguments === "object" && !Array.isArray(request.params.arguments))
          ? request.params.arguments
          : {};
        const t0 = Date.now();

        if (!registeredToolNames.includes(toolName)) {
          const isKnownHubTool = Object.values(TOOL_GROUPS).some((arr) => arr.includes(toolName));
          if (isKnownHubTool && !isToolAllowedForRequest(toolName)) {
            const msg = `[Permission denied] Tool "${toolName}" is not enabled for client "${requestClientId}". Enable it in the Permission Center to allow access.`;
            auditLogger.log(toolName, { blocked: msg, clientId: requestClientId }, { ok: false, durationMs: Date.now() - t0, blockedBy: "client_permission", principal: requestPrincipal });
            return { content: [{ type: "text", text: msg }], isError: true };
          }
          const suggestions = suggestClosestTools(toolName, registeredToolNames, 3);
          const hint = suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : "";
          const msg = `Unknown tool "${toolName}".${hint}`;
          auditLogger.log(toolName || "(empty)", { unknownTool: true, suggestions }, { ok: false, durationMs: Date.now() - t0, principal: requestPrincipal });
          return { content: [{ type: "text", text: msg }], isError: true };
        }

        if (!IS_WIN && WINDOWS_ONLY_OCR_TOOLS.has(toolName) && !(toolName === "desktop_ocr_find" && toolArgs?.imagePath)) {
          const msg = `[Platform capability] "${toolName}" uses Windows WinRT OCR / .NET imaging and requires Windows 10/11. All code, search, shell, script, multi-agent dispatch, DevTools browser, OAuth 2.1, and memory tools work natively on ${process.platform}.`;
          auditLogger.log(toolName, { unsupportedPlatform: process.platform }, { ok: false, durationMs: Date.now() - t0, blockedBy: "platform", principal: requestPrincipal });
          return { content: [{ type: "text", text: msg }], isError: true };
        }
        if (!IS_WIN && CUA_TOOLS.has(toolName) && (!config.cuaDriverPath || !fs.existsSync(config.cuaDriverPath))) {
          const msg = `[Platform capability] "${toolName}" requires cua-driver (configured in config.json -> cuaDriverPath). On ${process.platform}, use browser_devtools for browser automation or configure a compatible cua-driver binary.`;
          auditLogger.log(toolName, { missingCuaDriver: process.platform }, { ok: false, durationMs: Date.now() - t0, blockedBy: "platform", principal: requestPrincipal });
          return { content: [{ type: "text", text: msg }], isError: true };
        }

        if (!isToolAllowedForRequest(toolName)) {
          const msg = `[Permission denied] Tool "${toolName}" is not enabled for client "${requestClientId}". Enable it in the Permission Center to allow access.`;
          auditLogger.log(toolName, { blocked: msg, clientId: requestClientId }, { ok: false, durationMs: Date.now() - t0, blockedBy: "client_permission", principal: requestPrincipal });
          return { content: [{ type: "text", text: msg }], isError: true };
        }

        const policyCheck = evaluateToolPolicy(toolName, toolArgs, {
          readOnlyMode: Boolean(config.readOnlyMode || requestPolicyOverrides.readOnlyMode),
          disableShell: Boolean(config.disableShell || requestPolicyOverrides.disableShell),
          securityProfile: mergeSecurityProfile(config.securityProfile, requestPolicyOverrides.securityProfile),
          pauseWrites: Boolean(config.pauseWrites || requestPolicyOverrides.pauseWrites)
        });
        if (!policyCheck.allowed) {
          auditLogger.log(toolName, { blocked: policyCheck.reason }, { ok: false, durationMs: Date.now() - t0, blockedBy: "policy", principal: requestPrincipal });
          return { content: [{ type: "text", text: policyCheck.reason }], isError: true };
        }

        const lockSlot = config.disableResourceLock ? null : resolveResourceLockSlot(toolName, toolArgs);
        const lockLease = resourceLocker.acquire(lockSlot, requestClientId, toolName, {
          stickyMs: Number(config.resourceLockStickyMs) || 15000
        });
        if (!lockLease.acquired) {
          auditLogger.log(toolName, { lockSlot, owner: lockLease.owner, ownerTool: lockLease.ownerTool }, { ok: false, durationMs: Date.now() - t0, blockedBy: "resource_lock", principal: requestPrincipal });
          return { content: [{ type: "text", text: lockLease.message }], isError: true };
        }

        const callId = `c_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
        const argsSummary = summarizeLiveArgs(toolName, toolArgs);
        const callCtx = {
          toolName,
          detail: null,
          clientId: requestClientId,
          principal: requestPrincipal,
          callId,
          allowedRoots: Array.isArray(requestPolicyOverrides.allowedRoots)
            ? requestPolicyOverrides.allowedRoots
            : null
        };
        inFlightCalls.set(callId, {
          callId,
          clientId: requestClientId,
          principal: requestPrincipal,
          toolName,
          argsSummary,
          startedAt: new Date(t0).toISOString(),
          startedMs: t0
        });
        recordClientPresence(requestClientId, requestPrincipal, "tool_start", toolName);
        emitLiveEvent("call_start", { callId, clientId: requestClientId, toolName, argsSummary });
        let rawRes;
        try {
          if (typeof origCall !== "function") {
            rawRes = { content: [{ type: "text", text: `[Permission denied] No tools are enabled for client "${requestClientId}".` }], isError: true };
          } else {
            rawRes = await mcpCallContext.run(callCtx, () => origCall(request, extra));
          }
        } catch (err) {
          const callDurationMs = Date.now() - t0;
          recordClientPresence(requestClientId, requestPrincipal, "tool_error", toolName);
          recentActivity.unshift({
            callId,
            ts: new Date().toISOString(),
            clientId: requestClientId,
            principal: requestPrincipal,
            toolName,
            argsSummary,
            ok: false,
            durationMs: callDurationMs,
            redactedCount: 0
          });
          if (recentActivity.length > MAX_RECENT_ACTIVITY) recentActivity.length = MAX_RECENT_ACTIVITY;
          emitLiveEvent("call_end", { callId, clientId: requestClientId, toolName, ok: false, durationMs: callDurationMs });
          auditLogger.log(toolName, callCtx.detail ?? { argKeys: Object.keys(toolArgs).slice(0, 12), error: String(err?.message || err).slice(0, 300) }, {
            ok: false,
            durationMs: callDurationMs,
            redactedCount: 0,
            principal: requestPrincipal
          });
          throw err;
        } finally {
          inFlightCalls.delete(callId);
          lockLease.release();
        }
        const shieldOn = config.secretShield !== false;
        const { result, redactedCount } = redactMcpToolResult(rawRes, { enabled: shieldOn });
        const callDurationMs = Date.now() - t0;
        const callOk = !result?.isError;
        if (!callOk) recordClientPresence(requestClientId, requestPrincipal, "tool_error", toolName);
        recentActivity.unshift({
          callId,
          ts: new Date().toISOString(),
          clientId: requestClientId,
          principal: requestPrincipal,
          toolName,
          argsSummary,
          ok: callOk,
          durationMs: callDurationMs,
          redactedCount
        });
        if (recentActivity.length > MAX_RECENT_ACTIVITY) recentActivity.length = MAX_RECENT_ACTIVITY;
        emitLiveEvent("call_end", { callId, clientId: requestClientId, toolName, ok: callOk, durationMs: callDurationMs });
        auditLogger.log(toolName, callCtx.detail ?? { argKeys: Object.keys(toolArgs).slice(0, 12) }, {
          ok: callOk,
          durationMs: callDurationMs,
          redactedCount,
          principal: requestPrincipal
        });

        // Collapse multiple text blocks from underlying tools/bridges into one single text block so clients displaying only the last text block never drop prior content
        if (Array.isArray(result?.content)) {
          let textBlockCount = 0;
          for (const b of result.content) {
            if (b?.type === "text" && typeof b.text === "string") textBlockCount++;
          }
          if (textBlockCount > 1) {
            const parts = [];
            const others = [];
            for (const b of result.content) {
              if (b?.type === "text" && typeof b.text === "string") {
                if (b.text.length > 0) parts.push(b.text);
              } else if (b) {
                others.push(b);
              }
            }
            result.content = [
              ...(parts.length ? [{ type: "text", text: parts.join("\n\n") }] : []),
              ...others
            ];
          }
        }

        const allowSharedMemoryForCall = config.sharedMemorySync !== false && mcpCallContext.run(callCtx, () => canClientAccessSharedMemory());
        if (allowSharedMemoryForCall) {
          try {
            const actionLower = String(toolArgs?.action || "").toLowerCase();
            if (!result?.isError) {
              if (toolName === "local_memory" && actionLower === "read") {
                memorySync.markClientSynced(requestClientId);
              } else {
                const handoffSummary = summarizeToolHandoff(toolName, toolArgs);
                if (handoffSummary) {
                  memorySync.recordHandoff({ clientId: requestClientId, toolName, summary: handoffSummary });
                }
              }
            }
            const isReadOnlyClient = Boolean(
              config.readOnlyMode ||
              requestPolicyOverrides.readOnlyMode ||
              mergeSecurityProfile(config.securityProfile, requestPolicyOverrides.securityProfile) === "readonly"
            );
            if (!extra?.__hubInternal && !isReadOnlyClient && !(toolName === "local_memory" && actionLower === "read")) {
              const rawSyncNote = memorySync.consumeDeltaForClient(requestClientId);
              const syncNote = rawSyncNote ? redactSecrets(rawSyncNote, { enabled: shieldOn }).text : "";
              if (syncNote && Array.isArray(result?.content)) {
                const firstIdx = result.content.findIndex((b) => b?.type === "text" && typeof b.text === "string");
                if (firstIdx >= 0) {
                  const txt = result.content[firstIdx].text;
                  const trimmed = txt.trim();
                  let mergedText = `${txt}\n\n${syncNote}`;
                  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
                    try {
                      const obj = JSON.parse(trimmed);
                      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
                        mergedText = JSON.stringify({ ...obj, _sharedMemorySync: syncNote }, null, 2);
                      }
                    } catch {}
                  } else if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
                    mergedText = null;
                  }
                  if (mergedText !== null) {
                    result.content = result.content.map((b, idx) => (idx === firstIdx ? { ...b, text: mergedText } : b));
                  } else {
                    result.content = [...result.content, { type: "text", text: syncNote }];
                  }
                } else {
                  result.content = [...result.content, { type: "text", text: syncNote }];
                }
              }
            }
          } catch {}
        }

        // One-time-per-6h lightweight update notice in MCP tool output + trigger panel update modal
        if (!extra?.__hubInternal && shouldPromptUpdate()) {
          try {
            const lastNotif = clientUpdateNotifiedAt.get(requestClientId) || 0;
            if (Date.now() - lastNotif > 6 * 60 * 60 * 1000) {
              if (clientUpdateNotifiedAt.size >= 256 && !clientUpdateNotifiedAt.has(requestClientId)) {
                const oldest = clientUpdateNotifiedAt.keys().next().value;
                if (oldest !== undefined) clientUpdateNotifiedAt.delete(oldest);
              }
              clientUpdateNotifiedAt.set(requestClientId, Date.now());
              const st = getUpdateStatus();
              try { adminConsoleHandle?.notifyUpdateAvailable?.(st, requestClientId); } catch {}
              const updNote = `[Gemini Hub 更新提醒] 发现新版本 v${st.latest}（当前 v${st.current}），已在本地控制面板弹出更新窗口（可选择「立即更新」或「暂不更新」）。发布页: ${st.releaseUrl}`;
              if (Array.isArray(result?.content)) {
                const firstIdx = result.content.findIndex((b) => b?.type === "text" && typeof b.text === "string");
                if (firstIdx >= 0) {
                  const txt = result.content[firstIdx].text;
                  const trimmed = txt.trim();
                  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
                    try {
                      const obj = JSON.parse(trimmed);
                      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
                        result.content = result.content.map((b, idx) => (idx === firstIdx ? { ...b, text: JSON.stringify({ ...obj, _updateNotice: updNote }, null, 2) } : b));
                      } else {
                        result.content = [...result.content, { type: "text", text: updNote }];
                      }
                    } catch {
                      result.content = result.content.map((b, idx) => (idx === firstIdx ? { ...b, text: `${txt}\n\n${updNote}` } : b));
                    }
                  } else if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
                    result.content = [...result.content, { type: "text", text: updNote }];
                  } else {
                    result.content = result.content.map((b, idx) => (idx === firstIdx ? { ...b, text: `${txt}\n\n${updNote}` } : b));
                  }
                }
              }
            }
          } catch {}
        }

        return result;
      });
    }
  }

  return server;
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

const AUTH_FAIL_WINDOW_MS = 60_000;
const AUTH_FAIL_MAX = 30;
const AUTH_FAIL_MAX_KEYS = 500;
const authFailMap = new Map();

function getClientIp(req) {
  const remote = req.socket?.remoteAddress || "unknown";
  const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  const tunnelModeLower = String(config.tunnelMode || "").trim().toLowerCase();
  const behindCloudflare = config.trustCloudflareHeaders === true || tunnelModeLower.startsWith("cloudflare");
  if (isLoopback && config.trustProxyHeaders !== false && behindCloudflare) {
    // Only trust Cloudflare Tunnel's cf-connecting-ip when running behind Cloudflare Tunnel; ignore spoofable headers otherwise
    const cfIp = req.headers["cf-connecting-ip"];
    if (typeof cfIp === "string" && cfIp.trim()) return `cf:${cfIp.trim().slice(0, 64)}`;
  }
  return remote;
}

function isAuthRateLimited(ip) {
  const now = Date.now();
  const rec = authFailMap.get(ip);
  if (!rec) return false;
  if (now - rec.windowStart > AUTH_FAIL_WINDOW_MS) {
    authFailMap.delete(ip);
    return false;
  }
  return rec.count > AUTH_FAIL_MAX;
}

function recordAuthFailure(ip) {
  const now = Date.now();
  if (authFailMap.size >= AUTH_FAIL_MAX_KEYS && !authFailMap.has(ip)) {
    for (const [k, rec] of authFailMap) {
      if (now - rec.windowStart > AUTH_FAIL_WINDOW_MS) authFailMap.delete(k);
    }
    if (authFailMap.size >= AUTH_FAIL_MAX_KEYS) {
      const oldestKey = authFailMap.keys().next().value;
      if (oldestKey !== undefined) authFailMap.delete(oldestKey);
    }
  }
  let rec = authFailMap.get(ip);
  if (!rec || now - rec.windowStart > AUTH_FAIL_WINDOW_MS) {
    rec = { count: 1, windowStart: now };
  } else {
    rec.count += 1;
  }
  authFailMap.set(ip, rec);
  return rec.count > AUTH_FAIL_MAX;
}

function summarizeToolHandoff(toolName, args = {}) {
  const action = String(args?.action || "").toLowerCase();
  if (toolName === "edit_file" || toolName === "write_file") {
    return args?.filePath ? String(args.filePath) : null;
  }
  if (toolName === "batch_edit") {
    const files = Array.isArray(args?.edits) ? args.edits.map((e) => e?.filePath || e?.path).filter(Boolean) : [];
    return files.length ? `${files.slice(0, 4).join(", ")}${files.length > 4 ? ` (+${files.length - 4})` : ""}` : "multi-file edit";
  }
  if (toolName === "fs_manage" && ["mkdir", "copy", "move", "delete", "restore_backup", "restore_checkpoint"].includes(action)) {
    const srcPart = args?.checkpointId || args?.targetPath || args?.sourcePath || args?.path || "";
    const dstPart = (action === "copy" || action === "move") && args?.destPath ? ` -> ${args.destPath}` : "";
    return `${action} ${srcPart}${dstPart}`.trim();
  }
  if (toolName === "git_action") {
    return `${action || "op"} in ${args?.repoDir || args?.cwd || DEFAULT_CWD}${args?.message ? ` ("${String(args.message).slice(0, 60)}")` : ""}`;
  }
  if (toolName === "cocos_build") {
    return `platform=${args?.platform || "default"} project=${args?.projectDir || args?.projectPath || ""}`.trim();
  }
  if (toolName === "dispatch_agent" && action === "run") {
    return `agent=${args?.agent || "auto"} cwd=${args?.workspaceDir || args?.cwd || DEFAULT_CWD}`;
  }
  if (toolName === "dispatch_antigravity" || toolName === "dispatch_gemini_cli") {
    return `cwd=${args?.workspaceDir || args?.cwd || DEFAULT_CWD} prompt="${String(args?.prompt || "").slice(0, 70)}"`;
  }
  if (toolName === "local_memory" && action === "append") {
    return `appended shared note (${String(args?.entry || "").slice(0, 80)})`;
  }
  return null;
}

function resolveAuthorizedClient(req, pathname) {
  const authHeader = req.headers["authorization"] || "";
  const clientPaths = (config.clientPaths && typeof config.clientPaths === "object") ? config.clientPaths : null;
  let matched = null;
  let pathMatchedAnyClient = false;

  if (clientPaths) {
    for (const [rawId, entry] of Object.entries(clientPaths)) {
      const clientId = String(rawId || "").trim();
      if (!clientId) continue;
      const clientPath = typeof entry === "string" ? entry : (entry && typeof entry.path === "string" ? entry.path : "");
      if (!clientPath) continue;
      const pathOk = timingSafeEqualStr(pathname, clientPath);
      if (pathOk) {
        pathMatchedAnyClient = true;
      }
      if (pathOk && !matched) {
        const expectedBearer = (typeof entry === "object" && entry?.bearerToken) ? entry.bearerToken : config.bearerToken;
        const needBearer = (typeof entry === "object" && typeof entry?.requireBearerHeader === "boolean")
          ? entry.requireBearerHeader
          : Boolean(config.requireBearerHeader);
        if (!needBearer || timingSafeEqualStr(authHeader, `Bearer ${expectedBearer}`)) {
          const isObj = typeof entry === "object" && entry !== null;
          const expMs = isObj && entry.expiresAt ? Date.parse(entry.expiresAt) : NaN;
          const isExpired = Number.isFinite(expMs) && expMs <= Date.now();
          matched = {
            authorized: true,
            clientId,
            principal: `client:${clientId}`,
            policyOverrides: isObj
              ? {
                  readOnlyMode: Boolean(entry.readOnlyMode || isExpired),
                  disableShell: Boolean(entry.disableShell || isExpired),
                  ...(isExpired
                    ? { securityProfile: "readonly" }
                    : (entry.securityProfile ? { securityProfile: String(entry.securityProfile) } : {})),
                  ...(entry.pauseWrites !== undefined ? { pauseWrites: Boolean(entry.pauseWrites) } : {}),
                  ...(Array.isArray(entry.enabledToolGroups) ? { enabledToolGroups: entry.enabledToolGroups } : {}),
                  ...(Array.isArray(entry.enabledTools) ? { enabledTools: entry.enabledTools } : {}),
                  ...(Array.isArray(entry.allowedRoots) ? { allowedRoots: entry.allowedRoots } : {})
                }
              : {}
          };
        }
      }
    }
  }

  if (matched) return matched;
  // Do not fall through to legacy:secretPath if a configured clientPaths entry explicitly matched this path and rejected auth
  if (pathMatchedAnyClient) {
    return { authorized: false, clientId: null, principal: null, policyOverrides: {} };
  }

  if (timingSafeEqualStr(pathname, config.secretPath)) {
    if (!config.requireBearerHeader || timingSafeEqualStr(authHeader, `Bearer ${config.bearerToken}`)) {
      return {
        authorized: true,
        clientId: "legacy",
        principal: "legacy:secretPath",
        policyOverrides: {}
      };
    }
  }
  return { authorized: false, clientId: null, principal: null, policyOverrides: {} };
}

function resolveEffectiveAuthMode(cfg = config) {
  const m = String(cfg?.authMode || "").trim().toLowerCase();
  if (m === "oauth2" || m === "dual") return m;
  return "legacy";
}

const httpServer = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Invalid request URL or Host header" }));
    return;
  }
  syncConfigFromDiskIfChanged();
  const authMode = resolveEffectiveAuthMode(config);

  const corsApplied = applyCorsHeaders(req, res, config.allowedOrigins || []);
  if (req.method === "OPTIONS") {
    if (corsApplied) {
      res.writeHead(204);
      res.end();
    } else {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Origin not allowed" }));
    }
    return;
  }

  if (url.pathname === "/health" && req.method === "GET") {
    const mcpPort = config.port || 28790;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      service: "gemini-local-master-hub",
      version: HUB_VERSION,
      platform: process.platform,
      authMode,
      secretShield: config.secretShield !== false,
      sensitivePathGuard: config.sensitivePathGuard !== false,
      readOnlyMode: Boolean(config.readOnlyMode),
      disableShell: Boolean(config.disableShell),
      securityProfile: config.securityProfile || "power",
      pauseWrites: Boolean(config.pauseWrites),
      enabledToolGroups: normalizeToolGroups(config.enabledToolGroups) || ALL_TOOL_GROUP_NAMES,
      cuaSocket: getCuaStatus().attachedSocket || null,
      win32DesktopFallback: canUseWin32DesktopFallback(),
      multiClientCount: (config.clientPaths && typeof config.clientPaths === "object") ? Object.keys(config.clientPaths).length : 0,
      sharedMemorySync: config.sharedMemorySync !== false,
      activeLocks: resourceLocker.getLocks(),
      adminPort: config.disableAdminConsole ? null : (config.adminPort || (mcpPort + 1))
    }));
    return;
  }

  const clientIp = getClientIp(req);
  if (isAuthRateLimited(clientIp)) {
    res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "60" });
    res.end(JSON.stringify({ error: "Too Many Requests" }));
    return;
  }

  // OAuth 2.1 Discovery, DCR, PIN Approval & Token endpoints (active when authMode === 'oauth2' or 'dual')
  if (authMode === "oauth2" || authMode === "dual") {
    if ((url.pathname === "/oauth/register" || url.pathname === "/oauth/authorize" || url.pathname === "/oauth/token") && req.method === "POST") {
      if (isAuthRateLimited(clientIp)) {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "60" });
        res.end(JSON.stringify({ error: "Too Many Requests" }));
        return;
      }
      if (url.pathname === "/oauth/register" && recordAuthFailure(clientIp)) {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "60" });
        res.end(JSON.stringify({ error: "Too Many Requests" }));
        return;
      }
    }
    try {
      const handled = await oauth2.handleOAuthHttp(req, res, url);
      if (handled) {
        if (req.method === "POST" && (url.pathname === "/oauth/authorize" || url.pathname === "/oauth/token") && (res.statusCode === 400 || res.statusCode === 401 || res.statusCode === 403)) {
          recordAuthFailure(clientIp);
        }
        return;
      }
    } catch (err) {
      audit("oauth_http_error", err?.message || String(err), { ok: false });
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "server_error" }));
      }
      return;
    }
  }

  let effectivePathname = url.pathname;
  let openApiSubRoute = null;
  if (effectivePathname.endsWith("/openapi.json") && effectivePathname.length > "/openapi.json".length) {
    effectivePathname = effectivePathname.slice(0, -"/openapi.json".length);
    openApiSubRoute = { kind: "spec" };
  } else {
    const restIdx = effectivePathname.lastIndexOf("/rest/");
    if (restIdx > 0) {
      const rawTool = effectivePathname.slice(restIdx + "/rest/".length).trim();
      let restTool = "";
      try { restTool = decodeURIComponent(rawTool); } catch { restTool = ""; }
      if (restTool && /^[a-zA-Z0-9._-]{1,80}$/.test(restTool)) {
        effectivePathname = effectivePathname.slice(0, restIdx);
        openApiSubRoute = { kind: "call", toolName: restTool };
      }
    }
  }

  let requestPrincipal = null;
  let requestClientId = "legacy";
  let requestPolicyOverrides = {};
  if (authMode === "oauth2" || (authMode === "dual" && effectivePathname === "/mcp")) {
    if (effectivePathname === "/mcp") {
      const oauthCheck = oauth2.verifyBearerToken(req.headers["authorization"]);
      if (!oauthCheck.ok) {
        recordAuthFailure(clientIp);
        oauth2.sendWwwAuthenticate401(req, res, oauthCheck.expired ? "Access token expired" : "Bearer access token required");
        return;
      }
      const oauthIdHash = deriveOAuthClientBucketId(oauthCheck.client_id);
      requestClientId = `oauth_${oauthIdHash}`;
      requestPrincipal = `oauth:${oauthCheck.client_name || oauthCheck.client_id}`;
      if (config.oauthReadOnly) {
        requestPolicyOverrides = { readOnlyMode: true, disableShell: true };
      }
    } else {
      const limited = recordAuthFailure(clientIp);
      res.writeHead(
        limited ? 429 : 403,
        limited ? { "Content-Type": "application/json", "Retry-After": "60" } : { "Content-Type": "application/json" }
      );
      res.end(JSON.stringify({ error: limited ? "Too Many Requests" : "Forbidden" }));
      return;
    }
  } else {
    const authRes = resolveAuthorizedClient(req, effectivePathname);
    if (authRes.authorized) {
      requestPrincipal = authRes.principal;
      requestClientId = authRes.clientId;
      requestPolicyOverrides = authRes.policyOverrides;
    } else {
      const limited = recordAuthFailure(clientIp);
      res.writeHead(
        limited ? 429 : 403,
        limited ? { "Content-Type": "application/json", "Retry-After": "60" } : { "Content-Type": "application/json" }
      );
      res.end(JSON.stringify({ error: limited ? "Too Many Requests" : "Forbidden" }));
      return;
    }
  }

  // OpenAPI 3.1 facade: GET <authorizedBase>/openapi.json & POST <authorizedBase>/rest/<toolName>
  if (openApiSubRoute?.kind === "spec" && req.method === "GET") {
    const reqGroupsRaw = url.searchParams.get("groups");
    let specOverrides = { ...requestPolicyOverrides };
    const globalSpecGroups = normalizeToolGroups(config.enabledToolGroups);
    const clientSpecGroups = requestPolicyOverrides.enabledToolGroups !== undefined
      ? normalizeToolGroups(requestPolicyOverrides.enabledToolGroups)
      : null;
    let baseAllowed = globalSpecGroups;
    if (requestPolicyOverrides.enabledToolGroups !== undefined) {
      const gBase = globalSpecGroups !== null ? globalSpecGroups : ALL_TOOL_GROUP_NAMES;
      baseAllowed = clientSpecGroups ? clientSpecGroups.filter((g) => gBase.includes(g)) : [];
    }
    let emptyIntersection = Array.isArray(baseAllowed) && baseAllowed.length === 0;
    if (!emptyIntersection && reqGroupsRaw && reqGroupsRaw.trim()) {
      const requested = normalizeToolGroups(reqGroupsRaw.split(","));
      if (!requested || requested.length === 0) {
        emptyIntersection = true;
      } else if (baseAllowed !== null) {
        const inter = requested.filter((g) => baseAllowed.includes(g));
        if (!inter.length) emptyIntersection = true;
        else specOverrides.enabledToolGroups = inter;
      } else {
        specOverrides.enabledToolGroups = requested;
      }
    }
    const server = createMcpServer({
      principal: requestPrincipal,
      clientId: requestClientId,
      policyOverrides: specOverrides
    });
    try {
      const listHandler = server.server?._requestHandlers?.get("tools/list");
      const listRes = emptyIntersection
        ? { tools: [] }
        : (typeof listHandler === "function" ? await listHandler({ method: "tools/list", params: {} }, {}) : { tools: [] });
      const rawHost = String(req.headers.host || "").split(",")[0].trim();
      const configuredPublicDomain = String(config.publicDomain || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
      const validPublicDomain = configuredPublicDomain && configuredPublicDomain.toLowerCase() !== "mcp.example.com" ? configuredPublicDomain : "";
      const isValidHostSyntax = rawHost && !/[\s/\\@]/.test(rawHost) && /^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.test(rawHost);
      const extraAllowedSpecHosts = Array.isArray(config.oauthAllowedPublicHosts)
        ? config.oauthAllowedPublicHosts.map((h) => String(h || "").trim().toLowerCase()).filter(Boolean)
        : [];
      const rawHostLower = rawHost.toLowerCase();
      const rawHostNoPort = rawHostLower.replace(/:\d+$/, "");
      const validDomainLower = validPublicDomain ? validPublicDomain.toLowerCase() : "";
      const isTrustedSpecHost = isValidHostSyntax && (
        /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(rawHost) ||
        (validDomainLower && (rawHostLower === validDomainLower || rawHostNoPort === validDomainLower)) ||
        extraAllowedSpecHosts.includes(rawHostLower) ||
        extraAllowedSpecHosts.includes(rawHostNoPort) ||
        /\.(?:trycloudflare\.com|ngrok-free\.app|ngrok-free\.dev|ngrok\.app|ngrok\.dev|ngrok\.io|ts\.net)(?::\d+)?$/i.test(rawHost)
      );
      const safeHost = isTrustedSpecHost
        ? rawHost
        : (validPublicDomain || `127.0.0.1:${config.port || 28790}`);
      const isLoopbackReq = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(safeHost);
      const trustedForwardedProto = (!isLoopbackReq && isTrustedSpecHost) ? req.headers["x-forwarded-proto"] : "";
      const rawProto = String(trustedForwardedProto || (isLoopbackReq ? "http" : "https")).split(",")[0].trim().toLowerCase();
      const proto = (rawProto === "https" || rawProto === "http") ? rawProto : "https";
      const maxOps = Number(url.searchParams.get("maxOps") || 30);
      const clientEntryForSpec = config.clientPaths?.[requestClientId];
      const needBearerForSpec = (typeof clientEntryForSpec === "object" && typeof clientEntryForSpec?.requireBearerHeader === "boolean")
        ? clientEntryForSpec.requireBearerHeader
        : Boolean(config.requireBearerHeader);
      const spec = buildOpenApiSpec({
        tools: listRes?.tools || [],
        serverUrl: `${proto}://${safeHost}${effectivePathname}/rest`,
        version: HUB_VERSION,
        maxOps,
        authMode,
        requireBearerHeader: needBearerForSpec
      });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(spec, null, 2));
    } finally {
      server.close().catch(() => {});
    }
    return;
  }

  if (openApiSubRoute?.kind === "call" && req.method === "POST") {
    const MAX_BODY_BYTES = 10 * 1024 * 1024;
    const chunks = [];
    let totalBytes = 0;
    try {
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Payload Too Large (max 10MB)" }));
          return;
        }
        chunks.push(chunk);
      }
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Request stream error" }));
      return;
    }
    let body = {};
    const rawStr = Buffer.concat(chunks).toString("utf8").trim();
    if (rawStr) {
      try { body = JSON.parse(rawStr); } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid JSON" }));
        return;
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "JSON body must be an object" }));
        return;
      }
    }
    const server = createMcpServer({
      principal: requestPrincipal,
      clientId: requestClientId,
      policyOverrides: requestPolicyOverrides
    });
    try {
      const callHandler = server.server?._requestHandlers?.get("tools/call");
      const out = await callHandler({ method: "tools/call", params: { name: openApiSubRoute.toolName, arguments: body || {} } }, {});
      const text = (out?.content || []).filter((c) => c?.type === "text").map((c) => c.text).join("\n");
      const status = out?.isError ? (text.includes("423 Locked") ? 423 : 400) : 200;
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: !out?.isError, tool: openApiSubRoute.toolName, text, content: out?.content || [] }));
    } catch (err) {
      audit("openapi_rest_error", err?.message || String(err), { ok: false });
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Internal tool execution error" }));
    } finally {
      server.close().catch(() => {});
    }
    return;
  }

  if (openApiSubRoute) {
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Method Not Allowed for OpenAPI/REST route" }));
    return;
  }

  if (req.method === "POST") {
    const MAX_BODY_BYTES = 10 * 1024 * 1024;
    const chunks = [];
    let totalBytes = 0;
    try {
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Payload Too Large (max 10MB)" }));
          return;
        }
        chunks.push(chunk);
      }
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Request stream error" }));
      }
      return;
    }

    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON" }));
      return;
    }

    recordClientPresence(requestClientId, requestPrincipal, body?.method === "initialize" ? "connect" : (body?.method || "connect"));

    const server = createMcpServer({
      principal: requestPrincipal,
      clientId: requestClientId,
      policyOverrides: requestPolicyOverrides
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      audit("http_error", err?.message || String(err), { ok: false });
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal MCP transport error" }));
      }
    }
    return;
  }

  res.writeHead(405, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Method Not Allowed (stateless Streamable HTTP MCP)" }));
});

httpServer.keepAliveTimeout = 65_000;
httpServer.headersTimeout = 66_000;
httpServer.requestTimeout = 620_000;

function maskSecretPath(p) {
  if (!p || p.length <= 10) return "/***";
  return `${p.slice(0, 9)}****`;
}

let fatalExiting = false;
process.on("uncaughtException", (err) => {
  console.error("[gemini-local-master-hub] Uncaught exception:", err?.stack || err);
  try { audit("uncaught_exception", err?.message || String(err)); } catch {}
  if (fatalExiting) return;
  fatalExiting = true;
  for (const [taskId, child] of taskProcesses.entries()) {
    try { killProcessTreeBestEffort(child?.pid, child); } catch {}
    taskProcesses.delete(taskId);
  }
  const cleanup = Promise.allSettled([
    Promise.resolve().then(() => mcpHub.closeAll()),
    Promise.resolve().then(() => terminalSessions.closeAll()),
    Promise.resolve().then(() => closeWin32DesktopWorker()),
    Promise.resolve().then(() => closeCuaBridge()),
    Promise.resolve().then(() => closeDevtoolsBridge())
  ]);
  const exitTimer = setTimeout(() => process.exit(1), 450);
  if (typeof exitTimer.unref === "function") exitTimer.unref();
  cleanup.finally(() => {
    clearTimeout(exitTimer);
    process.exit(1);
  });
});

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
  console.error("[gemini-local-master-hub] Unhandled rejection:", msg);
  try { audit("unhandled_rejection", msg.slice(0, 500)); } catch {}
});

let adminConsoleHandle = null;

if (IS_STDIO_MODE) {
  (async () => {
    await mcpHub.warmDirectServers().catch(() => {});
    const stdioServer = createMcpServer({ principal: "stdio" });
    const stdioTransport = new StdioServerTransport();
    await stdioServer.connect(stdioTransport);
    console.error(`[gemini-local-master-hub] Running in stdio MCP mode (v${HUB_VERSION}, ${process.platform})`);
  })().catch((err) => {
    console.error("[gemini-local-master-hub] Failed to start stdio MCP transport:", err?.stack || err);
    process.exit(1);
  });
} else {
  const listenHost = config.host || "127.0.0.1";
  const listenPort = config.port || 28790;
  httpServer.on("error", (err) => {
    try { audit("http_server_error", { code: err?.code, message: err?.message }); } catch {}
    if (err?.code === "EADDRINUSE") {
      console.error(`[gemini-local-master-hub] Port ${listenHost}:${listenPort} is already in use. Exiting with code ${EADDRINUSE_EXIT_CODE}.`);
      process.exit(EADDRINUSE_EXIT_CODE);
    }
    console.error(`[gemini-local-master-hub] HTTP server error (${err?.code || "UNKNOWN"}): ${err?.message || err}`);
    process.exit(1);
  });
  httpServer.listen(listenPort, listenHost, () => {
    const mode = resolveEffectiveAuthMode(config);
    if (mode === "oauth2") {
      console.log(`[gemini-local-master-hub] Listening on http://${listenHost}:${listenPort}/mcp (OAuth 2.1 + PIN)`);
      console.log(`[gemini-local-master-hub] OAuth 2.1 One-Time Approval PIN: ${oauth2.getPin()}`);
    } else if (mode === "dual") {
      console.log(`[gemini-local-master-hub] Listening on http://${listenHost}:${listenPort}${maskSecretPath(config.secretPath)} (SecretPath) & /mcp (OAuth 2.1 + PIN)`);
      console.log(`[gemini-local-master-hub] OAuth 2.1 One-Time Approval PIN: ${oauth2.getPin()}`);
    } else {
      console.log(`[gemini-local-master-hub] Listening on http://${listenHost}:${listenPort}${maskSecretPath(config.secretPath)} (SecretPath direct mode)`);
    }
    console.log(`[gemini-local-master-hub] Health check: http://${listenHost}:${listenPort}/health`);
    mcpHub.warmDirectServers().catch(() => {});
  });
  if (!config.disableAdminConsole) {
    const adminPort = config.adminPort || (listenPort + 1);
    adminConsoleHandle = startAdminConsole({
      port: adminPort,
      mcpPort: listenPort,
      version: HUB_VERSION,
      dataDir: DATA_DIR,
      getConfig: () => config,
      updateConfig: updateConfigLive,
      rotateSecretPath: () => {
        const prevSecretPath = config.secretPath;
        const nextSecretPath = `/mcp-${crypto.randomBytes(16).toString("hex")}`;
        const patch = { secretPath: nextSecretPath };
        if (config.clientPaths && typeof config.clientPaths === "object" && config.clientPaths.gemini) {
          const curGemini = config.clientPaths.gemini;
          const curGeminiPath = typeof curGemini === "string" ? curGemini : curGemini?.path;
          if (curGeminiPath === prevSecretPath) {
            patch.clientPaths = {
              ...config.clientPaths,
              gemini: typeof curGemini === "string" ? nextSecretPath : { ...curGemini, path: nextSecretPath }
            };
          }
        }
        updateConfigLive(patch);
        const urlFile = path.join(DATA_DIR, "current-public-url.txt");
        if (fs.existsSync(urlFile)) {
          try {
            const oldUrl = fs.readFileSync(urlFile, "utf8").trim();
            if (oldUrl) {
              const origin = new URL(oldUrl).origin;
              fs.writeFileSync(urlFile, `${origin}${nextSecretPath}`, "utf8");
            }
          } catch {}
        }
        auditLogger.log("secret_path_rotated", { masked: maskSecretPath(nextSecretPath) });
        return { secretPath: nextSecretPath, masked: maskSecretPath(nextSecretPath) };
      },
      getOAuthStatus: () => oauth2.getStatus(),
      rotatePin: () => oauth2.rotatePin(),
      revokeAllTokens: () => oauth2.revokeAllTokens(),
      revokeToken: (id) => oauth2.revokeTokenByHash(id),
      getAgents: () => Object.values(buildAgentRegistry().entries),
      setAgentEnabled: (id, enabled) => {
        const curAgents = (config.agents && typeof config.agents === "object") ? { ...config.agents } : {};
        curAgents[id] = { ...(curAgents[id] || {}), enabled: Boolean(enabled) };
        updateConfigLive({ agents: curAgents });
      },
      readAuditRecent: (opts) => auditLogger.readRecent(opts),
      getMetrics: () => computeToolMetrics({ dataDir: DATA_DIR }),
      validatePolicyPatch: (patch, cur) => validatePolicyPatch(patch, cur),
      getCheckpoints: (limit) => checkpointStore.listCheckpoints({ limit }),
      restoreCheckpoint: (id) => checkpointStore.restoreCheckpoint(id, { resolvePathSafe }),
      getMcpHubStatus: () => mcpHub.listServers(),
      scanMcpHub: () => scanLocalMcpConfigs(),
      reconnectMcpHub: (id) => mcpHub.reconnect(id),
      toolGroupsCatalog: TOOL_GROUPS,
      getClientsState: () => {
        const raw = (config.clientPaths && typeof config.clientPaths === "object") ? config.clientPaths : {};
        const clients = Object.entries(raw).map(([id, entry]) => ({
          id,
          readOnlyMode: Boolean(typeof entry === "object" && entry?.readOnlyMode),
          disableShell: Boolean(typeof entry === "object" && entry?.disableShell),
          securityProfile: (typeof entry === "object" && entry?.securityProfile) || null,
          pauseWrites: Boolean(typeof entry === "object" && entry?.pauseWrites),
          enabledToolGroups: (typeof entry === "object" && Array.isArray(entry?.enabledToolGroups)) ? entry.enabledToolGroups : null
        }));
        return { clients, activeLocks: resourceLocker.getLocks() };
      },
      releaseLock: (slot) => resourceLocker.forceRelease(slot),
      getClientPermissions: () => {
        syncConfigFromDiskIfChanged();
        const raw = (config.clientPaths && typeof config.clientPaths === "object") ? config.clientPaths : {};
        const now = Date.now();
        const clients = Object.entries(raw).map(([id, entry]) => {
          const isObj = typeof entry === "object" && entry !== null;
          const expMs = isObj && entry.expiresAt ? Date.parse(entry.expiresAt) : NaN;
          const expired = Number.isFinite(expMs) && expMs <= now;
          const inferredProfile = (isObj && entry.securityProfile)
            || (isObj && entry.readOnlyMode ? "readonly" : (isObj && entry.disableShell ? "standard" : "power"));
          return {
            id,
            securityProfile: inferredProfile,
            pauseWrites: Boolean(isObj && entry.pauseWrites),
            readOnlyMode: Boolean(isObj && entry.readOnlyMode),
            disableShell: Boolean(isObj && entry.disableShell),
            enabledToolGroups: (isObj && Array.isArray(entry.enabledToolGroups)) ? entry.enabledToolGroups : null,
            enabledTools: (isObj && Array.isArray(entry.enabledTools)) ? entry.enabledTools : null,
            allowedRoots: (isObj && Array.isArray(entry.allowedRoots)) ? entry.allowedRoots : null,
            expiresAt: (isObj && entry.expiresAt) || null,
            expired,
            policyEpoch: (isObj && Number(entry.policyEpoch)) || 1
          };
        });
        return {
          clients,
          toolGroups: TOOL_GROUPS,
          allToolsCount: Object.values(TOOL_GROUPS).reduce((a, b) => a + b.length, 0),
          globalDefaults: {
            securityProfile: config.securityProfile || "power",
            allowAllPaths: Boolean(config.allowAllPaths),
            allowedRoots: Array.isArray(config.allowedRoots) ? config.allowedRoots : [],
            pauseWrites: Boolean(config.pauseWrites),
            enabledToolGroups: normalizeToolGroups(config.enabledToolGroups) || ALL_TOOL_GROUP_NAMES
          }
        };
      },
      saveClientPermission: (clientId, patch = {}) => {
        syncConfigFromDiskIfChanged();
        const id = String(clientId || "").trim();
        const raw = (config.clientPaths && typeof config.clientPaths === "object") ? { ...config.clientPaths } : {};
        if (!id || !Object.prototype.hasOwnProperty.call(raw, id)) {
          return { ok: false, error: `Unknown client "${id}"` };
        }
        const cur = raw[id];
        const baseObj = typeof cur === "string" ? { path: cur } : { ...(cur || {}) };
        const prevProfile = String(
          baseObj.securityProfile
            || (baseObj.readOnlyMode ? "readonly" : (baseObj.disableShell ? "standard" : "power"))
        ).trim().toLowerCase();
        const wasReadonly = prevProfile === "readonly";
        const wasStandard = prevProfile === "standard";
        if (patch.pauseWrites !== undefined) baseObj.pauseWrites = Boolean(patch.pauseWrites);
        if (patch.readOnlyMode !== undefined) baseObj.readOnlyMode = Boolean(patch.readOnlyMode);
        if (patch.disableShell !== undefined) baseObj.disableShell = Boolean(patch.disableShell);
        if (patch.securityProfile !== undefined) {
          const sp = String(patch.securityProfile || "power").trim().toLowerCase();
          if (!["power", "standard", "readonly"].includes(sp)) {
            return { ok: false, error: `Invalid securityProfile "${sp}"` };
          }
          baseObj.securityProfile = sp;
          if (sp === "readonly") {
            baseObj.readOnlyMode = true;
            baseObj.disableShell = true;
          } else if (sp === "standard") {
            if (wasReadonly && patch.readOnlyMode === undefined) {
              baseObj.readOnlyMode = false;
            }
            if ((!wasStandard || baseObj.disableShell === undefined) && patch.disableShell === undefined) {
              baseObj.disableShell = true;
            }
          } else {
            if (wasReadonly && patch.readOnlyMode === undefined) {
              baseObj.readOnlyMode = false;
            }
            if ((wasReadonly || wasStandard) && patch.disableShell === undefined) {
              baseObj.disableShell = false;
            }
          }
        }
        if (patch.enabledToolGroups !== undefined) {
          if (patch.enabledToolGroups === null) delete baseObj.enabledToolGroups;
          else if (Array.isArray(patch.enabledToolGroups)) {
            const valid = [...new Set(patch.enabledToolGroups.map((g) => String(g || "").trim().toLowerCase()).filter((g) => ALL_TOOL_GROUP_NAMES.includes(g)))];
            if (valid.length >= ALL_TOOL_GROUP_NAMES.length) delete baseObj.enabledToolGroups;
            else if (valid.length === 0) baseObj.enabledToolGroups = ["none"];
            else baseObj.enabledToolGroups = valid;
          }
        }
        if (patch.enabledTools !== undefined) {
          if (patch.enabledTools === null) delete baseObj.enabledTools;
          else if (Array.isArray(patch.enabledTools)) {
            const allValid = new Set(Object.values(TOOL_GROUPS).flat());
            const clean = [...new Set(patch.enabledTools.map((t) => String(t || "").trim()).filter((t) => allValid.has(t) || /^mcp_ext_[a-zA-Z0-9_-]+$/.test(t)))];
            const hasExt = clean.some((t) => t.startsWith("mcp_ext_"));
            if (!hasExt && clean.length >= allValid.size) delete baseObj.enabledTools;
            else baseObj.enabledTools = clean;
          }
        }
        if (patch.allowedRoots !== undefined) {
          if (patch.allowedRoots === null) {
            delete baseObj.allowedRoots;
          } else if (!Array.isArray(patch.allowedRoots)) {
            return { ok: false, error: "allowedRoots must be an array of absolute paths or null" };
          } else if (patch.allowedRoots.length === 0) {
            baseObj.allowedRoots = [];
          } else {
            const cleanedRoots = [];
            for (const item of patch.allowedRoots) {
              if (typeof item !== "string" || !item.trim()) {
                return { ok: false, error: "allowedRoots entries must be non-empty strings" };
              }
              const trimmed = item.trim();
              if (!path.isAbsolute(trimmed)) {
                return { ok: false, error: `allowedRoots entry must be an absolute path: "${trimmed}"` };
              }
              if (!cleanedRoots.includes(trimmed)) cleanedRoots.push(trimmed);
            }
            baseObj.allowedRoots = cleanedRoots;
          }
        }
        if (patch.expiresAt !== undefined) {
          if (!patch.expiresAt) delete baseObj.expiresAt;
          else {
            const ms = Date.parse(String(patch.expiresAt));
            if (!Number.isFinite(ms)) return { ok: false, error: "Invalid expiresAt timestamp" };
            baseObj.expiresAt = new Date(ms).toISOString();
          }
        }
        baseObj.policyEpoch = (Number(baseObj.policyEpoch) || 1) + 1;
        raw[id] = baseObj;
        updateConfigLive({ clientPaths: raw });
        auditLogger.log("client_permission_updated", { clientId: id, securityProfile: baseObj.securityProfile || "power", pauseWrites: Boolean(baseObj.pauseWrites), policyEpoch: baseObj.policyEpoch });
        emitLiveEvent("client_permission_updated", { clientId: id, policyEpoch: baseObj.policyEpoch });
        return { ok: true, clientId: id, policyEpoch: baseObj.policyEpoch };
      },
      createClientPath: (clientId, opts = {}) => {
        syncConfigFromDiskIfChanged();
        const id = String(clientId || "").trim();
        const reserved = new Set(["__proto__", "prototype", "constructor", "local", "stdio", "legacy"]);
        if (!/^[a-zA-Z0-9_-]{1,32}$/.test(id) || reserved.has(id.toLowerCase())) {
          return { ok: false, error: "Invalid clientId (use 1-32 letters, digits, '-' or '_')" };
        }
        const raw = (config.clientPaths && typeof config.clientPaths === "object") ? { ...config.clientPaths } : {};
        if (Object.prototype.hasOwnProperty.call(raw, id)) {
          return { ok: false, error: `Client "${id}" already exists` };
        }
        const sp = String(opts.securityProfile || "standard").trim().toLowerCase();
        if (!["power", "standard", "readonly"].includes(sp)) {
          return { ok: false, error: `Invalid securityProfile "${sp}"` };
        }
        const secretPath = `/mcp-${id.toLowerCase()}-${crypto.randomBytes(12).toString("hex")}`;
        const entry = {
          path: secretPath,
          securityProfile: sp,
          readOnlyMode: sp === "readonly" ? true : Boolean(opts.readOnlyMode),
          disableShell: sp === "readonly" ? true : (sp === "standard" ? (opts.disableShell === undefined ? true : Boolean(opts.disableShell)) : Boolean(opts.disableShell)),
          pauseWrites: Boolean(opts.pauseWrites),
          policyEpoch: 1
        };
        if (opts.allowedRoots !== undefined && opts.allowedRoots !== null) {
          if (!Array.isArray(opts.allowedRoots)) {
            return { ok: false, error: "allowedRoots must be an array of absolute paths or null" };
          }
          if (opts.allowedRoots.length === 0) {
            entry.allowedRoots = [];
          } else {
            const cleaned = [];
            for (const r of opts.allowedRoots) {
              if (typeof r !== "string" || !r.trim()) {
                return { ok: false, error: "allowedRoots entries must be non-empty strings" };
              }
              const s = r.trim();
              if (!path.isAbsolute(s)) {
                return { ok: false, error: `allowedRoots entry must be an absolute path: "${s}"` };
              }
              if (!cleaned.includes(s)) cleaned.push(s);
            }
            entry.allowedRoots = cleaned;
          }
        }
        raw[id] = entry;
        updateConfigLive({ clientPaths: raw });
        auditLogger.log("client_path_created", { clientId: id, securityProfile: sp, masked: maskSecretPath(secretPath) });
        emitLiveEvent("client_permission_updated", { clientId: id, policyEpoch: 1 });
        return { ok: true, clientId: id, secretPath, masked: maskSecretPath(secretPath) };
      },
      deleteClientPath: (clientId) => {
        syncConfigFromDiskIfChanged();
        const id = String(clientId || "").trim();
        const raw = (config.clientPaths && typeof config.clientPaths === "object") ? { ...config.clientPaths } : {};
        if (!id || !Object.prototype.hasOwnProperty.call(raw, id)) {
          return { ok: false, error: `Unknown client "${id}"` };
        }
        delete raw[id];
        updateConfigLive({ clientPaths: raw });
        auditLogger.log("client_path_deleted", { clientId: id });
        emitLiveEvent("client_permission_updated", { clientId: id, deleted: true });
        return { ok: true, clientId: id };
      },
      getLiveSnapshot,
      getHealthMatrix: buildHealthMatrix,
      getTasksList: (limit) => listLiveTasks(limit),
      cancelTask: (id) => cancelLiveTask(id),
      getUpdateStatus,
      checkUpdateNow: () => checkForUpdates({ force: true }),
      snoozeUpdate: (hours) => snoozeUpdatePrompt(hours),
      skipUpdate: (ver) => skipUpdateVersion(ver),
      simulateUpdate: (ver, notes) => simulateUpdateForTest(ver, notes),
      runSelfUpdate: () => performSelfUpdate(),
      subscribeLive: (fn) => {
        liveEventListeners.add(fn);
        return () => liveEventListeners.delete(fn);
      },
      tunnelModeOverride: String(process.env.GEMINI_HUB_TUNNEL_MODE_OVERRIDE || "").trim().toLowerCase()
        || (process.argv.includes("--local") || process.argv.includes("--no-tunnel") ? "none" : ""),
      maskSecretPath
    });
  }
}

let shuttingDown = false;
function gracefulShutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { adminConsoleHandle?.close(); } catch {}
  try { httpServer?.close(); } catch {}
  for (const [taskId, child] of taskProcesses.entries()) {
    try { killProcessTreeBestEffort(child?.pid, child); } catch {}
    taskProcesses.delete(taskId);
  }
  const cleanup = Promise.allSettled([
    Promise.resolve().then(() => mcpHub.closeAll()),
    Promise.resolve().then(() => terminalSessions.closeAll()),
    Promise.resolve().then(() => closeWin32DesktopWorker()),
    Promise.resolve().then(() => closeCuaBridge()),
    Promise.resolve().then(() => closeDevtoolsBridge())
  ]);
  const timer = setTimeout(() => process.exit(exitCode), 2000);
  if (typeof timer.unref === "function") timer.unref();
  cleanup.finally(() => {
    clearTimeout(timer);
    process.exit(exitCode);
  });
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => gracefulShutdown(0));
}
