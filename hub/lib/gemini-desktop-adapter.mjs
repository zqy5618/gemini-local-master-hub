/**
 * gemini-desktop-adapter.mjs
 * Platform control-layer abstraction for ask-gemini-mcp:
 *   - Windows (win32): cua-driver UIA bridge + optional MSAA PowerShell helper (Gemini.exe)
 *   - macOS (darwin): native Accessibility API (AXUIElement) via JXA osascript helper (Gemini.app)
 *
 * Preserves the exact MCP tool interface, task IDs, async execution, and file receipt protocol.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_HUB_DIR = path.resolve(__dirname, "..");

export const UIA_QUERY =
  "为 Gemini 输入提示|停止回答|停止生成|发送|发起新对话|新对话|Enter a prompt|Ask Gemini|Stop|Send|New chat|輸入提示|停止回應|傳送|發起新對話|允许一次|允许|允许 Gemini|允許|Allow";

function defaultSleep(ms) {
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

export function parseTokenForRow(treeText, regex) {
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

export function isAwaitingApproval(tree) {
  return /(?:Button|AXButton)\s+"(?:允许一次|允许|允許一次|允許|Allow once|Allow)"(?![^\n]*enabled=false)/i.test(String(tree || ""));
}

export function createWindowsGeminiAdapter({
  cua,
  execFileFn = execFile,
  scriptDir = DEFAULT_HUB_DIR,
  useMsaa = false,
  sleepFn = defaultSleep,
  defaultWaitIdleSec = 180
} = {}) {
  const invokeGeminiAction = async (win, action, token, prompt = "") => {
    if (!useMsaa) {
      const click = cua.callCuaTool("click", { element_token: token, delivery_mode: "background" }, 10000);
      if (action === "new") return click.catch(() => null);
      return assertCuaOk(await click, "click(send)");
    }
    // Never fall back to another click after MSAA: the first action may already have landed.
    return new Promise((resolve, reject) => {
      const args = [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        path.join(scriptDir, "gemini-action.ps1"),
        String(win.window_id),
        String(win.pid),
        action
      ];
      const child = execFileFn("pwsh.exe", args, { windowsHide: true, timeout: 12000 }, (error) => {
        if (error) reject(error);
        else resolve();
      });
      if (child?.stdin) {
        child.stdin.on("error", reject);
        child.stdin.end(prompt, "utf8");
      }
    });
  };

  const locateWindow = async () => {
    const lw = assertCuaOk(await cua.callCuaTool("list_windows", { app: "Gemini" }, 10000), "list_windows");
    const lwTxt = cuaText(lw);
    for (const line of lwTxt.split(/\r?\n/)) {
      const mWin = /Gemini\.exe\s+\(pid\s+(\d+)\).*?\[window_id:\s*(\d+)\]/i.exec(line);
      if (mWin) {
        return {
          found: true,
          platform: "win32",
          appName: "Gemini.exe",
          pid: Number(mWin[1]),
          window_id: Number(mWin[2]),
          minimized: /\bminimized\b/i.test(line),
          raw: line.trim()
        };
      }
    }
    return { found: false, platform: "win32", appName: "Gemini.exe", minimized: false, raw: lwTxt.slice(0, 300) };
  };

  const inspectState = async (win) => {
    const st = assertCuaOk(
      await cua.callCuaTool(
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
  };

  const injectPrompt = async (
    win,
    promptText,
    { newChat = false, maxWaitIdleSec = defaultWaitIdleSec, isCancelled = () => false } = {}
  ) => {
    const waitLoops = Math.max(1, Math.ceil(maxWaitIdleSec / 2));
    let clickedNewChat = false;
    for (let i = 0; i < waitLoops; i++) {
      if (isCancelled()) throw new Error("Request cancelled while waiting for Gemini.exe idle");
      let state = await inspectState(win);

      if (useMsaa && newChat && !clickedNewChat && !state.newChatTok) throw new Error("Gemini New chat control unavailable");
      if (newChat && !clickedNewChat && state.newChatTok) {
        clickedNewChat = true;
        await invokeGeminiAction(win, "new", state.newChatTok);
        for (let retry = 0; retry < 5; retry++) {
          await sleepFn(500);
          state = await inspectState(win);
          if (state.editTok && !state.generating) break;
        }
      }

      if (state.generating) {
        await sleepFn(2000);
        continue;
      }

      if (!state.editTok) {
        throw new Error("Gemini.exe prompt input box not found (keep Gemini window open and logged in)");
      }

      assertCuaOk(
        await cua.callCuaTool(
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
        await sleepFn(300);
        const st2 = assertCuaOk(
          await cua.callCuaTool(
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
  };

  const close = async () => {
    if (cua && typeof cua.closeCuaBridge === "function") {
      await cua.closeCuaBridge().catch(() => {});
    }
  };

  return {
    platform: "win32",
    backend: useMsaa ? "win32-uia-msaa" : "win32-uia",
    appName: "Gemini.exe",
    locateWindow,
    inspectState,
    injectPrompt,
    close
  };
}

export function parseMacOSAxTimeout(raw, fallbackMs) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallbackMs;
  return Math.max(10_000, Math.min(120_000, Math.round(n)));
}

export function normalizeMacOSSendMode(raw) {
  const mode = String(raw || "auto").trim().toLowerCase();
  if (mode === "ax_only" || mode === "manual") return mode;
  return "auto";
}

export function createMacOSGeminiAdapter({
  execFileFn = execFile,
  scriptPath = path.join(DEFAULT_HUB_DIR, "gemini-macos-ax.js"),
  appName = "Gemini",
  axTimeoutMs = 25_000,
  injectTimeoutMs = 45_000,
  sendMode = "auto",
  sleepFn = defaultSleep,
  defaultWaitIdleSec = 180
} = {}) {
  const safeAxTimeoutMs = parseMacOSAxTimeout(axTimeoutMs, 25_000);
  const safeInjectTimeoutMs = parseMacOSAxTimeout(injectTimeoutMs, Math.max(45_000, safeAxTimeoutMs));
  const safeSendMode = normalizeMacOSSendMode(sendMode);

  const runAxAction = (action, stdinText = "", timeoutMs = safeAxTimeoutMs) =>
    new Promise((resolve, reject) => {
      const args = ["-l", "JavaScript", scriptPath, action, appName];
      if (action === "inject") args.push(safeSendMode);
      const child = execFileFn(
        "/usr/bin/osascript",
        args,
        { encoding: "utf8", timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const rawOut = String(stdout || "").trim();
          if (rawOut) {
            try {
              const parsed = JSON.parse(rawOut);
              return resolve(parsed);
            } catch {}
          }
          if (error) {
            const detail = String(stderr || error.message || "osascript AXUIElement failed").trim();
            return reject(new Error(`macOS AXUIElement (${action}) error: ${detail.slice(0, 300)}`));
          }
          reject(new Error(`macOS AXUIElement (${action}) returned non-JSON output: ${rawOut.slice(0, 200)}`));
        }
      );
      if (child?.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(stdinText, "utf8");
      }
    });

  const locateWindow = async () => {
    const res = await runAxAction("locate");
    if (!res?.found) {
      return {
        found: false,
        platform: "darwin",
        appName: res?.appName || "Gemini.app",
        minimized: Boolean(res?.minimized),
        error: res?.error || "Gemini.app window not found",
        raw: res?.raw || null
      };
    }
    return {
      found: true,
      platform: "darwin",
      appName: res.appName || "Gemini.app",
      pid: Number(res.pid) || null,
      window_id: Number(res.window_id) || 1,
      minimized: Boolean(res.minimized),
      raw: res.raw || null
    };
  };

  const inspectState = async () => {
    const res = await runAxAction("inspect");
    if (!res?.ok) {
      throw new Error(res?.error || "Failed to inspect Gemini.app Accessibility tree");
    }
    const tree = String(res.tree || "");
    const awaitingApproval = Boolean(res.awaitingApproval) || isAwaitingApproval(tree);
    return {
      tree,
      awaitingApproval,
      stopTok: res.stopTok || null,
      editTok: res.editTok || null,
      sendTok: res.sendTok || null,
      newChatTok: res.newChatTok || null,
      generating: Boolean(res.generating || res.stopTok)
    };
  };

  const injectPrompt = async (
    win,
    promptText,
    { newChat = false, maxWaitIdleSec = defaultWaitIdleSec, isCancelled = () => false } = {}
  ) => {
    const waitLoops = Math.max(1, Math.ceil(maxWaitIdleSec / 2));
    let clickedNewChat = false;
    for (let i = 0; i < waitLoops; i++) {
      if (isCancelled()) throw new Error("Request cancelled while waiting for Gemini.app idle");
      let state = await inspectState(win);

      if (newChat && !clickedNewChat && state.newChatTok) {
        clickedNewChat = true;
        const nc = await runAxAction("new_chat");
        if (!nc?.ok) {
          throw new Error(nc?.error || "Gemini.app New chat control unavailable");
        }
        for (let retry = 0; retry < 5; retry++) {
          await sleepFn(500);
          state = await inspectState(win);
          if (state.editTok && !state.generating) break;
        }
      }

      if (state.generating) {
        await sleepFn(2000);
        continue;
      }

      if (!state.editTok) {
        throw new Error("Gemini.app prompt input box not found (keep Gemini window open and logged in)");
      }

      const inj = await runAxAction("inject", promptText, safeInjectTimeoutMs);
      if (!inj?.ok) {
        const diag = inj?.diagnostics ? ` | diagnostics=${JSON.stringify(inj.diagnostics).slice(0, 500)}` : "";
        throw new Error((inj?.error || "Failed to inject prompt into Gemini.app via AXUIElement") + diag);
      }
      return {
        ok: true,
        ...(inj.method ? { method: inj.method } : {}),
        ...(typeof inj.verified === "boolean" ? { verified: inj.verified } : {}),
        ...(inj.manualConfirmRequired ? { manualConfirmRequired: true } : {})
      };
    }
    throw new Error(`Gemini.app stayed busy generating for >${maxWaitIdleSec}s`);
  };

  const close = async () => {};

  return {
    platform: "darwin",
    backend: "darwin-axuielement",
    appName: `${appName}.app`,
    locateWindow,
    inspectState,
    injectPrompt,
    close
  };
}

export function createUnsupportedGeminiAdapter(platform = process.platform) {
  const errMsg = `ask-gemini-mcp supports Windows (Gemini.exe via UIA) and macOS (Gemini.app via AXUIElement); detected platform=${platform}`;
  return {
    platform,
    backend: "unsupported",
    appName: "Gemini",
    locateWindow: async () => ({ found: false, platform, minimized: false, error: errMsg }),
    inspectState: async () => {
      throw new Error(errMsg);
    },
    injectPrompt: async () => {
      throw new Error(errMsg);
    },
    close: async () => {}
  };
}

export function createGeminiDesktopAdapter({
  platform = process.platform,
  env = process.env,
  cua = null,
  execFileFn = execFile,
  scriptDir = DEFAULT_HUB_DIR,
  sleepFn = defaultSleep,
  defaultWaitIdleSec = 180
} = {}) {
  if (platform === "win32") {
    return createWindowsGeminiAdapter({
      cua,
      execFileFn,
      scriptDir,
      useMsaa: env?.ASK_GEMINI_USE_MSAA === "1",
      sleepFn,
      defaultWaitIdleSec
    });
  }
  if (platform === "darwin") {
    const customTimeout = env?.ASK_GEMINI_MACOS_AX_TIMEOUT_MS;
    const axTimeoutMs = parseMacOSAxTimeout(customTimeout, 25_000);
    const injectTimeoutMs = customTimeout
      ? parseMacOSAxTimeout(customTimeout, 45_000)
      : 45_000;
    return createMacOSGeminiAdapter({
      execFileFn,
      scriptPath: path.join(scriptDir, "gemini-macos-ax.js"),
      appName: String(env?.ASK_GEMINI_MACOS_APP || "Gemini").trim() || "Gemini",
      axTimeoutMs,
      injectTimeoutMs,
      sendMode: normalizeMacOSSendMode(env?.ASK_GEMINI_MACOS_SEND_MODE),
      sleepFn,
      defaultWaitIdleSec
    });
  }
  return createUnsupportedGeminiAdapter(platform);
}
