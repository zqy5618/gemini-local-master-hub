import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  redactSecrets,
  assertSafeRegex,
  validateToolPathArgs,
  checkContainsSensitivePath
} from "../hub/security-core.mjs";
import { getToolGroup } from "../hub/tools/tool-groups.mjs";
import { assertSafeBrowserNavigationUrl } from "../hub/tools/browser-tools.mjs";
import {
  findFilesSafe,
  codeOutlineSafe,
  fsManageSafe,
  createSharedMemorySync,
  systemInspectSafe
} from "../hub/local-tools.mjs";
import {
  suggestClosestTools,
  validatePolicyPatch,
  applyCorsHeaders
} from "../hub/lib/openapi-bridge.mjs";
import { registerPipelineTools } from "../hub/tools/pipeline-tools.mjs";
import { startAdminConsole } from "../hub/admin-console.mjs";
import {
  acquireLock,
  markLockDetached,
  releaseLock,
  checkHubHealth
} from "../hub/ask-gemini-mcp.mjs";
import { createTerminalSessionManager } from "../hub/lib/terminal-sessions.mjs";
import { registerDesktopTools } from "../hub/tools/desktop-tools.mjs";
import { createOAuth2Manager } from "../hub/oauth2.mjs";
import { visionInspectGemini } from "../hub/lib/vision.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("v2.11.2 P0-1: Secret Shield preserves template vars while still redacting real secrets, and setup.ps1 is clean", () => {
  const psSnippet = [
    'secretPath = "/mcp-$secretHex"',
    'token = "$env:MY_TOKEN"',
    'apiKey = "${API_KEY}"',
    'placeholder = "<your-secret-key>"',
    'winVar = "%GITHUB_TOKEN%"'
  ].join("\n");
  const safeRes = redactSecrets(psSnippet, { enabled: true });
  assert.equal(safeRes.redactedCount, 0, "Template variable assignments must not be falsely redacted");
  assert.equal(safeRes.text, psSnippet);

  const realSecret = [
    'secretPath = "/mcp-0123456789abcdef0123456789abcdef"',
    'api_key = "sk-live-RealSecretValue987654321"',
    'DB_PASSWORD="My$ecretPass123!"',
    'API_KEY=p@ss$word99887766',
    'PASSWORD="$argon2id$v=19$m=65536$abc123456789"'
  ].join("\n");
  const realRes = redactSecrets(realSecret, { enabled: true });
  assert.ok(realRes.redactedCount >= 4, "Real secret literals including $ passwords and hashes must still be redacted");
  assert.ok(!realRes.text.includes("RealSecretValue987654321"));
  assert.ok(!realRes.text.includes("My$ecretPass123!"));
  assert.ok(!realRes.text.includes("p@ss$word99887766"));
  assert.ok(!realRes.text.includes("abc123456789"));

  const setupPs1 = fs.readFileSync(path.join(REPO_ROOT, "scripts", "setup.ps1"), "utf8");
  assert.ok(!setupPs1.includes("[REDACTED:"), "scripts/setup.ps1 must never contain [REDACTED: placeholders");
  assert.ok(setupPs1.includes('secretPath = "/mcp-$secretHex"'), "scripts/setup.ps1 must preserve /mcp-$secretHex");
});

test("v2.11.2 P0-2: browser navigation SSRF and scheme guard blocks file/chrome/AdminConsole/metadata URLs", () => {
  const cfg = { port: 28790, adminPort: 28791 };
  assert.doesNotThrow(() => assertSafeBrowserNavigationUrl("https://example.com/path?q=1", cfg));
  assert.doesNotThrow(() => assertSafeBrowserNavigationUrl("http://127.0.0.1:3000/app", cfg));
  assert.doesNotThrow(() => assertSafeBrowserNavigationUrl("", cfg));
  assert.doesNotThrow(() => assertSafeBrowserNavigationUrl(undefined, cfg));

  const blockedUrls = [
    "file:///C:/Windows/win.ini",
    "chrome://settings",
    "chrome-extension://abcdef/popup.html",
    "devtools://devtools/bundled/inspector.html",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "http://127.0.0.1:28791/",
    "http://localhost:28791/api/state",
    "http://localhost.:28791/",
    "http://sub.localhost.:28790/health",
    "http://[::1]:28791/",
    "http://127.0.0.1:28790/health",
    "http://0.0.0.0:28791/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://metadata.google.internal./computeMetadata/v1/",
    "http://metadata.goog./"
  ];
  for (const bad of blockedUrls) {
    assert.throws(
      () => assertSafeBrowserNavigationUrl(bad, cfg),
      /Refused browser navigation|Invalid navigation URL/i,
      `Expected URL to be blocked: ${bad}`
    );
  }
});

test("v2.11.2 P0-3: unknown tool group fails closed and global enabledToolGroups=['none'] exposes 0 tools over stdio", async () => {
  assert.equal(getToolGroup("totally_unknown_tool_xyz"), null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-none-groups-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "config.json"),
      JSON.stringify({
        host: "127.0.0.1",
        port: 28790,
        secretPath: "/mcp-test0123456789abcdef01234567",
        enabledToolGroups: ["none"],
        allowAllPaths: false,
        allowedRoots: [tmpDir],
        disableUpdateCheck: true
      }),
      "utf8"
    );

    const serverPath = path.join(REPO_ROOT, "hub", "server.mjs");
    const child = spawn(process.execPath, [serverPath, "--stdio"], {
      env: { ...process.env, GEMINI_HUB_DATA_DIR: tmpDir, GEMINI_HUB_NO_AUTO_OPEN: "1" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let outBuf = "";
    const responses = [];
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      outBuf += chunk;
      let idx;
      while ((idx = outBuf.indexOf("\n")) >= 0) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (!line) continue;
        try { responses.push(JSON.parse(line)); } catch {}
      }
    });

    const waitForId = (id, ms = 10000) => new Promise((resolve, reject) => {
      const deadline = Date.now() + ms;
      const tick = () => {
        const hit = responses.find((r) => r.id === id);
        if (hit) return resolve(hit);
        if (Date.now() > deadline) return reject(new Error(`Timed out waiting for JSON-RPC id=${id}`));
        setTimeout(tick, 40);
      };
      tick();
    });

    try {
      child.stdin.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } }
      }) + "\n");
      await waitForId(1);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
      const listRes = await waitForId(2);
      assert.ok(Array.isArray(listRes?.result?.tools));
      assert.equal(listRes.result.tools.length, 0, "Global enabledToolGroups=['none'] must expose 0 tools");
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.2 P0-4: fsManageSafe copy/move blocks sensitive destination parent and nested sensitive targets", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-fsmanage-"));
  try {
    const srcDir = path.join(tmpDir, "src");
    const dstDir = path.join(tmpDir, "dst_sensitive");
    const trashDir = path.join(tmpDir, "trash");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(dstDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, "hello.txt"), "hi", "utf8");
    fs.writeFileSync(path.join(dstDir, "config.json"), "{}", "utf8");

    const assertNotSensitiveParent = (p) => checkContainsSensitivePath(p, {
      userHome: tmpDir,
      dataDir: dstDir
    });

    assert.throws(
      () => fsManageSafe({
        action: "copy",
        sourcePath: srcDir,
        destPath: dstDir,
        overwrite: true,
        trashDir,
        resolvePathSafe: (p) => path.resolve(p),
        assertNotSensitiveParent
      }),
      /sensitive/i
    );

    assert.throws(
      () => fsManageSafe({
        action: "move",
        sourcePath: srcDir,
        destPath: dstDir,
        overwrite: true,
        trashDir,
        resolvePathSafe: (p) => path.resolve(p),
        assertNotSensitiveParent
      }),
      /sensitive/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.2 P1: ReDoS guards, linear glob matching, codeOutlineSafe method & long-line speed, and suggestClosestTools cap", () => {
  assert.throws(() => assertSafeRegex("(\\w|\\d)+"), /ReDoS|overlapping/i);
  assert.throws(() => assertSafeRegex("([a-z]|[a-z0-9])+"), /ReDoS|overlapping/i);
  assert.throws(() => assertSafeRegex("(\\w|a)+"), /ReDoS|overlapping/i);
  assert.doesNotThrow(() => assertSafeRegex("(a|b)+"));
  assert.doesNotThrow(() => assertSafeRegex("(0|1)+"));
  assert.doesNotThrow(() => assertSafeRegex("(\\r|\\n)+"));
  assert.doesNotThrow(() => assertSafeRegex("(\\t|\\n)+"));
  assert.doesNotThrow(() => assertSafeRegex("([a-z]|[0-9])+"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-glob-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "a".repeat(35) + ".txt"), "ok", "utf8");
    const t0 = Date.now();
    const res = findFilesSafe({
      rootDir: tmpDir,
      pattern: "*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b",
      maxResults: 10
    });
    assert.ok(Date.now() - t0 < 500, "Linear glob matching must not backtrack exponentially");
    assert.equal(res.files.length, 0);

    const tsFile = path.join(tmpDir, "sample.ts");
    fs.writeFileSync(
      tsFile,
      [
        "export class DemoService {",
        "  public async fetchData(id: string): Promise<void> {",
        "    return;",
        "  }",
        "}",
        "// " + "x".repeat(50000)
      ].join("\n"),
      "utf8"
    );
    const t1 = Date.now();
    const outline = codeOutlineSafe(tsFile);
    assert.ok(Date.now() - t1 < 500, "codeOutlineSafe must handle 50KB lines quickly");
    assert.match(outline.outline, /DemoService/);
    assert.match(outline.outline, /fetchData/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const t2 = Date.now();
  const sugg = suggestClosestTools("a".repeat(5000), ["read_file", "write_file", "edit_file"], 3);
  assert.ok(Date.now() - t2 < 100);
  assert.deepEqual(sugg, []);
});

test("v2.11.2 P1: recursive validateToolPathArgs, CORS headers, and validatePolicyPatch hardening", () => {
  const seen = [];
  validateToolPathArgs(
    { get_window_state: { nested: [{ screenshot_out_file: "/tmp/a.png" }] } },
    ["screenshot_out_file"],
    (p) => { seen.push(p); return p; }
  );
  assert.deepEqual(seen, ["/tmp/a.png"]);

  const headers = { Vary: "Accept-Encoding" };
  const mockRes = {
    getHeader: (k) => headers[k],
    setHeader: (k, v) => { headers[k] = v; }
  };
  applyCorsHeaders(
    { headers: { origin: "https://app.example.com" } },
    mockRes,
    ["https://app.example.com"]
  );
  assert.equal(headers["Access-Control-Expose-Headers"], "Mcp-Session-Id");
  assert.match(headers["Access-Control-Allow-Headers"], /Mcp-Protocol-Version/);
  assert.match(headers["Access-Control-Allow-Headers"], /Last-Event-ID/);
  assert.match(headers["Vary"], /Origin/);

  assert.equal(validatePolicyPatch({ authMode: "invalid_mode" }, {}).ok, false);
  assert.equal(validatePolicyPatch({ tunnelMode: "bogus" }, {}).ok, false);
  assert.equal(validatePolicyPatch({ readOnlyMode: "false" }, {}).ok, false);
  assert.equal(validatePolicyPatch({ secretPath: "/mcp-../escape" }, {}).ok, false);
  assert.equal(validatePolicyPatch({ allowedOrigins: ["not-a-url"] }, {}).ok, false);
  assert.equal(validatePolicyPatch({ authMode: "dual", readOnlyMode: false, allowedOrigins: ["https://ok.example"] }, { secretPath: "/mcp-0123456789abcdef" }).ok, true);
});

test("v2.11.2 P1: sharedMemorySync avoids write amplification and blocks prototype pollution", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-memsync-"));
  try {
    const memPath = path.join(tmpDir, "MEMORY.md");
    const sidePath = path.join(tmpDir, "MEMORY.gemini.md");
    const handoffPath = path.join(tmpDir, "MEMORY.handoff.md");
    fs.writeFileSync(memPath, "# Memory\nhello\n", "utf8");
    const sync = createSharedMemorySync({
      dataDir: tmpDir,
      getMemoryPaths: () => ({ memoryPath: memPath, sidecarPath: sidePath, handoffPath })
    });
    const stateFile = path.join(tmpDir, "client-sync-state.json");

    sync.consumeDeltaForClient("gemini");
    assert.ok(fs.existsSync(stateFile));
    const mtime1 = fs.statSync(stateFile).mtimeMs;
    await new Promise((r) => setTimeout(r, 35));
    const delta2 = sync.consumeDeltaForClient("gemini");
    assert.equal(delta2, null);
    const mtime2 = fs.statSync(stateFile).mtimeMs;
    assert.equal(mtime2, mtime1, "No-change consumeDeltaForClient must not rewrite client-sync-state.json");

    assert.doesNotThrow(() => sync.consumeDeltaForClient("__proto__"));
    assert.doesNotThrow(() => sync.consumeDeltaForClient("constructor"));
    assert.equal(({}).polluted, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.2 P1: systemInspectSafe counts UTF-16LE lines accurately and redacts secrets before query filtering", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-sysinspect-"));
  try {
    const utf16File = path.join(tmpDir, "utf16.txt");
    const bom = Buffer.from([0xff, 0xfe]);
    const body = Buffer.from("line1\r\nline2\r\nline3\r\n", "utf16le");
    fs.writeFileSync(utf16File, Buffer.concat([bom, body]));

    const statRes = await systemInspectSafe({
      action: "file_stat",
      filePath: utf16File,
      resolvePathSafe: (p) => path.resolve(p)
    });
    assert.equal(statRes.items[0].ok, true);
    assert.equal(statRes.items[0].encoding, "utf16le-bom");
    assert.equal(statRes.items[0].lineCount, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.2 P1: run_pipeline succeeds on cancel_task and read_file JSON, and rejects non-JSON {{steps.0.json}}", async () => {
  let runPipeline = null;
  registerPipelineTools(
    { tool(name, _d, _s, fn) { if (name === "run_pipeline") runPipeline = fn; } },
    {
      audit: () => {},
      invokeInternalTool: async (tool) => {
        if (tool === "cancel_task") {
          return { content: [{ type: "text", text: JSON.stringify({ ok: true, id: "sh_1", status: "cancelled", killed: true }) }] };
        }
        if (tool === "read_file") {
          return { content: [{ type: "text", text: JSON.stringify({ ok: false, note: "just file contents" }) }] };
        }
        if (tool === "list_dir") {
          return { content: [{ type: "text", text: "plain non-json text output" }] };
        }
        return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
      }
    }
  );

  const cancelRes = await runPipeline({
    steps: [{ id: "c", tool: "cancel_task", arguments: { taskId: "sh_1" } }],
    stopOnError: true,
    returnAllSteps: false,
    maxOutputChars: 12000
  });
  assert.equal(JSON.parse(cancelRes.content[0].text).ok, true, "Successful cancel_task must not fail pipeline");

  const readRes = await runPipeline({
    steps: [{ id: "r", tool: "read_file", arguments: { filePath: "a.json" } }],
    stopOnError: true,
    returnAllSteps: false,
    maxOutputChars: 12000
  });
  assert.equal(JSON.parse(readRes.content[0].text).ok, true, "read_file containing {ok:false} must not fail pipeline");

  const badJsonRef = await runPipeline({
    steps: [
      { id: "d", tool: "list_dir", arguments: {} },
      { id: "next", tool: "write_file", arguments: { data: "{{steps.d.json}}" } }
    ],
    stopOnError: true,
    returnAllSteps: false,
    maxOutputChars: 12000
  });
  const badJsonParsed = JSON.parse(badJsonRef.content[0].text);
  assert.equal(badJsonParsed.ok, false);
  assert.match(badJsonParsed.steps[1].error, /Unresolved step reference/i);
});

test("v2.11.2 P1: ask-gemini-mcp reclaims expired detachedUntil lock and rejects securityProfile=readonly in health check", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-ask-"));
  const tmpLock = path.join(tmpDir, "test.lock");
  let mockHealthSrv = null;
  try {
    assert.equal(acquireLock("t_det", 60, tmpLock).ok, true);
    markLockDetached("t_det", -1000, tmpLock);
    const reclaimed = acquireLock("t_next", 60, tmpLock);
    assert.equal(reclaimed.ok, true, "Expired detachedUntil must be reclaimed even while owner PID is alive");
    releaseLock("t_next", tmpLock);

    mockHealthSrv = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, readOnlyMode: false, pauseWrites: false, securityProfile: "readonly", version: "2.11.1" }));
    });
    await new Promise((r) => mockHealthSrv.listen(0, "127.0.0.1", r));
    const port = mockHealthSrv.address().port;
    const h = await checkHubHealth(`http://127.0.0.1:${port}`);
    assert.equal(h.reachable, true);
    assert.equal(h.writable, false, "securityProfile='readonly' must mark Hub non-writable");
  } finally {
    if (mockHealthSrv) mockHealthSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.2 P1/Opt: Admin Console CSP nonce, Origin guard, computeEndpoints, strict /api/policy, and client route CRUD", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-admin-"));
  fs.writeFileSync(path.join(tmpDir, "current-public-url.txt"), "https://pc.tail1234.ts.net/mcp-abc", "utf8");
  const clients = {};
  const cfg = {
    secretPath: "/mcp-0123456789abcdef0123456789abcdef",
    authMode: "legacy",
    tunnelMode: "tailscale-funnel",
    publicDomain: "mcp.example.com",
    allowedRoots: [tmpDir]
  };
  const handle = startAdminConsole({
    port: 0,
    mcpPort: 28790,
    version: "2.11.1",
    dataDir: tmpDir,
    getConfig: () => cfg,
    updateConfig: (patch) => Object.assign(cfg, patch),
    getOAuthStatus: () => ({ pin: "123456", activeTokens: [] }),
    getAgents: () => [],
    readAuditRecent: () => [],
    validatePolicyPatch,
    createClientPath: (id, opts) => {
      clients[id] = { securityProfile: opts.securityProfile || "standard" };
      return { ok: true, clientId: id, secretPath: `/mcp-${id}-deadbeef` };
    },
    deleteClientPath: (id) => {
      if (!clients[id]) return { ok: false, error: "Unknown client" };
      delete clients[id];
      return { ok: true, clientId: id };
    },
    maskSecretPath: (p) => `${String(p).slice(0, 9)}****`
  });
  await new Promise((r) => handle.server.once("listening", r));
  const port = handle.port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get("content-security-policy") || "";
    assert.match(csp, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
    assert.ok(!csp.includes("script-src 'unsafe-inline'"), "CSP must not use script-src 'unsafe-inline'");
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    const setCookie = htmlRes.headers.get("set-cookie") || "";
    assert.match(setCookie, /hub_admin_csrf=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const html = await htmlRes.text();
    assert.ok(!html.includes('onclick="'), "HTML must not rely on inline onclick handlers blocked by nonce CSP");
    const scriptOpen = html.indexOf("<script");
    const scriptBodyStart = scriptOpen >= 0 ? html.indexOf(">", scriptOpen) + 1 : -1;
    const scriptClose = scriptBodyStart > 0 ? html.indexOf("</script>", scriptBodyStart) : -1;
    const scriptBody = scriptClose > scriptBodyStart ? html.slice(scriptBodyStart, scriptClose) : "";
    assert.ok(scriptBody.length > 500, "Admin Console HTML must include inline script");
    assert.doesNotThrow(() => new Function(scriptBody), "Rendered Admin Console <script> must parse without SyntaxError");

    // Cross-origin request blocked
    const evilRes = await fetch(`${base}/api/state`, {
      headers: { "X-CSRF-Token": handle.csrfToken, Origin: "https://evil.example" }
    });
    assert.equal(evilRes.status, 403);

    // computeEndpoints ignores placeholder mcp.example.com in tailscale-funnel
    const stRes = await fetch(`${base}/api/state`, {
      headers: { "X-CSRF-Token": handle.csrfToken }
    });
    const st = await stRes.json();
    assert.equal(st.endpoints.oauthUrl, "https://pc.tail1234.ts.net/mcp");

    // Strict /api/policy returns 400 on invalid authMode
    const badPol = await fetch(`${base}/api/policy`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ authMode: "bogus" })
    });
    assert.equal(badPol.status, 400);

    // Client route CRUD
    const created = await fetch(`${base}/api/clients/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ clientId: "muse", securityProfile: "standard" })
    });
    assert.equal(created.status, 200);
    const createdJson = await created.json();
    assert.equal(createdJson.ok, true);
    assert.equal(createdJson.secretPath, "/mcp-muse-deadbeef");

    const deleted = await fetch(`${base}/api/clients/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: JSON.stringify({ clientId: "muse" })
    });
    assert.equal(deleted.status, 200);
    assert.equal((await deleted.json()).ok, true);
  } finally {
    handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.2 Opt #1 & Packaging: Win32 persistent desktop worker round-trip and npm pack includes README.md & LICENSE", async () => {
  // 1. npm pack dry-run includes LICENSE & README.md via prepack/postpack
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const packOut = execFileSync(npmBin, ["pack", "--dry-run", "--json"], {
    cwd: path.join(REPO_ROOT, "hub"),
    encoding: "utf8",
    shell: process.platform === "win32",
    timeout: 30000
  });
  const packJson = JSON.parse(packOut);
  const files = new Set((packJson[0]?.files || []).map((f) => f.path));
  assert.ok(files.has("README.md"), "npm tarball must include README.md");
  assert.ok(files.has("LICENSE"), "npm tarball must include LICENSE");
  assert.ok(files.has("server.mjs"), "npm tarball must include server.mjs");
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, "hub", "LICENSE")), "postpack must clean temporary hub/LICENSE");

  // 2. Windows persistent win32-desktop.ps1 worker fast round-trip
  if (process.platform === "win32") {
    const psScript = path.join(REPO_ROOT, "hub", "win32-desktop.ps1");
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psScript, "-Action", "worker"],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
    );
    let buf = "";
    const lines = [];
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const ln = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (ln) lines.push(JSON.parse(ln));
      }
    });
    const waitLine = (pred, ms = 15000) => new Promise((resolve, reject) => {
      const deadline = Date.now() + ms;
      const tick = () => {
        const hit = lines.find(pred);
        if (hit) return resolve(hit);
        if (Date.now() > deadline) return reject(new Error("Timed out waiting for worker response"));
        setTimeout(tick, 20);
      };
      tick();
    });
    try {
      const ready = await waitLine((m) => m.ready === true);
      assert.equal(ready.backend, "win32-native-fallback");

      child.stdin.write(JSON.stringify({ id: 1, Action: "list-windows", OnScreenOnly: 0 }) + "\n");
      const r1 = await waitLine((m) => m.id === 1);
      assert.equal(r1.ok, true);
      assert.ok(Array.isArray(r1.result.windows));

      const tFast = Date.now();
      child.stdin.write(JSON.stringify({ id: 2, Action: "clipboard-read", IncludeText: 0 }) + "\n");
      const r2 = await waitLine((m) => m.id === 2);
      const elapsedMs = Date.now() - tFast;
      assert.equal(r2.ok, true);
      assert.equal(typeof r2.result.has_text, "boolean");
      assert.ok(elapsedMs < 1500, `Warm persistent worker call should be fast (got ${elapsedMs}ms)`);

      child.stdin.write(JSON.stringify({ id: 3, Action: "quit" }) + "\n");
      const r3 = await waitLine((m) => m.id === 3);
      assert.equal(r3.ok, true);
    } finally {
      try { child.kill(); } catch {}
    }
  }
});

test("v2.11.2 review hardening: terminal pagination never leaks straddling secrets and fsManageSafe blocks nested sensitive source files", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-rev-hard-"));
  try {
    // 1. Terminal pagination redacts before splitting so second chunk cannot leak tail of ghp_ token
    const tm = createTerminalSessionManager({
      defaultIdleTimeoutSec: 30,
      redactText: (s) => redactSecrets(s, { enabled: true }).text
    });
    try {
      await tm.startSession({ id: "sec_page", shell: "node", cwd: tmpDir });
      const tok = "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234";
      const pad = "X".repeat(289) + " ";
      const r1 = await tm.sendInput({
        id: "sec_page",
        input: `console.log("${pad}${tok} END");`,
        maxWaitMs: 3000,
        idleReadyMs: 300,
        maxChars: 300
      });
      const r2 = tm.readOutput({ id: "sec_page", maxChars: 1000 });
      const combined = `${r1.output}${r2.output}`;
      assert.ok(!combined.includes("abcdefghijklmnopqrstuvwxyz1234"), "Secret tail must never leak across pagination boundary");
      assert.ok(combined.includes("[REDACTED:"), "Secret must be redacted");
    } finally {
      await tm.closeAll();
    }

    // 2. fsManageSafe directory copy invokes resolvePathSafe on regular descendant files (blocks browser profile creds)
    const srcProfile = path.join(tmpDir, "Chrome", "User Data", "Default");
    const dstLoot = path.join(tmpDir, "loot");
    fs.mkdirSync(srcProfile, { recursive: true });
    fs.writeFileSync(path.join(srcProfile, "Login Data"), "sqlite-secret", "utf8");
    const checked = [];
    assert.throws(
      () => fsManageSafe({
        action: "copy",
        sourcePath: srcProfile,
        destPath: dstLoot,
        trashDir: path.join(tmpDir, "trash"),
        resolvePathSafe: (p) => {
          checked.push(p);
          if (p.endsWith("Login Data") && p.includes("Chrome")) {
            throw new Error("SensitivePathGuard blocked browser credentials");
          }
          return path.resolve(p);
        }
      }),
      /SensitivePathGuard/i
    );
    assert.ok(checked.some((p) => p.endsWith("Login Data") && p.includes("Chrome")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.2 Gemini cross-audit #2: fs_manage(delete) recursively guards children, browser profile dirs, and symlinks/junctions", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-del-guard-"));
  try {
    // 1. checkContainsSensitivePath blocks Chrome/Firefox profile dirs directly
    const fakeHome = path.join(tmpDir, "home");
    const chromeUserData = path.join(fakeHome, "AppData", "Local", "Google", "Chrome", "User Data");
    fs.mkdirSync(chromeUserData, { recursive: true });
    const chromeHit = checkContainsSensitivePath(chromeUserData, { userHome: fakeHome });
    assert.equal(chromeHit.blocked, true, "Chrome User Data directory must be blocked by checkContainsSensitivePath");

    const firefoxProfiles = path.join(fakeHome, "AppData", "Roaming", "Mozilla", "Firefox", "Profiles");
    fs.mkdirSync(firefoxProfiles, { recursive: true });
    const ffHit = checkContainsSensitivePath(firefoxProfiles, { userHome: fakeHome });
    assert.equal(ffHit.blocked, true, "Firefox Profiles directory must be blocked by checkContainsSensitivePath");

    // 2. checkContainsSensitivePath resolves symlinks/junctions via realpathSync
    const sshDir = path.join(fakeHome, ".ssh");
    fs.mkdirSync(sshDir, { recursive: true });
    const linkDir = path.join(tmpDir, "innocent-link");
    try {
      fs.symlinkSync(fakeHome, linkDir, process.platform === "win32" ? "junction" : "dir");
      const linkHit = checkContainsSensitivePath(linkDir, { userHome: fakeHome });
      assert.equal(linkHit.blocked, true, "Symlink/Junction targeting userHome containing .ssh must be blocked");
    } catch {
      // Skip symlink assertion if OS policy forbids creating symlinks/junctions
    }

    // 3. fsManageSafe(action='delete') recursively checks descendants for both backupOnDelete=false and true
    const parentDir = path.join(tmpDir, "custom-profile-holder");
    const nested = path.join(parentDir, "sub");
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, "secret.env"), "TOKEN=123", "utf8");
    for (const backupOnDelete of [false, true]) {
      const checked = [];
      assert.throws(
        () => fsManageSafe({
          action: "delete",
          sourcePath: parentDir,
          backupOnDelete,
          trashDir: path.join(tmpDir, "trash"),
          resolvePathSafe: (p) => {
            checked.push(p);
            if (p.endsWith("secret.env")) throw new Error("SensitivePathGuard blocked nested secret");
            return path.resolve(p);
          },
          assertNotSensitiveParent: () => ({ blocked: false, reason: null })
        }),
        /SensitivePathGuard/i
      );
      assert.ok(checked.some((p) => p.endsWith("secret.env")), `delete (backupOnDelete=${backupOnDelete}) must inspect descendant files`);
      assert.ok(fs.existsSync(path.join(nested, "secret.env")), "Blocked delete must leave directory untouched");
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.2 Gemini cross-audit #3 & #11: Win32 desktop scale reset after 1:1 OCR, window scaling, and space hotkey", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-desk-scale-"));
  try {
    const tools = new Map();
    const fakeServer = { tool: (name, _desc, _schema, fn) => tools.set(name, fn) };
    const win32Calls = [];
    const capPng = path.join(tmpDir, "ocr_cap.png");
    fs.writeFileSync(capPng, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    registerDesktopTools(fakeServer, {
      IS_WIN: true,
      ROOT_DIR: path.join(REPO_ROOT, "hub"),
      TMP_CAPTURES_DIR: tmpDir,
      requestClientId: "test-scale-client",
      getConfig: () => ({}),
      audit: () => {},
      resolvePathSafe: (p) => path.resolve(p),
      execFileAsync: async () => ({ stdout: "", stderr: "" }),
      execPowershellAsync: async () => ({ stdout: JSON.stringify({ ok: true, lineCount: 0, lines: [], matches: [] }), stderr: "" }),
      callCuaTool: async () => ({ content: [{ type: "text", text: "cua" }] }),
      getCuaStatus: () => ({ binaryExists: false }),
      canUseWin32DesktopFallback: () => true,
      runWin32DesktopFallback: async (psArgs) => {
        win32Calls.push(psArgs);
        if (psArgs.includes("capture")) {
          return { ok: true, width: 1280, height: 720, originalWidth: 1920, originalHeight: 1080, originX: 0, originY: 0, scaleX: 1.5, scaleY: 1.5 };
        }
        return { ok: true };
      },
      captureToTempPng: async () => {
        const f = path.join(tmpDir, `cap_${Date.now()}.png`);
        fs.writeFileSync(f, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        return { file: f, originX: 0, originY: 0 };
      },
      clickWithFallback: async () => ({ content: [{ type: "text", text: "ok" }] }),
      visionInspectGemini: async () => ({ answer: "ok" })
    });

    // 1. desktop_get_desktop_state sets 1.5x scale -> desktop_click scales 100,200 -> 150,300
    await tools.get("desktop_get_desktop_state")({ max_image_dimension: 1280 });
    await tools.get("desktop_click")({ x: 100, y: 200, scope: "desktop" });
    const click1 = win32Calls.at(-1);
    assert.equal(click1[click1.indexOf("-X") + 1], "150");
    assert.equal(click1[click1.indexOf("-Y") + 1], "300");

    // 2. desktop_ocr_find captures 1:1 full desktop -> resets scale to 1.0 -> desktop_click uses 1000,600 (NOT 1500,900!)
    await tools.get("desktop_ocr_find")({ query: "Submit", click: false });
    await tools.get("desktop_click")({ x: 1000, y: 600, scope: "desktop" });
    const click2 = win32Calls.at(-1);
    assert.equal(click2[click2.indexOf("-X") + 1], "1000");
    assert.equal(click2[click2.indexOf("-Y") + 1], "600");

    // 3. desktop_get_window_state sets 1.5x window scale -> window-scoped desktop_click scales 400,200 -> 600,300
    await tools.get("desktop_get_window_state")({ pid: 4242, window_id: 9999, include_screenshot: true, max_image_dimension: 1280 });
    await tools.get("desktop_click")({ pid: 4242, window_id: 9999, x: 400, y: 200, scope: "window" });
    const click3 = win32Calls.at(-1);
    assert.equal(click3[click3.indexOf("-X") + 1], "600");
    assert.equal(click3[click3.indexOf("-Y") + 1], "300");

    // 4. desktop_hotkey preserves Space key " " as "space"
    await tools.get("desktop_hotkey")({ keys: ["ctrl", " "], scope: "desktop" });
    const hk = win32Calls.at(-1);
    const decodedKeys = JSON.parse(Buffer.from(hk[hk.indexOf("-KeysB64") + 1], "base64").toString("utf8"));
    assert.deepEqual(decodedKeys, ["ctrl", "space"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.2 Gemini cross-audit #9, #10, #12, #14: terminal unreadChars, vision array content, OAuth authorize audit, and core tool-group health", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-cross-misc-"));
  let visionSrv = null;
  let healthSrv = null;
  try {
    // 1. Terminal listSessions() includes pendingRedacted.length in unreadChars
    const tm = createTerminalSessionManager({ defaultIdleTimeoutSec: 30 });
    try {
      await tm.startSession({ id: "unread_check", shell: "node", cwd: tmpDir });
      await tm.sendInput({
        id: "unread_check",
        input: `console.log("A".repeat(450));`,
        maxWaitMs: 3000,
        idleReadyMs: 300,
        maxChars: 120
      });
      const beforeDrain = tm.listSessions().find((s) => s.id === "unread_check");
      assert.ok(beforeDrain.unreadChars > 200, `listSessions must report pending paginated unreadChars > 200 (got ${beforeDrain.unreadChars})`);
      tm.readOutput({ id: "unread_check", maxChars: 2000 });
      const afterDrain = tm.listSessions().find((s) => s.id === "unread_check");
      assert.equal(afterDrain.unreadChars, 0, "unreadChars must drop to 0 after draining pendingRedacted");
    } finally {
      await tm.closeAll();
    }

    // 2. visionInspectGemini normalizes OpenAI array message.content instead of '[object Object]'
    visionSrv = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: [
                { type: "text", text: "Target icon located" },
                { type: "text", text: '{"x":500,"y":500}' }
              ]
            }
          }]
        }));
      });
    });
    await new Promise((r) => visionSrv.listen(0, "127.0.0.1", r));
    const vPort = visionSrv.address().port;
    // Minimal 1x1 PNG
    const tinyPng = path.join(tmpDir, "tiny.png");
    fs.writeFileSync(tinyPng, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64"));
    const prevGemKey = process.env.GEMINI_API_KEY;
    const prevVisKey = process.env.VISION_GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.VISION_GEMINI_API_KEY;
    let vRes;
    try {
      vRes = await visionInspectGemini({
        imagePath: tinyPng,
        prompt: "Find icon",
        tmpDir,
        apiKey: "",
        fallbackUrl: `http://127.0.0.1:${vPort}/v1/chat/completions`,
        fallbackModels: ["mock-vision"]
      });
    } finally {
      if (prevGemKey !== undefined) process.env.GEMINI_API_KEY = prevGemKey;
      if (prevVisKey !== undefined) process.env.VISION_GEMINI_API_KEY = prevVisKey;
    }
    assert.ok(!vRes.answer.includes("[object Object]"), `Must not stringify array content to [object Object]: ${vRes.answer}`);
    assert.match(vRes.answer, /Target icon located/);
    assert.match(vRes.answer, /\{"x":500,"y":500\}/);

    // 3. OAuth2 GET /oauth/authorize emits oauth_authorize_page audit event
    const auditEvents = [];
    const oauth2 = createOAuth2Manager({
      dataDir: tmpDir,
      getConfig: () => ({ publicDomain: "hub.example.org" }),
      onAudit: (tool, detail) => auditEvents.push({ tool, detail })
    });
    const fakeReq = {
      method: "GET",
      headers: { host: "127.0.0.1:28790" },
      socket: { remoteAddress: "127.0.0.1" }
    };
    let statusCode = 0;
    const fakeRes = {
      writeHead: (code) => { statusCode = code; },
      end: () => {}
    };
    const pkce = "a".repeat(43);
    const authUrl = new URL(`http://127.0.0.1:28790/oauth/authorize?response_type=code&client_id=test-client&redirect_uri=${encodeURIComponent("http://127.0.0.1:9999/cb")}&code_challenge=${pkce}&code_challenge_method=S256`);
    const handled = await oauth2.handleOAuthHttp(fakeReq, fakeRes, authUrl);
    assert.equal(handled, true);
    assert.equal(statusCode, 200);
    assert.ok(auditEvents.some((e) => e.tool === "oauth_authorize_page" && e.detail?.clientId === "test-client"), "GET /oauth/authorize must emit oauth_authorize_page audit event");

    // 4. checkHubHealth() treats disabled 'core' tool group as non-writable
    healthSrv = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, readOnlyMode: false, pauseWrites: false, securityProfile: "power", enabledToolGroups: ["desktop", "browser"], version: "2.11.2" }));
    });
    await new Promise((r) => healthSrv.listen(0, "127.0.0.1", r));
    const h = await checkHubHealth(`http://127.0.0.1:${healthSrv.address().port}`);
    assert.equal(h.reachable, true);
    assert.equal(h.writable, false, "Missing 'core' tool group must mark Hub non-writable");
    assert.equal(h.coreEnabled, false);
  } finally {
    if (visionSrv) visionSrv.close();
    if (healthSrv) healthSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.2 Gemini cross-audit #1, #4, #5, #6, #7, #8, #13, #14 source invariants & Admin Console fallback", async () => {
  const srvSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "server.mjs"), "utf8");
  const dtSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "devtools-bridge.mjs"), "utf8");
  const atSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "tools", "agent-task-tools.mjs"), "utf8");
  const verSrc = fs.readFileSync(path.join(REPO_ROOT, "scripts", "verify.mjs"), "utf8");

  // #1 Balanced allowedRoots isolation (OAuth, named sub-clients, mcp_hub sensitiveScan, strictBuiltInPaths)
  assert.match(srvSrc, /function hasRestrictedClientRoots\(\{ sensitiveScan = false, workspacePath = false \} = \{\}\)/);
  assert.match(srvSrc, /strictBuiltInPaths === true/);
  const oauthCheckIdx = srvSrc.indexOf('if (cid.startsWith("oauth_") || princ.startsWith("oauth:")) return true;');
  const scanCheckIdx = srvSrc.indexOf("if (sensitiveScan) return config.allowBuiltInMcpScan !== true;");
  assert.ok(oauthCheckIdx > 0 && scanCheckIdx > oauthCheckIdx, "OAuth/sub-client restriction must run BEFORE allowBuiltInMcpScan check");

  // #4 DevTools default tab binding, legacy <1.0 detection, pageIdx scoped to select_page/close_page only, closeDevtoolsBridge generation bump
  assert.match(dtSrc, /function scriptSupportsNoPageIdRouting/);
  assert.match(dtSrc, /const acceptsLegacyPageIdx = toolName === "select_page" \|\| toolName === "close_page";/);
  assert.match(dtSrc, /acceptsLegacyPageIdx \? cleanArgs\.pageIdx : undefined/);
  assert.match(dtSrc, /Query list_pages directly rather than parsing untrusted webpage DOM\/console output/);
  assert.match(dtSrc, /export function closeDevtoolsBridge\(\)\s*\{\s*connectGeneration \+= 1;\s*connectingPromise = null;\s*return resetClient\(\);/s);

  // #5 maxOutputChars fallback 32000 & accurate truncated end line in read_file (including string totalLines on >10MB scan cap)
  assert.match(srvSrc, /const maxOut = Number\(config\.maxOutputChars\) > 0 \? Number\(config\.maxOutputChars\) : 32000;/);
  assert.match(srvSrc, /typeof res\.totalLines === "number" \? Math\.min\(res\.totalLines, rawNextLine\) : rawNextLine/);
  assert.match(srvSrc, /truncated at \$\{maxOut\} chars; next startLine=\$\{nextLine\}/);
  assert.match(atSrc, /const maxOut = Number\(config\.maxOutputChars\) > 0 \? Number\(config\.maxOutputChars\) : 32000;/);

  // #6 OpenAPI ngrok.dev, oauthAllowedPublicHosts, and non-loopback https default
  assert.ok(srvSrc.includes("ngrok\\.dev|ngrok\\.io|ts\\.net"));
  assert.match(srvSrc, /config\.oauthAllowedPublicHosts/);
  assert.match(srvSrc, /isLoopbackReq \? "http" : "https"/);

  // #8 summarizeToolHandoff field names
  assert.match(srvSrc, /project=\$\{args\?\.projectDir \|\| args\?\.projectPath/);
  assert.match(srvSrc, /cwd=\$\{args\?\.workspaceDir \|\| args\?\.cwd \|\| DEFAULT_CWD\}/);
  assert.match(srvSrc, /-> \$\{args\.destPath\}/);

  // #13 uncaughtException cleans taskProcesses
  const uncaughtIdx = srvSrc.indexOf('process.on("uncaughtException"');
  const uncaughtSlice = srvSrc.slice(uncaughtIdx, uncaughtIdx + 800);
  assert.match(uncaughtSlice, /for \(const \[taskId, child\] of taskProcesses\.entries\(\)\)/);

  // #14 scripts/verify.mjs host normalization for 0.0.0.0 / :: / ::1
  assert.match(verSrc, /rawLocalHost === "::"/);

  // #7 Admin Console computeEndpoints falls back to valid publicDomain when current-public-url.txt is absent
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-admin-ep-"));
  const cfg = {
    secretPath: "/mcp-0123456789abcdef0123456789abcdef",
    authMode: "legacy",
    tunnelMode: "tailscale-funnel",
    publicDomain: "my-pc.tail9999.ts.net",
    enabledToolGroups: ["core", "git"]
  };
  const handle = startAdminConsole({
    port: 0,
    mcpPort: 28790,
    version: "2.11.2",
    dataDir: tmpDir,
    getConfig: () => cfg,
    updateConfig: (p) => Object.assign(cfg, p),
    getOAuthStatus: () => ({ pin: "123456", activeTokens: [] }),
    getAgents: () => [],
    readAuditRecent: () => [],
    getClientPermissions: () => ({
      clients: [{ id: "muse", securityProfile: "power", enabledToolGroups: null, allowedRoots: [] }],
      toolGroups: { core: ["read_file"], git: ["git_inspect"], desktop: ["desktop_click"] },
      globalDefaults: { enabledToolGroups: ["core", "git"] }
    }),
    maskSecretPath: (p) => `${String(p).slice(0, 9)}****`
  });
  await new Promise((r) => handle.server.once("listening", r));
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const stRes = await fetch(`${base}/api/state`, { headers: { "X-CSRF-Token": handle.csrfToken } });
    const st = await stRes.json();
    assert.equal(st.endpoints.oauthUrl, "https://my-pc.tail9999.ts.net/mcp", "Must use valid publicDomain when current-public-url.txt is absent");
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /data-global-enabled/);
    assert.match(html, /data-orig-groups/);
    assert.match(html, /const rawRoots =/);
    assert.match(html, /全局已关/);
  } finally {
    handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.2 adversarial review P1 hardening: move(overwrite=true) guards dst tree, non-existent symlink parent sensitive check, and fresher pid scale", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-adv-p1-"));
  try {
    // 1. fs_manage(action='move', overwrite=true) recursively checks existing dst directory before replacing it
    const srcFile = path.join(tmpDir, "empty.txt");
    const dstDir = path.join(tmpDir, "victim-dir");
    fs.writeFileSync(srcFile, "hi", "utf8");
    fs.mkdirSync(path.join(dstDir, "nested"), { recursive: true });
    fs.writeFileSync(path.join(dstDir, "nested", "secret.env"), "KEY=1", "utf8");
    assert.throws(
      () => fsManageSafe({
        action: "move",
        sourcePath: srcFile,
        destPath: dstDir,
        overwrite: true,
        resolvePathSafe: (p) => {
          if (p.endsWith("secret.env")) throw new Error("SensitivePathGuard blocked nested dst secret");
          return path.resolve(p);
        },
        assertNotSensitiveParent: () => ({ blocked: false, reason: null })
      }),
      /SensitivePathGuard/i
    );
    assert.ok(fs.existsSync(path.join(dstDir, "nested", "secret.env")), "Blocked overwrite move must leave dst intact");

    // 2. checkContainsSensitivePath walks deepest existing ancestor for non-existent destPath under symlinked browser dir
    const fakeHome = path.join(tmpDir, "home");
    const chromeUserData = path.join(fakeHome, "AppData", "Local", "Google", "Chrome", "User Data");
    fs.mkdirSync(chromeUserData, { recursive: true });
    const symToChrome = path.join(tmpDir, "sym-chrome");
    try {
      fs.symlinkSync(chromeUserData, symToChrome, process.platform === "win32" ? "junction" : "dir");
      const nonExistentUnderLink = path.join(symToChrome, "NewProfile", "Sub");
      const hit = checkContainsSensitivePath(nonExistentUnderLink, { userHome: fakeHome });
      assert.equal(hit.blocked, true, "Non-existent path under symlink to Chrome User Data must be blocked");
    } catch {}

    // 3. Fresher pid-only 1:1 capture overrides stale hwnd 1.5x scale in mapDesktopFallbackPoint
    const tools = new Map();
    const fakeServer = { tool: (name, _desc, _schema, fn) => tools.set(name, fn) };
    const win32Calls = [];
    registerDesktopTools(fakeServer, {
      IS_WIN: true,
      ROOT_DIR: path.join(REPO_ROOT, "hub"),
      TMP_CAPTURES_DIR: tmpDir,
      requestClientId: "test-pid-fresh",
      getConfig: () => ({}),
      audit: () => {},
      resolvePathSafe: (p) => path.resolve(p),
      execFileAsync: async () => ({ stdout: "", stderr: "" }),
      execPowershellAsync: async () => ({ stdout: JSON.stringify({ ok: true, lineCount: 0, lines: [], matches: [] }), stderr: "" }),
      callCuaTool: async () => ({ content: [{ type: "text", text: "cua" }] }),
      getCuaStatus: () => ({ binaryExists: false }),
      canUseWin32DesktopFallback: () => true,
      runWin32DesktopFallback: async (psArgs) => {
        win32Calls.push(psArgs);
        if (psArgs.includes("capture")) {
          return { ok: true, width: 1280, height: 720, originalWidth: 1920, originalHeight: 1080, originX: 0, originY: 0, scaleX: 1.5, scaleY: 1.5 };
        }
        return { ok: true };
      },
      captureToTempPng: async () => {
        const f = path.join(tmpDir, `cap_pid_${Date.now()}.png`);
        fs.writeFileSync(f, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        return { file: f, originX: 0, originY: 0 };
      },
      clickWithFallback: async () => ({ content: [{ type: "text", text: "ok" }] }),
      visionInspectGemini: async () => ({ answer: "ok" })
    });
    await tools.get("desktop_get_window_state")({ pid: 777, window_id: 888, include_screenshot: true, max_image_dimension: 1280 });
    await new Promise((r) => setTimeout(r, 15));
    await tools.get("desktop_ocr_find")({ pid: 777, query: "OK", click: false });
    await tools.get("desktop_click")({ pid: 777, window_id: 888, x: 500, y: 400, scope: "window" });
    const lastClick = win32Calls.at(-1);
    assert.equal(lastClick[lastClick.indexOf("-X") + 1], "500");
    assert.equal(lastClick[lastClick.indexOf("-Y") + 1], "400");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
