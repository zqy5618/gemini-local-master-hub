import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  buildGeminiPrompt,
  createGeminiDesktopAdapter,
  isAwaitingApproval,
  safeBoundedInt,
  sanitizeTaskId,
  validateTasksDir,
  acquireLock,
  markLockDetached,
  releaseLock,
  pruneOldReceipts
} from "../hub/ask-gemini-mcp.mjs";
import { checkContainsSensitivePath } from "../hub/security-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("Windows receipt paths survive inline prompts and offloaded task specs", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-spec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opts = {
    taskId: "check", mode: "analysis_only", workspace: "D:\\test project",
    receiptFile: "D:\\test project\\.gemini-hub-receipts\\check.done.md",
    detailFile: "D:\\test project\\.gemini-hub-receipts\\check.detail.md",
    promptFile: path.join(dir, "check.prompt.md")
  };
  const inline = buildGeminiPrompt({ ...opts, task: "hello" });
  const offloaded = buildGeminiPrompt({ ...opts, task: "hello\nworld" });
  assert.ok(offloaded.includes(opts.promptFile.replaceAll("\\", "/")));
  const spec = fs.readFileSync(opts.promptFile, "utf8");
  for (const text of [inline, offloaded, spec]) {
    assert.ok(text.includes("D:/test project/.gemini-hub-receipts/check.done.md"));
    assert.ok(text.includes("D:/test project/.gemini-hub-receipts/check.detail.md"));
  }
  assert.ok(spec.includes("hello\nworld"));
});

test("approval detection ignores disabled permission buttons from past turns", () => {
  const old = '[1] Button "允许一次" [enabled=false actions=[invoke]]';
  assert.equal(isAwaitingApproval(old), false);
  assert.equal(isAwaitingApproval('[2] Button "不允许"'), false);
  for (const name of ["允许一次", "允许", "允許一次", "Allow once", "Allow"]) {
    assert.equal(isAwaitingApproval(old + '\n[3] Button "' + name + '" [actions=[invoke]]'), true);
  }
});
const ASK_GEMINI_BIN = path.resolve(__dirname, "..", "hub", "ask-gemini-mcp.mjs");

test("ask-gemini-mcp: safeBoundedInt & sanitizeTaskId handle edge cases safely", () => {
  assert.equal(safeBoundedInt("abc", 150, 15, 600), 150);
  assert.equal(safeBoundedInt(NaN, 6000, 1000, 100000), 6000);
  assert.equal(safeBoundedInt(5, 150, 15, 600), 15);
  assert.equal(safeBoundedInt(9999, 150, 15, 600), 600);

  assert.match(sanitizeTaskId("   !!!   "), /^gm_\d+_[0-9a-f]{6}$/);
  assert.equal(sanitizeTaskId("a".repeat(80)).length, 48);
  assert.equal(sanitizeTaskId("task_01-ok"), "task_01-ok");
});

test("ask-gemini-mcp: validateTasksDir blocks reserved Hub internal dirs", () => {
  const hubDir = path.join(os.tmpdir(), "hub-dir-test");
  assert.equal(validateTasksDir(path.join(hubDir, "tasks"), hubDir).ok, false);
  assert.equal(validateTasksDir(path.join(hubDir, "trash", "sub"), hubDir).ok, false);
  assert.equal(validateTasksDir(path.join(hubDir, "receipts"), hubDir).ok, true);
});

test("ask-gemini-mcp: atomic lock lifecycle & detached grace period", () => {
  const tmpLock = path.join(os.tmpdir(), `test-ask-gemini-${Date.now()}-${Math.random().toString(16).slice(2)}.lock`);
  try {
    assert.equal(acquireLock("t1", 60, tmpLock).ok, true);
    assert.equal(acquireLock("t2", 60, tmpLock).ok, false);
    markLockDetached("t1", 60_000, tmpLock);
    const blocked = acquireLock("t2", 60, tmpLock);
    assert.equal(blocked.ok, false);
    assert.match(blocked.reason, /still be generating/);
    releaseLock("t1", tmpLock);
    assert.equal(fs.existsSync(tmpLock), false);
    assert.equal(acquireLock("t2", 60, tmpLock).ok, true);
  } finally {
    try { fs.unlinkSync(tmpLock); } catch {}
  }
});

test("ask-gemini-mcp: pruneOldReceipts removes only expired ask_gemini receipt files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ask-gemini-prune-"));
  try {
    const oldReceipt = path.join(dir, "ask_gemini_old1.done.md");
    const freshReceipt = path.join(dir, "ask_gemini_new1.done.md");
    const unrelated = path.join(dir, "notes.md");
    fs.writeFileSync(oldReceipt, "old", "utf8");
    fs.writeFileSync(freshReceipt, "new", "utf8");
    fs.writeFileSync(unrelated, "keep", "utf8");

    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldReceipt, oldDate, oldDate);
    fs.utimesSync(unrelated, oldDate, oldDate);

    const removed = pruneOldReceipts(dir, 7);
    assert.equal(removed, 1);
    assert.equal(fs.existsSync(oldReceipt), false);
    assert.equal(fs.existsSync(freshReceipt), true);
    assert.equal(fs.existsSync(unrelated), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ask-gemini-mcp: CLI --result awaits async handleGetTaskResult and reads receipt", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ask-gemini-cli-"));
  try {
    const taskId = "cli_ok_01";
    fs.writeFileSync(path.join(dir, `ask_gemini_${taskId}.done.md`), "CLI receipt OK", "utf8");
    const res = spawnSync(process.execPath, [ASK_GEMINI_BIN, "--result", taskId], {
      env: { ...process.env, ASK_GEMINI_TASKS_DIR: dir, GEMINI_HUB_DIR: dir },
      encoding: "utf8",
      timeout: 5000
    });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, "completed");
    assert.equal(parsed.result, "CLI receipt OK");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ask-gemini-mcp: sanitizeTaskId & BROWSER_CREDENTIAL_DIR_RE run in linear time on adversarial inputs", () => {
  const t0 = Date.now();
  const manyUnderscores = "_".repeat(50_000) + "a" + "_".repeat(50_000);
  assert.equal(sanitizeTaskId(manyUnderscores), "a");
  assert.match(sanitizeTaskId("_".repeat(50_000)), /^gm_\d+_[0-9a-f]{6}$/);
  assert.ok(Date.now() - t0 < 1000, "sanitizeTaskId must not suffer polynomial ReDoS");

  const t1 = Date.now();
  const adversarialPath = "/vivaldi/user data/" + "/bravesoftware/brave-browser/user data/".repeat(500) + "nope";
  const hit = checkContainsSensitivePath(adversarialPath, { userHome: "/tmp/no-home" });
  assert.equal(hit.blocked, true);
  assert.ok(Date.now() - t1 < 1000, "BROWSER_CREDENTIAL_DIR_RE must not suffer polynomial ReDoS");
});

test("ask-gemini-mcp: createGeminiDesktopAdapter selects platform backend cleanly", async () => {
  const winAdapter = createGeminiDesktopAdapter({ platform: "win32", env: {}, cua: {} });
  assert.equal(winAdapter.platform, "win32");
  assert.equal(winAdapter.backend, "win32-uia");

  const winMsaaAdapter = createGeminiDesktopAdapter({ platform: "win32", env: { ASK_GEMINI_USE_MSAA: "1" }, cua: {} });
  assert.equal(winMsaaAdapter.backend, "win32-uia-msaa");

  const macAdapter = createGeminiDesktopAdapter({ platform: "darwin", env: {} });
  assert.equal(macAdapter.platform, "darwin");
  assert.equal(macAdapter.backend, "darwin-axuielement");
  assert.equal(macAdapter.appName, "Gemini.app");

  const linuxAdapter = createGeminiDesktopAdapter({ platform: "linux", env: {} });
  assert.equal(linuxAdapter.backend, "unsupported");
  const loc = await linuxAdapter.locateWindow();
  assert.equal(loc.found, false);
  assert.match(loc.error, /Windows.*macOS/);
});

test("ask-gemini-mcp: macOS AXUIElement adapter locate, inspect, newChat, busy-wait & stdin inject", async () => {
  const calls = [];
  let inspectCount = 0;

  const mockExecFile = (exe, args, opts, cb) => {
    const action = args[3];
    let stdinCaptured = "";
    const stdin = {
      on: () => {},
      end: (data) => {
        stdinCaptured = String(data || "");
        calls.push({ exe, args, action, stdin: stdinCaptured });
        queueMicrotask(() => {
          if (action === "locate") {
            cb(null, JSON.stringify({
              ok: true, found: true, trusted: true, pid: 4242, window_id: 1, minimized: false,
              appName: "Gemini", raw: "Gemini (pid 4242) [window_id: 1]"
            }), "");
          } else if (action === "inspect") {
            inspectCount++;
            // First inspect reports generating=true to verify busy-wait retry
            if (inspectCount === 1) {
              cb(null, JSON.stringify({
                ok: true, generating: true, awaitingApproval: false,
                stopTok: "ax:2", editTok: "ax:5", sendTok: null, newChatTok: "ax:1", tree: '[2] AXButton "Stop"'
              }), "");
            } else {
              cb(null, JSON.stringify({
                ok: true, generating: false, awaitingApproval: false,
                stopTok: null, editTok: "ax:5", sendTok: "ax:6", newChatTok: "ax:1",
                tree: '[1] AXButton "New chat"\n[5] AXTextArea "Enter a prompt for Gemini"\n[6] AXButton "Send"'
              }), "");
            }
          } else if (action === "new_chat") {
            cb(null, JSON.stringify({ ok: true }), "");
          } else if (action === "inject") {
            cb(null, JSON.stringify({ ok: true }), "");
          }
        });
      }
    };
    return { stdin };
  };

  const macAdapter = createGeminiDesktopAdapter({
    platform: "darwin",
    env: { ASK_GEMINI_MACOS_APP: "Gemini" },
    execFileFn: mockExecFile,
    sleepFn: async () => {}
  });

  const win = await macAdapter.locateWindow();
  assert.equal(win.found, true);
  assert.equal(win.platform, "darwin");
  assert.equal(win.pid, 4242);

  const res = await macAdapter.injectPrompt(win, "Analyze repo\nline2", { newChat: true, maxWaitIdleSec: 10 });
  assert.equal(res.ok, true);
  assert.equal(calls.some((c) => c.exe === "/usr/bin/osascript" && c.action === "new_chat"), true);
  const injectCall = calls.find((c) => c.action === "inject");
  assert.ok(injectCall, "inject action must be called");
  assert.equal(injectCall.stdin, "Analyze repo\nline2");
  assert.equal(injectCall.args.includes("Analyze repo\nline2"), false, "prompt must be passed via stdin, not argv");
});

test("ask-gemini-mcp: macOS AXUIElement adapter surfaces Accessibility permission error cleanly", async () => {
  const mockExecFile = (_exe, _args, _opts, cb) => ({
    stdin: {
      on: () => {},
      end: () => queueMicrotask(() => cb(null, JSON.stringify({
        ok: false, found: false, trusted: false,
        error: "macOS Accessibility permission required for AXUIElement control."
      }), ""))
    }
  });

  const macAdapter = createGeminiDesktopAdapter({
    platform: "darwin",
    env: {},
    execFileFn: mockExecFile,
    sleepFn: async () => {}
  });

  const win = await macAdapter.locateWindow();
  assert.equal(win.found, false);
  assert.match(win.error, /Accessibility permission required/);
});

test("ask-gemini-mcp: Windows UIA adapter locates, inspects, and injects via cua bridge", async () => {
  const cuaCalls = [];
  const mockCua = {
    callCuaTool: async (tool, params) => {
      cuaCalls.push({ tool, params });
      if (tool === "list_windows") {
        return { content: [{ text: "Gemini.exe (pid 8888) [window_id: 12345] Gemini" }] };
      }
      if (tool === "get_window_state") {
        return {
          content: [{
            text: 'snapshot_id=sdeadbeef\n[1] Edit "Enter a prompt for Gemini"\n[2] Button "Send"\n[3] Button "New chat"'
          }]
        };
      }
      return { content: [{ text: "ok" }] };
    },
    closeCuaBridge: async () => {}
  };

  const winAdapter = createGeminiDesktopAdapter({
    platform: "win32",
    env: {},
    cua: mockCua,
    sleepFn: async () => {}
  });

  const win = await winAdapter.locateWindow();
  assert.equal(win.found, true);
  assert.equal(win.pid, 8888);
  assert.equal(win.window_id, 12345);

  const st = await winAdapter.inspectState(win);
  assert.equal(st.generating, false);
  assert.equal(st.editTok, "sdeadbeef:1");
  assert.equal(st.sendTok, "sdeadbeef:2");

  const inj = await winAdapter.injectPrompt(win, "hello win", { newChat: false, maxWaitIdleSec: 10 });
  assert.equal(inj.ok, true);
  assert.equal(cuaCalls.some((c) => c.tool === "set_value" && c.params.value === "hello win"), true);
  assert.equal(cuaCalls.some((c) => c.tool === "click" && c.params.element_token === "sdeadbeef:2"), true);
});

test("ask-gemini-mcp (PR #12): newChat:true clicks New chat immediately even when another thread is generating", async () => {
  let stateCalls = 0;
  let newChatClicks = 0;
  const mockCua = {
    callCuaTool: async (tool, params) => {
      if (tool === "get_window_state") {
        stateCalls++;
        if (stateCalls === 1) {
          // Initial thread is busy generating, but New chat button is available
          return {
            content: [{
              text: 'snapshot_id=s11111111\n[1] Button "Stop"\n[2] Edit "Enter a prompt for Gemini"\n[3] Button "New chat"'
            }]
          };
        }
        return {
          content: [{
            text: 'snapshot_id=s22222222\n[2] Edit "Enter a prompt for Gemini"\n[3] Button "New chat"\n[4] Button "Send"'
          }]
        };
      }
      if (tool === "click" && params.element_token === "s11111111:3") {
        newChatClicks++;
      }
      return { content: [{ text: "ok" }] };
    },
    closeCuaBridge: async () => {}
  };

  let sleepCalls = 0;
  const winAdapter = createGeminiDesktopAdapter({
    platform: "win32",
    env: {},
    cua: mockCua,
    sleepFn: async (ms) => { if (ms >= 2000) sleepCalls++; }
  });

  const res = await winAdapter.injectPrompt({ pid: 100, window_id: 200 }, "fresh task", { newChat: true, maxWaitIdleSec: 10 });
  assert.equal(res.ok, true);
  assert.equal(newChatClicks, 1, "must click New chat exactly once without blocking on unrelated generating thread");
  assert.equal(sleepCalls, 0, "must not hit 2000ms busy-wait loop when New chat switches to an idle thread");
});

test("ask-gemini-mcp (Issue #13): macOS adapter respects configurable AX timeout, sendMode & diagnostics", async () => {
  const captured = [];
  const mockExecFile = (exe, args, opts, cb) => ({
    stdin: {
      on: () => {},
      end: (stdinData) => {
        const action = args[3];
        captured.push({ exe, args, timeout: opts.timeout, action, stdinData });
        queueMicrotask(() => {
          if (action === "inspect") {
            cb(null, JSON.stringify({
              ok: true, generating: false, awaitingApproval: false,
              stopTok: null, editTok: "ax:5", sendTok: null, newChatTok: "ax:1", tree: '[5] AXTextArea "Ask Gemini"'
            }), "");
          } else if (action === "inject") {
            cb(null, JSON.stringify({
              ok: true, method: "ax_diff", verified: true, verifyReason: "input_cleared"
            }), "");
          }
        });
      }
    }
  });

  const macAdapter = createGeminiDesktopAdapter({
    platform: "darwin",
    env: {
      ASK_GEMINI_MACOS_APP: "Gemini",
      ASK_GEMINI_MACOS_AX_TIMEOUT_MS: "60000",
      ASK_GEMINI_MACOS_SEND_MODE: "ax_only"
    },
    execFileFn: mockExecFile,
    sleepFn: async () => {}
  });

  const res = await macAdapter.injectPrompt({ pid: 42, window_id: 1 }, "run mac test", { newChat: false, maxWaitIdleSec: 10 });
  assert.equal(res.ok, true);
  assert.equal(res.method, "ax_diff");
  assert.equal(res.verified, true);
  const inspectCall = captured.find((c) => c.action === "inspect");
  const injectCall = captured.find((c) => c.action === "inject");
  assert.equal(inspectCall.timeout, 60000);
  assert.equal(injectCall.timeout, 60000);
  assert.equal(injectCall.args[5], "ax_only");

  // Failure path should include diagnostics summary for debugging unlabelled controls
  const failAdapter = createGeminiDesktopAdapter({
    platform: "darwin",
    env: {},
    execFileFn: (_exe, args, opts, cb) => ({
      stdin: {
        on: () => {},
        end: () => queueMicrotask(() => {
          if (args[3] === "inspect") {
            cb(null, JSON.stringify({ ok: true, generating: false, editTok: "ax:5", tree: "" }), "");
          } else {
            assert.equal(opts.timeout, 45000, "default macOS inject timeout should be 45000ms");
            cb(null, JSON.stringify({
              ok: false,
              error: "Send button not found",
              diagnostics: { scope: "ancestor_2", bundleId: "com.google.GeminiMacOS", buttons: [{ idx: 0, label: "button", enabled: true }] }
            }), "");
          }
        })
      }
    }),
    sleepFn: async () => {}
  });

  await assert.rejects(
    () => failAdapter.injectPrompt({ pid: 42, window_id: 1 }, "hello", { newChat: false, maxWaitIdleSec: 10 }),
    /Send button not found.*com\.google\.GeminiMacOS/
  );
});

test("ask-gemini-mcp (Issue #13): gemini-macos-ax.js recognizes com.google.GeminiMacOS & resolves unlabelled Send buttons", () => {
  const axSrc = fs.readFileSync(path.resolve(__dirname, "..", "hub", "gemini-macos-ax.js"), "utf8").replace(/^#!.*\r?\n/, "");
  const sandbox = {
    ObjC: { import: () => {}, unwrap: (x) => x },
    $: {},
    Application: () => ({ applicationProcesses: () => [] }),
    delay: () => {}
  };
  vm.runInNewContext(axSrc, sandbox);

  assert.equal(sandbox.KNOWN_BUNDLE_IDS.includes("com.google.GeminiMacOS"), true);

  const editFrame = { x: 100, y: 600, w: 500, h: 60, cx: 350, cy: 630 };
  const makeBtn = (idx, label, id, enabled, x, y, w = 32, h = 32) => ({
    el: { id: `btn_${idx}` },
    index: idx,
    label,
    identifier: id,
    enabled,
    frame: { x, y, w, h, cx: x + w / 2, cy: y + h / 2 },
    meta: { role: "AXButton", label, identifier: id, enabled }
  });

  // 1. Explicit AXIdentifier match even when label is generic "button"
  const byId = sandbox.resolveSendButton(
    [],
    [
      makeBtn(0, "Attach", "attach_btn", true, 120, 620),
      makeBtn(1, "button", "composer_send_button", true, 560, 620)
    ],
    editFrame,
    false
  );
  assert.equal(byId?.method, "ax_label");
  assert.equal(byId?.button?.index, 1);

  // 2. State diff match: unlabelled AXButton "button" newly appears or transitions disabled -> enabled
  const preButtons = [
    makeBtn(0, "button", "", true, 120, 620),
    makeBtn(1, "button", "", false, 560, 620)
  ];
  const postButtonsDiff = [
    makeBtn(0, "button", "", true, 120, 620),
    makeBtn(1, "button", "", true, 560, 620)
  ];
  const byDiff = sandbox.resolveSendButton(preButtons, postButtonsDiff, editFrame, false);
  assert.equal(byDiff?.method, "ax_diff");
  assert.equal(byDiff?.button?.index, 1);

  // 3. Geometry fallback: static unlabelled buttons beside composer -> selects rightmost button in send zone
  const staticButtons = [
    makeBtn(0, "button", "", true, 120, 620), // left side (+)
    makeBtn(1, "Voice", "", true, 510, 620),  // excluded non-send button
    makeBtn(2, "button", "", true, 560, 620)  // rightmost unlabelled Send button
  ];
  const byGeom = sandbox.resolveSendButton(staticButtons, staticButtons, editFrame, true);
  assert.equal(byGeom?.method, "ax_geometry");
  assert.equal(byGeom?.button?.index, 2);
});
