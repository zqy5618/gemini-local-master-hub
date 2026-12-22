#!/usr/bin/env node
/**
 * ask-gemini-mcp.mjs (v0.2.4)
 * Lightweight MCP stdio server + CLI bridge allowing Antigravity (or any MCP client)
 * to offload heavy tasks to local Gemini Desktop (connected to gemini-local-master-hub)
 * using background UIA injection + Hub write_file receipt protocol (zero Agent Room dependency).
 *
 * Tools:
 *   - gemini_bridge_status
 *   - ask_gemini
 *   - get_gemini_task_result
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { callCuaTool, closeCuaBridge, configureCuaBridge } from "./cua-bridge.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function safeBoundedInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function sanitizeTaskId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  if (!cleaned || /^_+$/.test(cleaned)) {
    return `gm_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  }
  return cleaned;
}

import os from "node:os";
const USER_HOME = process.env.USERPROFILE || process.env.HOME || os.homedir() || "";
const IS_NPM_PKG = __dirname.split(path.sep).includes("node_modules");
const HUB_DIR = path.resolve(
  process.env.GEMINI_HUB_DATA_DIR ||
  process.env.GEMINI_HUB_DIR ||
  (IS_NPM_PKG && USER_HOME ? path.join(USER_HOME, ".gemini-local-master-hub") : __dirname)
);
const EXPLICIT_TASKS_DIR = Boolean(process.env.ASK_GEMINI_TASKS_DIR);
const TASKS_DIR = path.resolve(process.env.ASK_GEMINI_TASKS_DIR || path.join(HUB_DIR, "receipts"));
const LOCK_PATH = path.join(HUB_DIR, ".ask-gemini-mcp.lock");
const INIT_HUB_CFG = readHubConfigSafe(HUB_DIR);
function normalizeConnectHost(rawHost) {
  const h = String(rawHost || "").trim();
  if (!h || h === "0.0.0.0" || h === "::" || h === "[::]") return "127.0.0.1";
  if (h.includes(":") && !h.startsWith("[")) return `[${h}]`;
  return h;
}
const DEFAULT_HUB_HOST = normalizeConnectHost(INIT_HUB_CFG?.host);
const DEFAULT_HUB_PORT = Number(INIT_HUB_CFG?.port) || 28790;
const HUB_URL = (process.env.GEMINI_HUB_URL || `http://${DEFAULT_HUB_HOST}:${DEFAULT_HUB_PORT}`).replace(/\/+$/, "");
const MAX_RECEIPT_CHARS = safeBoundedInt(process.env.ASK_GEMINI_MAX_RECEIPT_CHARS, 6000, 1000, 100000);
const DEFAULT_TIMEOUT_SEC = safeBoundedInt(process.env.ASK_GEMINI_TIMEOUT_SEC, 150, 15, 600);
const DEFAULT_WAIT_IDLE_SEC = safeBoundedInt(process.env.ASK_GEMINI_WAIT_IDLE_SEC, 180, 15, 600);
const MCP_HOST_MAX_TOTAL_SEC = 170;
const PROMPT_FILE_THRESHOLD = 900;

const RESERVED_HUB_DIRS = new Set(["tasks", "trash", "checkpoints", "edit_backups", "audit"]);
const USE_MSAA = process.platform === "win32" && process.env.ASK_GEMINI_USE_MSAA === "1";
const UIA_QUERY =
  "为 Gemini 输入提示|停止回答|停止生成|发送|发起新对话|新对话|Enter a prompt|Ask Gemini|Stop|Send|New chat|輸入提示|停止回應|傳送|發起新對話|允许一次|允许|允许 Gemini|允許|Allow";

const cancelledRequestIds = new Set();

function readHubConfigSafe(hubDir = HUB_DIR) {
  try {
    const cfgPath = path.join(hubDir, "config.json");
    if (!fs.existsSync(cfgPath)) return null;
    return JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

export function isDirAllowedByHubConfig(dirPath, cfg) {
  if (!cfg || typeof cfg !== "object") return true;
  if (cfg.allowAllPaths) return true;
  const roots = Array.isArray(cfg.allowedRoots) ? cfg.allowedRoots.filter((r) => typeof r === "string" && r.trim()) : [];
  if (roots.length === 0) return false;
  const isCaseInsens = process.platform === "win32" || process.platform === "darwin";
  const norm = (p) => {
    const r = path.resolve(p);
    return isCaseInsens ? r.toLowerCase() : r;
  };
  const cand = norm(dirPath);
  return roots.some((root) => {
    const nr = norm(root);
    return cand === nr || cand.startsWith(nr.endsWith(path.sep) ? nr : nr + path.sep);
  });
}

function resolveEffectiveTasksDir(workspace = "") {
  if (EXPLICIT_TASKS_DIR) return TASKS_DIR;
  const cfg = readHubConfigSafe();
  if (isDirAllowedByHubConfig(TASKS_DIR, cfg)) return TASKS_DIR;
  if (workspace) {
    const wsCandidate = path.resolve(workspace, ".gemini-hub-receipts");
    if (isDirAllowedByHubConfig(wsCandidate, cfg)) return wsCandidate;
  }
  const firstRoot = Array.isArray(cfg?.allowedRoots) && cfg.allowedRoots[0] ? String(cfg.allowedRoots[0]).trim() : "";
  if (firstRoot && fs.existsSync(firstRoot)) {
    return path.resolve(firstRoot, ".gemini-hub-receipts");
  }
  return TASKS_DIR;
}

function syncCuaConfigFromHub() {
  try {
    const cfg = readHubConfigSafe();
    if (cfg?.cuaDriverPath || cfg?.cuaSocketPath) {
      configureCuaBridge(cfg.cuaDriverPath || "", cfg.cuaSocketPath || "");
    }
  } catch {}
}

syncCuaConfigFromHub();

export function validateTasksDir(dirPath = TASKS_DIR, hubDir = HUB_DIR) {
  const isCaseInsens = process.platform === "win32" || process.platform === "darwin";
  const norm = (p) => (isCaseInsens ? path.resolve(p).toLowerCase() : path.resolve(p));
  const resolved = path.resolve(dirPath);
  const cmpResolved = norm(resolved);
  const hubResolved = path.resolve(hubDir);
  for (const name of RESERVED_HUB_DIRS) {
    const blocked = path.resolve(hubResolved, name);
    const cmpBlocked = norm(blocked);
    if (cmpResolved === cmpBlocked || cmpResolved.startsWith(cmpBlocked + path.sep)) {
      return {
        ok: false,
        reason: `Receipt dir "${resolved}" falls inside Hub SensitivePathGuard protected dir "${blocked}". Use a separate dir such as "${path.join(hubResolved, "receipts")}".`
      };
    }
  }
  return { ok: true, resolved };
}

function ensureTasksDir(targetDir = TASKS_DIR) {
  const check = validateTasksDir(targetDir);
  if (!check.ok) throw new Error(check.reason);
  fs.mkdirSync(HUB_DIR, { recursive: true });
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function cuaText(res) {
  return (res?.content || []).map((c) => c?.text || "").join("\n");
}

function assertCuaOk(res, label) {
  if (res?.isError) {
    throw new Error(`cua-driver ${label} error: ${cuaText(res).slice(0, 300)}`);
  }
  return res;
}

function parseTokenForRow(treeText, regex) {
  const mSnap = /snapshot_id=(s[0-9a-f]{8})/i.exec(treeText);
  if (!mSnap) return null;
  const snapId = mSnap[1];
  for (const line of treeText.split(/\r?\n/)) {
    if (regex.test(line)) {
      const mIdx = /\[(\d+)\]/.exec(line);
      if (mIdx) return `${snapId}:${mIdx[1]}`;
    }
  }
  return null;
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function checkHubHealth(hubUrl = HUB_URL) {
  return new Promise((resolve) => {
    try {
      const u = new URL(hubUrl);
      const isHttps = u.protocol === "https:";
      const mod = isHttps ? https : http;
      const port = u.port ? Number(u.port) : isHttps ? 443 : 80;
      const req = mod.request(
        {
          hostname: u.hostname,
          port,
          path: "/health",
          method: "GET",
          timeout: 3500
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const status = res.statusCode || 0;
            const raw = Buffer.concat(chunks).toString("utf8");
            let json = null;
            try {
              json = raw ? JSON.parse(raw) : null;
            } catch {}
            const okHttp = status >= 200 && status < 300;
            const readOnlyMode = Boolean(json?.readOnlyMode);
            const isReadonlyProfile = String(json?.securityProfile || "").trim().toLowerCase() === "readonly";
            const pauseWrites = Boolean(json?.pauseWrites);
            const coreDisabled = Array.isArray(json?.enabledToolGroups) && !json.enabledToolGroups.includes("core");
            const writable = okHttp && !readOnlyMode && !isReadonlyProfile && !pauseWrites && !coreDisabled;
            resolve({
              reachable: okHttp,
              status,
              writable,
              readOnlyMode: readOnlyMode || isReadonlyProfile,
              coreEnabled: !coreDisabled,
              securityProfile: json?.securityProfile || null,
              pauseWrites,
              version: json?.version || null,
              error: okHttp ? null : `HTTP ${status}`
            });
          });
        }
      );
      req.on("timeout", () => {
        req.destroy();
        resolve({ reachable: false, status: 0, writable: false, error: "timeout" });
      });
      req.on("error", (err) => {
        resolve({ reachable: false, status: 0, writable: false, error: err.message });
      });
      req.end();
    } catch (err) {
      resolve({ reachable: false, status: 0, writable: false, error: err.message });
    }
  });
}

async function locateGeminiWindow() {
  if (process.platform !== "win32") {
    return {
      found: false,
      minimized: false,
      error: `ask-gemini-mcp UIA bridge currently supports Windows (Gemini.exe); detected platform=${process.platform}`
    };
  }
  const lw = assertCuaOk(await callCuaTool("list_windows", { app: "Gemini" }, 10000), "list_windows");
  const lwTxt = cuaText(lw);
  for (const line of lwTxt.split(/\r?\n/)) {
    const mWin = /Gemini\.exe\s+\(pid\s+(\d+)\).*?\[window_id:\s*(\d+)\]/i.exec(line);
    if (mWin) {
      return {
        found: true,
        pid: Number(mWin[1]),
        window_id: Number(mWin[2]),
        minimized: /\bminimized\b/i.test(line),
        raw: line.trim()
      };
    }
  }
  return { found: false, minimized: false, raw: lwTxt.slice(0, 300) };
}

async function inspectGeminiState(win) {
  const st = assertCuaOk(
    await callCuaTool(
      "get_window_state",
      {
        pid: win.pid,
        window_id: win.window_id,
        max_elements: 800,
        include_screenshot: false,
        query: UIA_QUERY
      },
      10000
    ),
    "get_window_state"
  );
  const tree = cuaText(st);
  const stopTok = parseTokenForRow(tree, /Button\s+"(?:停止回答|停止生成|停止回應|Stop(?:\s+response)?)"/i);
  const editTok = parseTokenForRow(
    tree,
    /Edit\s+"(?:为 Gemini 输入提示|Enter a prompt for Gemini|Ask Gemini|為 Gemini 輸入提示|輸入提示)"/i
  );
  const sendTok = parseTokenForRow(tree, /Button\s+"(?:发送|傳送|Send(?:\s+message)?)"/i);
  const newChatTok = parseTokenForRow(tree, /(?:Button|Hyperlink)\s+"(?:发起新对话|新对话|發起新對話|New chat)"/i);
  const awaitingApproval = isAwaitingApproval(tree);
  return { tree, awaitingApproval, stopTok, editTok, sendTok, newChatTok, generating: Boolean(stopTok) };
}

export function isAwaitingApproval(tree) {
  return /Button\s+"(?:允许一次|允许|允許一次|允許|Allow once|Allow)"(?![^\n]*enabled=false)/i.test(tree);
}

// Chromium UIA Invoke can activate the window. Use its MSAA default action instead.
async function invokeGeminiAction(win, action, token, prompt = "") {
  if (!USE_MSAA) {
    const click = callCuaTool("click", { element_token: token, delivery_mode: "background" }, 10000);
    if (action === "new") return click.catch(() => null);
    return assertCuaOk(await click, "click(send)");
  }
  // Never fall back to another click after MSAA: the first action may already have landed.
  return new Promise((resolve, reject) => {
    const args = ["-NoProfile", "-NonInteractive", "-File", path.join(__dirname, "gemini-action.ps1"),
      String(win.window_id), String(win.pid), action];
    const child = execFile("pwsh.exe", args, { windowsHide: true, timeout: 12000 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
    child.stdin.on("error", reject);
    child.stdin.end(prompt, "utf8");
  });
}

async function injectPromptToGemini(
  win,
  promptText,
  { newChat = false, maxWaitIdleSec = DEFAULT_WAIT_IDLE_SEC, isCancelled = () => false } = {}
) {
  const waitLoops = Math.max(1, Math.ceil(maxWaitIdleSec / 2));
  for (let i = 0; i < waitLoops; i++) {
    if (isCancelled()) throw new Error("Request cancelled while waiting for Gemini.exe idle");
    let state = await inspectGeminiState(win);
    if (state.generating) {
      await sleep(2000);
      continue;
    }

    if (USE_MSAA && newChat && !state.newChatTok) throw new Error("Gemini New chat control unavailable");
    if (newChat && state.newChatTok) {
      await invokeGeminiAction(win, "new", state.newChatTok);
      for (let retry = 0; retry < 5; retry++) {
        await sleep(500);
        state = await inspectGeminiState(win);
        if (state.editTok && !state.generating) break;
      }
    }

    if (!state.editTok) {
      throw new Error("Gemini.exe prompt input box not found (keep Gemini window open and logged in)");
    }

    assertCuaOk(
      await callCuaTool(
        "set_value",
        {
          element_token: state.editTok,
          delivery_mode: "background",
          value: promptText
        },
        10000
      ),
      "set_value"
    );

    let sendTok = null;
    for (let retry = 0; retry < 6; retry++) {
      await sleep(300);
      const st2 = assertCuaOk(
        await callCuaTool(
          "get_window_state",
          {
            pid: win.pid,
            window_id: win.window_id,
            max_elements: 800,
            include_screenshot: false,
            query: "发送|傳送|Send"
          },
          10000
        ),
        "get_window_state(send)"
      );
      sendTok = parseTokenForRow(cuaText(st2), /Button\s+"(?:发送|傳送|Send(?:\s+message)?)"/i);
      if (sendTok) break;
    }
    if (!sendTok) {
      throw new Error("Send button did not appear after set_value (retries exhausted)");
    }
    await invokeGeminiAction(win, "send", sendTok, promptText);
    return { ok: true };
  }
  throw new Error(`Gemini.exe stayed busy generating for >${maxWaitIdleSec}s`);
}

export function acquireLock(taskId, timeoutSec = DEFAULT_TIMEOUT_SEC, lockPath = LOCK_PATH) {
  const now = Date.now();
  const ttlMs = Math.max(5 * 60 * 1000, (timeoutSec + DEFAULT_WAIT_IDLE_SEC) * 1000 + 60_000);
  const payload = JSON.stringify({ taskId, pid: process.pid, ts: now, ttlMs, detachedUntil: 0 });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, payload, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true };
    } catch (err) {
      if (err?.code !== "EEXIST") {
        return { ok: false, error: err.message };
      }
      let holder = null;
      try {
        holder = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      } catch {
        try {
          const st = fs.statSync(lockPath);
          if (now - st.mtimeMs < 2000) {
            return { ok: false, reason: "another ask_gemini process is initializing the lock" };
          }
        } catch {}
      }

      const holderTtl = Number(holder?.ttlMs) > 0 ? Number(holder.ttlMs) : 5 * 60 * 1000;
      const detachedUntil = Number(holder?.detachedUntil) || 0;
      const detachedActive = detachedUntil > now;
      const detachedExpired = detachedUntil > 0 && detachedUntil <= now;
      const expired = detachedExpired || !holder?.ts || now - holder.ts >= holderTtl;
      const alive = holder?.pid ? isPidAlive(holder.pid) : false;

      if (detachedActive) {
        return { ok: false, holder, reason: "previous timed-out task may still be generating in Gemini.exe" };
      }
      if (!expired && alive) {
        return { ok: false, holder, reason: "another ask_gemini task is currently running" };
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  }
  return { ok: false, reason: "failed to acquire lock after stale cleanup" };
}

export function markLockDetached(taskId, graceMs = 90_000, lockPath = LOCK_PATH) {
  try {
    if (!fs.existsSync(lockPath)) return;
    const info = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (info?.taskId === taskId) {
      info.detachedUntil = Date.now() + graceMs;
      const body = JSON.stringify(info);
      const tmp = `${lockPath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
      try {
        fs.writeFileSync(tmp, body, "utf8");
        fs.renameSync(tmp, lockPath);
      } catch {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
        fs.writeFileSync(lockPath, body, "utf8");
      }
    }
  } catch {}
}

export function releaseLock(taskId, lockPath = LOCK_PATH) {
  try {
    if (!fs.existsSync(lockPath)) return;
    const info = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (!info?.taskId || info.taskId === taskId) fs.unlinkSync(lockPath);
  } catch {}
}

// JSON and Markdown can treat a Windows backslash before a dot as an escape.
function promptPath(file) {
  return file.replaceAll("\\", "/");
}

export function buildGeminiPrompt({ taskId, task, mode, workspace, receiptFile, detailFile, promptFile }) {
  const modeRule =
    mode === "analysis_only"
      ? "只读分析模式：严禁修改任何业务源码或执行破坏性命令，最后只写回执文件。"
      : mode === "hub_readonly"
        ? "Hub 只读模式：可调用你的 Gemini Local Master Hub 只读工具（读文件/搜代码/查状态），严禁修改业务源码，最后只写回执文件。"
        : "Hub 读写模式：可调用你的 Gemini Local Master Hub 读写与终端工具完成任务并自测验证，最后写回执文件。";

  const receiptRule =
    `【必须执行的回执协议】完成后务必调用 Gemini Local Master Hub 的 write_file 工具（请原样复制路径，保留所有 / 分隔符。参数：filePath="${promptPath(receiptFile)}", content=..., append=false），写入精简中文结论（≤300字总结 + 文件清单 + 验证结果）；若完整报告很长，先用 write_file(append=false) 写入 "${promptPath(detailFile)}" 并在回执附路径。写完回执后回复「已完成 ${taskId}」。`;

  // Offload long or multi-line prompts to a local .prompt.md file to prevent WebView2 UIA truncation
  if (task.length > PROMPT_FILE_THRESHOLD || /\r?\n/.test(task)) {
    const fullSpec = [
      `# Antigravity 委派任务 ${taskId}`,
      `- 执行边界: ${modeRule}`,
      workspace ? `- 目标工作区: ${promptPath(workspace)}` : null,
      `- 精简回执路径: ${promptPath(receiptFile)}`,
      `- 详细报告路径（可选）: ${promptPath(detailFile)}`,
      "",
      "## 任务内容",
      task
    ]
      .filter((x) => x !== null)
      .join("\n");
    fs.writeFileSync(promptFile, fullSpec, "utf8");
    return `[Antigravity 委派任务 ${taskId}] 请立即调用 Gemini Local Master Hub 的 read_file 读取完整任务书：${promptPath(promptFile)}，严格按其中边界执行。${receiptRule}`;
  }

  const parts = [`[Antigravity 委派任务 ${taskId}]`, `边界: ${modeRule}`];
  if (workspace) parts.push(`工作区: ${promptPath(workspace)}`);
  parts.push(`任务: ${task}`);
  parts.push(receiptRule);
  return parts.join(" ");
}

function readReceiptSafe(receiptFile) {
  if (!fs.existsSync(receiptFile)) return null;
  try {
    const stat = fs.statSync(receiptFile);
    if (stat.size <= 0) return null;
    const text = fs.readFileSync(receiptFile, "utf8").trim();
    if (!text) return null;
    const truncated = text.length > MAX_RECEIPT_CHARS;
    return {
      text: truncated
        ? `${text.slice(0, MAX_RECEIPT_CHARS)}\n\n...[truncated at ${MAX_RECEIPT_CHARS} chars; full file: ${receiptFile}]`
        : text,
      bytes: stat.size,
      truncated
    };
  } catch {
    return null;
  }
}

async function handleStatus() {
  const effectiveDir = resolveEffectiveTasksDir();
  const dirCheck = validateTasksDir(effectiveDir);
  const cfg = readHubConfigSafe();
  const allowedByHub = isDirAllowedByHubConfig(effectiveDir, cfg);
  const [hub, win] = await Promise.all([checkHubHealth(), locateGeminiWindow().catch((e) => ({ found: false, minimized: false, error: e.message }))]);
  let ui = null;
  if (win.found && !win.minimized) {
    try {
      const st = await inspectGeminiState(win);
      ui = {
        generating: st.generating,
        hasPromptInput: Boolean(st.editTok),
        hasNewChatButton: Boolean(st.newChatTok)
      };
    } catch (err) {
      ui = { error: err.message };
    }
  }
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            ok: Boolean(dirCheck.ok && allowedByHub && hub.reachable && hub.writable && win.found && !win.minimized && ui?.hasPromptInput),
            hubUrl: HUB_URL,
            hub,
            tasksDir: effectiveDir,
            tasksDirValid: dirCheck.ok && allowedByHub,
            tasksDirError: !dirCheck.ok
              ? dirCheck.reason
              : (!allowedByHub ? `Receipt dir "${effectiveDir}" is outside Hub allowedRoots; pass workspace inside allowedRoots or set ASK_GEMINI_TASKS_DIR.` : null),
            geminiWindow: {
              found: win.found,
              pid: win.pid || null,
              window_id: win.window_id || null,
              minimized: win.minimized,
              error: win.error || null
            },
            ui
          },
          null,
          2
        )
      }
    ]
  };
}

async function handleAskGemini(args, rpcRequestId = null) {
  const task = String(args?.task || "").trim();
  if (!task) {
    return { isError: true, content: [{ type: "text", text: "task is required" }] };
  }

  const isCancelled = () => rpcRequestId !== null && cancelledRequestIds.has(rpcRequestId);
  const workspace = args?.workspace ? String(args.workspace).trim() : "";
  const effectiveTasksDir = resolveEffectiveTasksDir(workspace);
  const hubCfg = readHubConfigSafe();
  if (!isDirAllowedByHubConfig(effectiveTasksDir, hubCfg)) {
    return {
      isError: true,
      content: [{
        type: "text",
        text: JSON.stringify({
          ok: false,
          stage: "tasks_dir_not_allowed",
          effectiveTasksDir,
          error: `Receipt directory "${effectiveTasksDir}" is outside Hub config.json allowedRoots; Gemini would not be able to write the receipt file. Set ASK_GEMINI_TASKS_DIR inside allowedRoots or pass a workspace inside allowedRoots.`
        }, null, 2)
      }]
    };
  }

  try {
    ensureTasksDir(effectiveTasksDir);
  } catch (err) {
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error: err.message }, null, 2) }] };
  }

  const hub = await checkHubHealth();
  if (!hub.reachable) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: false, stage: "hub_preflight", hubUrl: HUB_URL, hub }, null, 2)
        }
      ]
    };
  }
  if (!hub.writable) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: false,
              stage: "hub_readonly_blocked",
              hubUrl: HUB_URL,
              hub,
              error: hub.coreEnabled === false
                ? "Hub 'core' tool group is disabled in enabledToolGroups; Gemini cannot write the receipt file."
                : "Hub is in readOnlyMode, readonly securityProfile, or pauseWrites; Gemini cannot write the receipt file."
            },
            null,
            2
          )
        }
      ]
    };
  }

  const mode = ["analysis_only", "hub_readonly", "hub_readwrite"].includes(args?.mode)
    ? args.mode
    : "hub_readonly";
  const newChat = Boolean(args?.newChat);
  const maxAllowedTimeout = rpcRequestId !== null ? 165 : 600;
  const timeoutSec = safeBoundedInt(args?.timeoutSec, Math.min(DEFAULT_TIMEOUT_SEC, maxAllowedTimeout), 15, maxAllowedTimeout);
  const taskId = sanitizeTaskId(args?.taskId);

  const receiptFile = path.join(effectiveTasksDir, `ask_gemini_${taskId}.done.md`);
  const detailFile = path.join(effectiveTasksDir, `ask_gemini_${taskId}.detail.md`);
  const promptFile = path.join(effectiveTasksDir, `ask_gemini_${taskId}.prompt.md`);

  const lock = acquireLock(taskId, timeoutSec);
  if (!lock.ok) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: false,
              error: lock.reason || "Another ask_gemini task is currently running on Gemini.exe",
              holder: lock.holder || null
            },
            null,
            2
          )
        }
      ]
    };
  }

  const t0 = Date.now();
  const hardWallDeadline = rpcRequestId !== null ? t0 + MCP_HOST_MAX_TOTAL_SEC * 1000 : Infinity;
  let keepDetachedLock = false;
  pruneOldReceipts(effectiveTasksDir);
  try {
    const win = await locateGeminiWindow();
    if (!win.found) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: false, error: win.error || "Gemini.exe window not found", raw: win.raw || null }, null, 2)
          }
        ]
      };
    }
    if (win.minimized) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { ok: false, error: "Gemini.exe is minimized; restore it (can stay in background behind other windows)" },
              null,
              2
            )
          }
        ]
      };
    }

    for (const oldFile of [receiptFile, detailFile, promptFile]) {
      try {
        if (fs.existsSync(oldFile)) fs.unlinkSync(oldFile);
      } catch {}
    }

    const promptText = buildGeminiPrompt({ taskId, task, mode, workspace, receiptFile, detailFile, promptFile });
    const idleWaitBudgetSec = rpcRequestId !== null
      ? Math.min(DEFAULT_WAIT_IDLE_SEC, Math.max(10, Math.floor((hardWallDeadline - Date.now() - 15000) / 1000)))
      : DEFAULT_WAIT_IDLE_SEC;
    await injectPromptToGemini(win, promptText, {
      newChat,
      maxWaitIdleSec: idleWaitBudgetSec,
      isCancelled
    });
    const tSent = Date.now();

    // Timeout budget starts AFTER injection succeeds, capped by MCP host wall-clock limit when running as an MCP tool
    const deadline = Math.min(tSent + timeoutSec * 1000, hardWallDeadline);
    let sawGenerating = false;
    let idleAfterGenCount = 0;
    let nudged = false;
    let receipt = null;
    let pollTick = 0;
    let lastGenerating = false;

    while (Date.now() < deadline) {
      if (isCancelled()) {
        keepDetachedLock = true;
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ ok: false, stage: "cancelled", taskId }, null, 2) }]
        };
      }

      receipt = readReceiptSafe(receiptFile);
      if (receipt) {
        await sleep(350);
        receipt = readReceiptSafe(receiptFile) || receipt;
        break;
      }

      await sleep(1500);
      pollTick += 1;

      // Sample UIA every 3 ticks (~4.5s) to keep UIA/CPU overhead low
      if (pollTick % 3 === 0) {
        const st = await inspectGeminiState(win).catch(() => null);
        if (st) {
          lastGenerating = st.generating;
          if (st.generating) {
            sawGenerating = true;
            idleAfterGenCount = 0;
          } else {
            const elapsedSinceSent = Date.now() - tSent;
            if (sawGenerating) {
              idleAfterGenCount += 1;
            }
            const shouldNudgeAfterGen = sawGenerating && idleAfterGenCount >= 3; // ~13.5s idle after generating
            const shouldNudgeFastFinish = !sawGenerating && elapsedSinceSent >= 20_000;
            if (!st.awaitingApproval && (shouldNudgeAfterGen || shouldNudgeFastFinish) && !nudged) {
              nudged = true;
              idleAfterGenCount = 0;
              const nudgePrompt = `提醒：任务 ${taskId} 尚未检测到回执文件。请立即调用 Gemini Local Master Hub 的 write_file 工具（filePath="${promptPath(receiptFile)}", content=最终简明结论, append=false）写入回执。`;
              await injectPromptToGemini(win, nudgePrompt, { newChat: false, maxWaitIdleSec: 15, isCancelled }).catch(() => null);
            }
          }
        }
      }
    }

    const tDone = Date.now();
    if (!receipt) {
      const endState = await inspectGeminiState(win).catch(() => null);
      if (endState?.generating) {
        keepDetachedLock = true;
      }
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: false,
                stage: "wait_receipt_timeout",
                taskId,
                receiptFile,
                detailFile: fs.existsSync(detailFile) ? detailFile : null,
                stillGenerating: Boolean(endState?.generating),
                nudged,
                elapsedMs: tDone - t0,
                hint: `Gemini may still be running; call get_gemini_task_result(taskId="${taskId}"${workspace ? `, workspace="${workspace}"` : ""}) later to fetch the receipt.`
              },
              null,
              2
            )
          }
        ]
      };
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: true,
              taskId,
              mode,
              receiptFile,
              detailFile: fs.existsSync(detailFile) ? detailFile : null,
              promptOffloadedToFile: fs.existsSync(promptFile),
              nudged,
              timing: {
                injectMs: tSent - t0,
                waitMs: tDone - tSent,
                totalMs: tDone - t0
              },
              result: receipt.text,
              receiptBytes: receipt.bytes,
              truncated: receipt.truncated
            },
            null,
            2
          )
        }
      ]
    };
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: false, taskId, error: err?.message || String(err) }, null, 2)
        }
      ]
    };
  } finally {
    if (keepDetachedLock) {
      markLockDetached(taskId, 90_000);
    } else {
      releaseLock(taskId);
    }
    if (rpcRequestId !== null) cancelledRequestIds.delete(rpcRequestId);
  }
}

const RECEIPT_TTL_DAYS = safeBoundedInt(process.env.ASK_GEMINI_RECEIPT_TTL_DAYS, 7, 1, 90);

export function pruneOldReceipts(dir = TASKS_DIR, maxAgeDays = RECEIPT_TTL_DAYS) {
  let removed = 0;
  try {
    if (!fs.existsSync(dir)) return 0;
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(dir)) {
      if (!/^ask_gemini_.+\.(done|detail|prompt)\.md$/i.test(name)) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs < cutoff) {
          fs.unlinkSync(full);
          removed++;
        }
      } catch {}
    }
  } catch {}
  return removed;
}

async function handleGetTaskResult(args, rpcRequestId = null) {
  const rawId = String(args?.taskId || "").trim();
  if (!rawId) {
    return { isError: true, content: [{ type: "text", text: "taskId is required" }] };
  }
  const taskId = sanitizeTaskId(rawId);
  const maxWaitSec = rpcRequestId !== null ? 120 : 600;
  const waitSec = safeBoundedInt(args?.waitSec, 0, 0, maxWaitSec);
  const workspace = args?.workspace ? String(args.workspace).trim() : "";
  const effectiveDir = resolveEffectiveTasksDir(workspace);
  const candidateDirs = effectiveDir === TASKS_DIR ? [effectiveDir] : [effectiveDir, TASKS_DIR];

  const findReceiptAcrossDirs = () => {
    for (const d of candidateDirs) {
      const rf = path.join(d, `ask_gemini_${taskId}.done.md`);
      const df = path.join(d, `ask_gemini_${taskId}.detail.md`);
      const r = readReceiptSafe(rf);
      if (r) return { receipt: r, receiptFile: rf, detailFile: df };
    }
    return {
      receipt: null,
      receiptFile: path.join(effectiveDir, `ask_gemini_${taskId}.done.md`),
      detailFile: path.join(effectiveDir, `ask_gemini_${taskId}.detail.md`)
    };
  };

  const t0 = Date.now();
  const deadline = t0 + waitSec * 1000;
  let found = findReceiptAcrossDirs();
  let cancelled = false;
  while (!found.receipt && Date.now() < deadline) {
    if (rpcRequestId !== null && cancelledRequestIds.has(rpcRequestId)) {
      cancelled = true;
      break;
    }
    await sleep(1500);
    found = findReceiptAcrossDirs();
  }
  if (rpcRequestId !== null) cancelledRequestIds.delete(rpcRequestId);

  if (!found.receipt) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: false,
              status: cancelled ? "cancelled" : "pending_or_missing",
              taskId,
              waitedMs: Date.now() - t0,
              receiptFile: found.receiptFile,
              detailFile: fs.existsSync(found.detailFile) ? found.detailFile : null
            },
            null,
            2
          )
        }
      ]
    };
  }
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            ok: true,
            status: "completed",
            taskId,
            waitedMs: Date.now() - t0,
            receiptFile: found.receiptFile,
            detailFile: fs.existsSync(found.detailFile) ? found.detailFile : null,
            result: found.receipt.text,
            receiptBytes: found.receipt.bytes,
            truncated: found.receipt.truncated
          },
          null,
          2
        )
      }
    ]
  };
}

const TOOLS = [
  {
    name: "gemini_bridge_status",
    description:
      "Check local Gemini Desktop (Gemini.exe) window readiness, receipt dir safety, and gemini-local-master-hub (:28790) health & writability.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "ask_gemini",
    description:
      "Offload a heavy task to local Gemini Desktop (connected to gemini-local-master-hub) in background without stealing focus, and wait for its compact file receipt to save Antigravity quota.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Clear, self-contained task instruction for Gemini Desktop." },
        workspace: { type: "string", description: "Optional local workspace path context." },
        mode: {
          type: "string",
          enum: ["analysis_only", "hub_readonly", "hub_readwrite"],
          description: "Scope boundary for Gemini Hub tools (default 'hub_readonly')."
        },
        newChat: {
          type: "boolean",
          description: "If true, start a fresh Gemini Desktop conversation before sending (default false)."
        },
        taskId: { type: "string", description: "Optional custom task ID." },
        timeoutSec: {
          type: "integer",
          minimum: 15,
          maximum: 165,
          description: "Execution wait timeout in seconds after prompt injection (default 150, max 165 to stay under host 180s MCP limit; use get_gemini_task_result for longer jobs)."
        }
      },
      required: ["task"],
      additionalProperties: false
    }
  },
  {
    name: "get_gemini_task_result",
    description: "Fetch the receipt file of a previously dispatched ask_gemini task by taskId (optionally polling up to waitSec seconds).",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID returned by ask_gemini." },
        workspace: { type: "string", description: "Optional workspace path passed when ask_gemini was called." },
        waitSec: {
          type: "integer",
          minimum: 0,
          maximum: 120,
          description: "Optional polling wait in seconds if the receipt is still being written (default 0, max 120)."
        }
      },
      required: ["taskId"],
      additionalProperties: false
    }
  }
];

function sendRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export async function handleRpc(msg) {
  let id = null;
  try {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return sendRpc({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: expected JSON object" } });
    }
    id = msg.id ?? null;
    const method = msg.method;
    const params = msg.params;

    if (method === "notifications/cancelled") {
      if (params?.requestId !== undefined && params?.requestId !== null) {
        if (cancelledRequestIds.size >= 256) {
          const oldest = cancelledRequestIds.values().next().value;
          if (oldest !== undefined) cancelledRequestIds.delete(oldest);
        }
        cancelledRequestIds.add(params.requestId);
      }
      return;
    }
    if (method === "notifications/initialized" || msg.id === undefined) return;

    if (method === "initialize") {
      return sendRpc({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "ask-gemini", version: "0.2.4" }
        }
      });
    }
    if (method === "ping") {
      return sendRpc({ jsonrpc: "2.0", id, result: {} });
    }
    if (method === "tools/list") {
      return sendRpc({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    }
    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments || {};
      let result;
      if (name === "gemini_bridge_status") result = await handleStatus();
      else if (name === "ask_gemini") result = await handleAskGemini(args, id);
      else if (name === "get_gemini_task_result") result = await handleGetTaskResult(args, id);
      else {
        return sendRpc({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } });
      }
      if (cancelledRequestIds.has(id)) {
        cancelledRequestIds.delete(id);
        return;
      }
      return sendRpc({ jsonrpc: "2.0", id, result });
    }
    return sendRpc({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    return sendRpc({
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: err?.message || String(err) }
    });
  }
}

async function runCli(argv) {
  const cmd = argv[0];
  let exitCode = 0;
  try {
    if (cmd === "--status") {
      const r = await handleStatus();
      const text = r.content[0].text;
      console.log(text);
      let okStatus = !r.isError;
      try {
        const parsed = JSON.parse(text);
        if (parsed && parsed.ok === false) okStatus = false;
      } catch {}
      exitCode = okStatus ? 0 : 1;
    } else if (cmd === "--ask") {
      const task = argv[1] || "";
      const opts = { task };
      for (let i = 2; i < argv.length; i++) {
        if (argv[i] === "--mode" && argv[i + 1]) opts.mode = argv[++i];
        else if (argv[i] === "--workspace" && argv[i + 1]) opts.workspace = argv[++i];
        else if (argv[i] === "--timeout" && argv[i + 1]) opts.timeoutSec = argv[++i];
        else if (argv[i] === "--new-chat") opts.newChat = true;
        else if (argv[i] === "--task-id" && argv[i + 1]) opts.taskId = argv[++i];
      }
      const r = await handleAskGemini(opts);
      console.log(r.content[0].text);
      exitCode = r.isError ? 1 : 0;
    } else if (cmd === "--result") {
      const opts = { taskId: argv[1] || "" };
      for (let i = 2; i < argv.length; i++) {
        if (argv[i] === "--wait" && argv[i + 1]) opts.waitSec = argv[++i];
        else if (argv[i] === "--workspace" && argv[i + 1]) opts.workspace = argv[++i];
      }
      const r = await handleGetTaskResult(opts);
      const text = r.content[0].text;
      console.log(text);
      let okPayload = !r.isError;
      try {
        const parsed = JSON.parse(text);
        if (parsed && parsed.ok === false) okPayload = false;
      } catch {}
      exitCode = okPayload ? 0 : 1;
    } else {
      console.error("Usage: node ask-gemini-mcp.mjs [--status | --ask <task> [--mode ...] [--workspace ...] [--timeout N] [--new-chat] | --result <taskId> [--wait N] [--workspace ...]]");
      exitCode = 2;
    }
  } finally {
    await closeCuaBridge().catch(() => {});
  }
  process.exit(exitCode);
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  const isCaseInsens = process.platform === "win32" || process.platform === "darwin";
  const norm = (p) => (isCaseInsens ? p.toLowerCase() : p);
  try {
    return norm(fs.realpathSync(process.argv[1])) === norm(fs.realpathSync(__filename));
  } catch {
    return norm(path.resolve(process.argv[1])) === norm(path.resolve(__filename));
  }
}

if (isDirectEntrypoint()) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs.length > 0 && cliArgs[0].startsWith("--")) {
    runCli(cliArgs);
  } else {
    // Keep stdout strictly clean for MCP JSON-RPC frames (cua-bridge logs via console.log)
    console.log = (...a) => console.error(...a);
    let shuttingDown = false;
    let stdinClosed = false;
    let inFlightRpc = 0;

    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      await closeCuaBridge().catch(() => {});
      process.exit(0);
    };

    const maybeShutdownOnEof = () => {
      if (stdinClosed && inFlightRpc <= 0) {
        shutdown();
      }
    };

    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (err) {
        sendRpc({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
        return;
      }
      inFlightRpc++;
      Promise.resolve(handleRpc(msg))
        .catch(() => {})
        .finally(() => {
          inFlightRpc--;
          maybeShutdownOnEof();
        });
    });
    const onInputEnd = () => {
      stdinClosed = true;
      maybeShutdownOnEof();
    };
    rl.on("close", onInputEnd);
    process.stdin.on("end", onInputEnd);
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }
}
