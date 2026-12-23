import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  redactSecrets,
  redactMcpToolResult,
  checkSensitivePath,
  checkContainsSensitivePath,
  resolvePathWithSecurity,
  evaluateToolPolicy,
  createAuditLogger,
  assertSafeRegex,
  validateToolPathArgs
} from "../hub/security-core.mjs";
import { validatePolicyPatch } from "../hub/lib/openapi-bridge.mjs";
import { sanitizeChildEnv } from "../hub/mcp-hub.mjs";
import { findFilesSafe, grepSearchSafe, fsManageSafe } from "../hub/local-tools.mjs";
import { createOAuth2Manager } from "../hub/oauth2.mjs";
import { normalizeToolGroups, isToolEnabledForGroups } from "../hub/tools/tool-groups.mjs";
import { runDoctor } from "../hub/doctor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("Secret Shield redacts MCP resource.text and _meta fields", () => {
  const fakeKey = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890";
  const input = {
    content: [
      { type: "text", text: `ok ${fakeKey}` },
      { type: "resource", resource: { uri: "file:///a", text: `res ${fakeKey}` }, _meta: { token: fakeKey } }
    ],
    _meta: { nested: `meta ${fakeKey}` }
  };
  const { result, redactedCount } = redactMcpToolResult(input, { enabled: true });
  assert.ok(redactedCount >= 4, `expected >=4 redactions, got ${redactedCount}`);
  assert.ok(!result.content[0].text.includes(fakeKey));
  assert.ok(!result.content[1].resource.text.includes(fakeKey));
  assert.ok(!result.content[1]._meta.token.includes(fakeKey));
  assert.ok(!result._meta.nested.includes(fakeKey));
});

test("Sensitive Path Guard blocks DATA_DIR internal dirs and non-existent .env sidecars", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sec-"));
  try {
    const dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    for (const sub of ["edit_backups", "checkpoints", "trash", "tasks"]) {
      const hit = checkSensitivePath(path.join(dataDir, sub, "secret.bak"), { dataDir, userHome: tmpRoot });
      assert.equal(hit.blocked, true, `expected ${sub} to be blocked`);
    }
    const envPath = path.join(tmpRoot, "proj", ".env");
    const sidecarHit = checkSensitivePath(`${envPath}.local`, {
      dataDir,
      userHome: tmpRoot,
      blockedPaths: [envPath]
    });
    assert.equal(sidecarHit.blocked, true, "expected non-existent .env sidecar .env.local to be blocked");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("resolvePathWithSecurity rejects Windows UNC paths when sensitivePathGuard is on", () => {
  if (process.platform !== "win32") return;
  assert.throws(
    () => resolvePathWithSecurity("\\\\attacker.example\\share\\file.txt", { allowAllPaths: true, sensitivePathGuard: true }),
    /UNC network paths/i
  );
});

test("Audit logger redacts secrets before 1200-char truncation", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-audit-log-"));
  try {
    const logger = createAuditLogger({ dataDir: tmpDir, getSecretShieldEnabled: () => true });
    const fakeKey = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890";
    const straddling = "x".repeat(1190) + fakeKey;
    const entry = logger.log("test_tool", straddling);
    assert.ok(!entry.detail.includes("sk-proj-abcdef"), "straddling secret prefix must be redacted before slicing");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ReDoS guard rejects catastrophic nested quantifiers in assertSafeRegex and grepSearchSafe", () => {
  assert.throws(() => assertSafeRegex("(a+)+$"), /Unsafe regex/i);
  assert.throws(() => assertSafeRegex("([a-z]+)*b"), /Unsafe regex/i);
  assert.doesNotThrow(() => assertSafeRegex("function\\s+[a-zA-Z0-9_]+"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-redos-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "a".repeat(50) + "!\n", "utf8");
    const evilPattern = ["(a", "+)+$"].join("");
    assert.throws(
      () => grepSearchSafe({ rootDir: tmpDir, query: evilPattern, isRegex: true }),
      /Unsafe regex/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("validateToolPathArgs catches chrome-devtools-mcp path keys", () => {
  const seen = [];
  validateToolPathArgs(
    { filePaths: ["/a"], outputDirPath: "/b", requestFilePath: "/c", responseFilePath: "/d" },
    ["filePath", "filePaths", "path", "outputPath", "outputDirPath", "savePath", "files", "requestFilePath", "responseFilePath"],
    (p) => { seen.push(p); return p; }
  );
  assert.deepEqual(seen.sort(), ["/a", "/b", "/c", "/d"]);
});

test("validatePolicyPatch rejects non-string allowedRoots and invalid externalMcpServers", () => {
  const badRoots = validatePolicyPatch({ allowedRoots: [123] }, { authMode: "oauth2" });
  assert.equal(badRoots.ok, false);
  const badMcp = validatePolicyPatch({ externalMcpServers: { foo: { command: "" } } }, { authMode: "oauth2" });
  assert.equal(badMcp.ok, false);
  const good = validatePolicyPatch({ allowedRoots: ["E:\\proj"], externalMcpServers: { foo: { command: "node" } } }, { authMode: "oauth2" });
  assert.equal(good.ok, true);
});

test("sanitizeChildEnv strips sensitive credential env vars", () => {
  const prev = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-secret-value";
  try {
    const clean = sanitizeChildEnv({ CUSTOM_OK: "1" });
    assert.equal(clean.GEMINI_API_KEY, undefined);
    assert.equal(clean.CUSTOM_OK, "1");
  } finally {
    if (prev === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prev;
  }
});

test("OAuth2 safely handles __proto__ client_id and includes form-action 'self' on 403 CSP", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-oauth-"));
  try {
    const mgr = createOAuth2Manager({
      dataDir: tmpDir,
      getConfig: () => ({ authMode: "oauth2", port: 28790, publicDomain: "https://hub.example.com/" })
    });
    const makeRes = () => {
      const out = { status: 0, headers: {}, body: "" };
      return {
        writeHead(s, h) { out.status = s; out.headers = h || {}; },
        end(b) { out.body = String(b || ""); },
        out
      };
    };
    const challenge = "A".repeat(43);
    const getUrl = new URL(`http://127.0.0.1:28790/oauth/authorize?response_type=code&client_id=__proto__&redirect_uri=https://oauth-redirect.googleusercontent.com/r/callback&code_challenge=${challenge}&code_challenge_method=S256`);
    const res1 = makeRes();
    await mgr.handleOAuthHttp({ method: "GET", headers: { host: "127.0.0.1:28790" } }, res1, getUrl);
    assert.equal(res1.out.status, 200, "__proto__ client_id must not throw 500");

    const csrfMatch = res1.out.body.match(/name="_csrf"\s+value="([^"]+)"/);
    assert.ok(csrfMatch, "expected CSRF token in approval HTML");
    const postBody = new URLSearchParams({
      _csrf: csrfMatch[1],
      decision: "approve",
      client_id: "__proto__",
      redirect_uri: "https://oauth-redirect.googleusercontent.com/r/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      pin: "000000"
    }).toString();
    const res2 = makeRes();
    const fakeReq = {
      method: "POST",
      headers: { host: "127.0.0.1:28790" },
      async *[Symbol.asyncIterator]() { yield Buffer.from(postBody, "utf8"); }
    };
    await mgr.handleOAuthHttp(fakeReq, res2, new URL("http://127.0.0.1:28790/oauth/authorize"));
    assert.equal(res2.out.status, 403);
    assert.match(res2.out.headers["Content-Security-Policy"] || "", /form-action 'self'/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("devtools-bridge.mjs does not use Node 20.11+ import.meta.dirname and mixed-action OCR/vision/wait_task are not marked readOnlyHint=true", () => {
  const devtoolsSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "devtools-bridge.mjs"), "utf8");
  assert.ok(!devtoolsSrc.includes("import.meta.dirname"), "devtools-bridge.mjs must stay compatible with Node 20.0+");

  const serverSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "server.mjs"), "utf8");
  const roBlock = serverSrc.match(/const READ_ONLY_ANNOTATION_TOOLS = new Set\(\[([\s\S]*?)\]\);/);
  const mixedBlock = serverSrc.match(/const NON_DESTRUCTIVE_MIXED_TOOLS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(roBlock, "READ_ONLY_ANNOTATION_TOOLS block must exist");
  assert.ok(mixedBlock, "NON_DESTRUCTIVE_MIXED_TOOLS block must exist");
  for (const tool of ["desktop_ocr_find", "desktop_find_image", "vision_inspect", "wait_task"]) {
    assert.ok(!roBlock[1].includes(`"${tool}"`), `${tool} has side-effect params (click/sendInput) and must not advertise readOnlyHint=true`);
    assert.ok(mixedBlock[1].includes(`"${tool}"`), `expected ${tool} in NON_DESTRUCTIVE_MIXED_TOOLS`);
  }
});

test("v2.10.2 hardening: mixed-slash UNC, \\\\?\\ prefix, parent sensitive dirs, browser WAL/macOS/Linux, ReDoS & Secret Shield line prefixes", () => {
  if (process.platform === "win32") {
    assert.throws(
      () => resolvePathWithSecurity("/\\attacker.example\\share\\file.txt", { allowAllPaths: true, sensitivePathGuard: true }),
      /UNC network paths/i
    );
    assert.throws(
      () => resolvePathWithSecurity("\\/attacker.example/share/file.txt", { allowAllPaths: true, sensitivePathGuard: true }),
      /UNC network paths/i
    );
    assert.equal(
      checkSensitivePath("\\\\?\\C:\\Users\\TestUser\\.ssh\\newkey", { userHome: "C:\\Users\\TestUser" }).blocked,
      true
    );
  }

  const mockHome = path.resolve(os.tmpdir(), "mock-home-testuser");
  const mockDataDir = path.resolve(os.tmpdir(), "mock-hub-data");
  assert.equal(
    checkContainsSensitivePath(path.join(mockHome, ".codex"), { userHome: mockHome }).blocked,
    true
  );
  assert.equal(
    checkContainsSensitivePath(mockDataDir, { userHome: mockHome, dataDir: mockDataDir }).blocked,
    true
  );

  for (const p of [
    "C:\\Users\\Admin\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data For Account",
    "C:\\Users\\Admin\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Network\\Cookies-journal",
    "/Users/alice/Library/Application Support/Google/Chrome/Default/Login Data",
    "/home/alice/.config/google-chrome/Default/Cookies-wal",
    "/home/alice/.mozilla/firefox/abc.default/cookies.sqlite-wal"
  ]) {
    assert.equal(checkSensitivePath(p, { userHome: "/home/alice" }).blocked, true, `expected browser store blocked: ${p}`);
  }

  const r1 = redactSecrets("1: OPENAI_API_KEY=mySuperSecretVal123456\napp.env:2: api_key: mySuperSecretVal123456");
  assert.ok(r1.redactedCount >= 2, `expected >=2 line-prefixed redactions, got ${r1.redactedCount}`);
  assert.ok(!r1.text.includes("mySuperSecretVal123456"));

  const r2 = redactSecrets("SENDGRID_API_KEY=SG.abcdef1234567890.zyxwvutsrqponmlk");
  assert.ok(r2.redactedCount >= 1 && !r2.text.includes("SG.abcdef"));

  for (const badRe of ["((a+))+", "(a|aa)+", "(a+){20}"]) {
    assert.throws(() => assertSafeRegex(badRe), /Unsafe regex/i, `expected ReDoS rejected: ${badRe}`);
  }

  assert.equal(
    evaluateToolPolicy("browser_devtools", { action: "take_screenshot", args: { filePath: "/tmp/a.png" } }, { readOnlyMode: true }).allowed,
    false
  );
  assert.equal(
    evaluateToolPolicy("browser_devtools", { action: "lighthouse_audit", args: {} }, { readOnlyMode: true }).allowed,
    false
  );
  assert.equal(
    evaluateToolPolicy("desktop_window_control", { action: "replay_trajectory", args: {} }, { disableShell: true }).allowed,
    false
  );
});

test("v2.10.2 hardening: tool-groups fail-closed on invalid/none, recursive search & fs_manage parent guard", () => {
  assert.deepEqual(normalizeToolGroups(["coree"]), []);
  assert.deepEqual(normalizeToolGroups(["none"]), []);
  assert.equal(isToolEnabledForGroups("run_shell", ["coree"]), false);
  assert.equal(isToolEnabledForGroups("read_file", ["none"]), false);
  assert.equal(isToolEnabledForGroups("read_file", []), true);
  assert.equal(isToolEnabledForGroups("read_file", null), true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-guard-"));
  try {
    const sshDir = path.join(tmpDir, ".ssh");
    fs.mkdirSync(sshDir, { recursive: true });
    fs.writeFileSync(path.join(sshDir, "id_rsa"), "SECRET_KEY_BODY_XYZ\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "ok.txt"), "SECRET_KEY_BODY_XYZ\n", "utf8");
    const isSens = (p) => checkSensitivePath(p, { userHome: tmpDir }).blocked;
    const found = findFilesSafe({ rootDir: tmpDir, pattern: "*", isSensitivePath: isSens });
    assert.ok(found.files.includes("ok.txt"));
    assert.ok(!found.files.some((f) => f.includes("id_rsa")));

    const grepped = grepSearchSafe({ rootDir: tmpDir, query: "SECRET_KEY_BODY_XYZ", isSensitivePath: isSens });
    assert.equal(grepped.matchCount, 1);
    assert.ok(!grepped.matches.some((m) => m.includes("id_rsa")));

    const dst = path.join(tmpDir, "copy_out");
    assert.throws(
      () => fsManageSafe({
        action: "copy",
        sourcePath: tmpDir,
        destPath: dst,
        resolvePathSafe: (p) => path.resolve(p),
        assertNotSensitiveParent: (dir) => checkContainsSensitivePath(dir, { userHome: tmpDir })
      }),
      /SensitivePathGuard/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.10.2 hardening: OAuth2 CSP allows approved redirect origin, notifyDesktop uses env vars, doctor handles null config", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-v2102-"));
  try {
    const mgr = createOAuth2Manager({
      dataDir: tmpDir,
      getConfig: () => ({ authMode: "oauth2", port: 28790, publicDomain: "https://hub.example.com/" })
    });
    const out = { status: 0, headers: {}, body: "" };
    const fakeRes = {
      writeHead(s, h) { out.status = s; out.headers = h || {}; },
      end(b) { out.body = String(b || ""); }
    };
    const challenge = "B".repeat(43);
    const getUrl = new URL(`http://127.0.0.1:28790/oauth/authorize?response_type=code&client_id=testcli&redirect_uri=https://claude.ai/api/mcp/auth_callback&code_challenge=${challenge}&code_challenge_method=S256`);
    await mgr.handleOAuthHttp({ method: "GET", headers: { host: "127.0.0.1:28790" } }, fakeRes, getUrl);
    assert.equal(out.status, 200);
    assert.match(out.headers["Content-Security-Policy"] || "", /form-action 'self' https:\/\/claude\.ai/);

    const storageSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "lib", "storage-memory.mjs"), "utf8");
    assert.ok(storageSrc.includes("$env:HUB_NOTIFY_TITLE") && storageSrc.includes("$env:HUB_NOTIFY_MSG"));

    fs.writeFileSync(path.join(tmpDir, "config.json"), "null", "utf8");
    const doc = await runDoctor({ dataDir: tmpDir, rootDir: tmpDir });
    assert.equal(doc.ok, false);
    assert.ok(Array.isArray(doc.checks));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
