import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildGeminiPrompt,
  isAwaitingApproval,
  safeBoundedInt,
  sanitizeTaskId,
  validateTasksDir,
  acquireLock,
  markLockDetached,
  releaseLock,
  pruneOldReceipts
} from "../hub/ask-gemini-mcp.mjs";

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
