import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// Clean-room local-only Mission Control & Admin Console
// (loopback-isolated separate port, proxy-header rejection, CSRF token, SSE live feed, once-per-session auto-popup)

const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "cf-connecting-ip", "x-real-ip", "forwarded", "via"];

function isLoopbackAddress(addr) {
  const s = String(addr || "");
  return s === "127.0.0.1" || s === "::1" || s === "::ffff:127.0.0.1";
}

function isLoopbackHost(hostHeader, port) {
  const h = String(hostHeader || "").trim().toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`;
}

function safeEq(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

async function readJsonBody(req, maxBytes = 128 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw new Error("Body too large");
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function writeJson(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  });
  res.end(JSON.stringify(obj));
}

function parseCookies(cookieHeader) {
  const out = Object.create(null);
  const raw = String(cookieHeader || "");
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function findChromiumAppBinary() {
  if (process.platform === "win32") {
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localApp = process.env.LOCALAPPDATA || "";
    const candidates = [
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      localApp ? path.join(localApp, "Google", "Chrome", "Application", "chrome.exe") : "",
      localApp ? path.join(localApp, "Microsoft", "Edge", "Application", "msedge.exe") : ""
    ].filter(Boolean);
    for (const p of candidates) {
      try { if (fs.existsSync(p)) return p; } catch {}
    }
    return null;
  }
  if (process.platform === "darwin") {
    const candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
    ];
    for (const p of candidates) {
      try { if (fs.existsSync(p)) return p; } catch {}
    }
    return null;
  }
  const linuxCandidates = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge"
  ];
  for (const p of linuxCandidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

function openStudioWindow(portNum, mode = "app") {
  try {
    const safePort = Number.parseInt(String(portNum), 10);
    if (!Number.isInteger(safePort) || safePort < 1 || safePort > 65535) {
      return { ok: false, error: "Invalid local port" };
    }
    const url = `http://127.0.0.1:${safePort}`;
    const wantApp = String(mode || "app").toLowerCase() !== "browser";
    if (wantApp) {
      const bin = findChromiumAppBinary();
      if (bin) {
        const child = spawn(bin, [`--app=${url}`, "--window-size=1280,840"], {
          detached: true,
          stdio: "ignore",
          windowsHide: false
        });
        child.on("error", () => {});
        child.unref();
        return { ok: true, method: "app-window", binary: path.basename(bin) };
      }
    }
    if (process.platform === "win32") {
      const child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true
      });
      child.on("error", () => {});
      child.unref();
      return { ok: true, method: "browser" };
    }
    if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
      return { ok: true, method: "browser" };
    }
    const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return { ok: true, method: "browser" };
  } catch {
    return { ok: false, error: "Failed to open local studio window" };
  }
}

let pickerInFlight = false;

function pickNativeFolder() {
  if (pickerInFlight) {
    return Promise.resolve({ cancelled: true, error: "Folder picker is already open." });
  }
  pickerInFlight = true;
  return new Promise((resolve) => {
    const done = (val) => {
      pickerInFlight = false;
      resolve(val);
    };
    const plat = process.platform;
    if (plat === "win32") {
      const ps = [
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);",
        "Add-Type -AssemblyName System.Windows.Forms;",
        "$owner = New-Object System.Windows.Forms.Form; $owner.TopMost = $true; $owner.StartPosition = 'CenterScreen';",
        "$d = New-Object System.Windows.Forms.FolderBrowserDialog;",
        "$d.Description = 'Select workspace folder for Gemini Local Master Hub';",
        "$d.ShowNewFolderButton = $true;",
        "try { if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) } } finally { $owner.Dispose(); $d.Dispose() }"
      ].join(" ");
      execFile("powershell.exe", ["-NoProfile", "-STA", "-Command", ps], { timeout: 120000, windowsHide: true }, (err, stdout) => {
        if (err) return done({ cancelled: true, error: "Folder picker unavailable" });
        const picked = String(stdout || "").trim();
        done(picked ? { cancelled: false, path: picked } : { cancelled: true });
      });
      return;
    }
    if (plat === "darwin") {
      execFile("osascript", ["-e", 'POSIX path of (choose folder with prompt "Select workspace folder for Gemini Local Master Hub")'], { timeout: 120000 }, (err, stdout) => {
        if (err) return done({ cancelled: true });
        const raw = String(stdout || "").trim();
        const picked = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
        done(picked ? { cancelled: false, path: picked } : { cancelled: true });
      });
      return;
    }
    execFile("zenity", ["--file-selection", "--directory", "--title=Select workspace folder"], { timeout: 120000 }, (err, stdout) => {
      if (err) return done({ cancelled: true, error: "Native picker requires zenity on Linux; please type the path manually." });
      const picked = String(stdout || "").trim();
      done(picked ? { cancelled: false, path: picked } : { cancelled: true });
    });
  });
}

function renderConsoleHtml(csrfToken, cspNonce = "") {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Gemini Hub · Mission Control</title>
<style>
  :root {
    --bg: #09090b;
    --sidebar: #0c0d11;
    --surface: #11131a;
    --surface-2: #161923;
    --surface-hover: #1c202d;
    --well: #090b10;
    --border: rgba(255, 255, 255, 0.075);
    --border-strong: rgba(255, 255, 255, 0.14);
    --highlight: inset 0 1px 0 rgba(255, 255, 255, 0.05);
    --text: #f4f4f5;
    --text-2: #a1a1aa;
    --text-3: #71717a;
    --brand: #6366f1;
    --brand-2: #38bdf8;
    --ok: #10b981;
    --warn: #f59e0b;
    --err: #ef4444;
    --radius: 14px;
    --radius-sm: 9px;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--text);
    -webkit-font-smoothing: antialiased;
    overflow: hidden;
  }
  .mono { font-family: ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace; }
  .num { font-variant-numeric: tabular-nums; }

  /* Subtle custom scrollbar */
  ::-webkit-scrollbar { width: 6px; height: 6px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.1); border-radius: 99px; }
  ::-webkit-scrollbar-thumb:hover { background: rgba(255,255,255,0.2); }

  /* App Shell */
  .shell {
    display: grid;
    grid-template-columns: 236px minmax(0, 1fr);
    height: 100vh;
    background:
      radial-gradient(680px 360px at 28% -12%, rgba(99, 102, 241, 0.12), transparent 65%),
      radial-gradient(560px 320px at 88% -8%, rgba(56, 189, 248, 0.08), transparent 60%),
      var(--bg);
  }
  @media (max-width: 820px) {
    .shell { grid-template-columns: 1fr; overflow: auto; }
    .sidebar { display: none; }
  }

  /* Left Sidebar */
  .sidebar {
    background: rgba(12, 13, 17, 0.88);
    border-right: 1px solid var(--border);
    display: flex; flex-direction: column;
    padding: 18px 14px 16px;
    backdrop-filter: blur(16px);
  }
  .brand-row {
    display: flex; align-items: center; gap: 11px;
    padding: 4px 6px 16px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 14px;
  }
  .brand-mark {
    width: 34px; height: 34px; border-radius: 10px;
    background: linear-gradient(135deg, #4f46e5 0%, #0ea5e9 100%);
    box-shadow: 0 6px 20px rgba(79, 70, 229, 0.35), inset 0 1px 0 rgba(255,255,255,0.28);
    display: grid; place-items: center; flex: 0 0 auto;
  }
  .brand-title { font-size: 14px; font-weight: 700; letter-spacing: -.2px; color: #fff; }
  .brand-sub { font-size: 11px; color: var(--text-3); margin-top: 2px; display: flex; align-items: center; gap: 6px; }

  .nav-group-label {
    font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: .08em;
    color: var(--text-3); padding: 6px 10px 6px;
  }
  .nav-list { display: flex; flex-direction: column; gap: 3px; }
  .nav-item {
    width: 100%; border: 1px solid transparent; background: transparent;
    color: var(--text-2); font-size: 13px; font-weight: 500;
    padding: 9px 11px; border-radius: 10px;
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    cursor: pointer; transition: all .15s ease; text-align: left;
  }
  .nav-item:hover { background: rgba(255,255,255,0.04); color: var(--text); }
  .nav-item.active {
    background: linear-gradient(180deg, rgba(255,255,255,0.085), rgba(255,255,255,0.04));
    border-color: rgba(255,255,255,0.1);
    color: #fff; font-weight: 600;
    box-shadow: 0 2px 10px rgba(0,0,0,0.28), var(--highlight);
  }
  .nav-left { display: flex; align-items: center; gap: 9px; }
  .nav-item svg { width: 16px; height: 16px; opacity: .78; flex: 0 0 auto; }
  .nav-item.active svg { opacity: 1; color: #818cf8; }
  .nav-pill {
    font-size: 11px; padding: 1px 7px; border-radius: 999px;
    background: rgba(255,255,255,0.06); color: var(--text-2); font-weight: 600;
  }
  .nav-item.active .nav-pill { background: rgba(99,102,241,0.24); color: #c7d2fe; }

  .sidebar-spacer { flex: 1; }

  .sidebar-card {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: 12px; padding: 12px; box-shadow: var(--highlight);
    margin-top: 10px;
  }
  .sse-row {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    font-size: 12px; color: var(--text-2); margin-bottom: 8px;
  }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); display: inline-block; flex: 0 0 auto; }
  .dot.pulse { box-shadow: 0 0 0 0 rgba(16,185,129,.7); animation: pulse 2s infinite; }
  .dot.warn { background: var(--warn); }
  .dot.err { background: var(--err); }
  .dot.off { background: var(--text-3); }
  @keyframes pulse {
    0% { box-shadow: 0 0 0 0 rgba(16,185,129,.65); }
    70% { box-shadow: 0 0 0 7px rgba(16,185,129,0); }
    100% { box-shadow: 0 0 0 0 rgba(16,185,129,0); }
  }
  @keyframes shimmer {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(320%); }
  }
  @keyframes fadeIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }

  /* Main Workspace */
  .main {
    display: flex; flex-direction: column; min-width: 0; height: 100vh; overflow: hidden;
  }
  .topbar {
    height: 58px; flex: 0 0 auto;
    padding: 0 26px;
    border-bottom: 1px solid var(--border);
    background: rgba(9, 9, 11, 0.72);
    backdrop-filter: blur(14px);
    display: flex; align-items: center; justify-content: space-between; gap: 14px;
  }
  .topbar-left { display: flex; align-items: center; gap: 12px; min-width: 0; }
  .page-title { font-size: 15px; font-weight: 600; color: #fff; white-space: nowrap; }
  .page-meta { font-size: 12px; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .topbar-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }

  /* One-time subtle update banner */
  .update-banner {
    display: none;
    padding: 9px 26px;
    background: linear-gradient(90deg, rgba(79,70,229,0.2), rgba(14,165,233,0.16));
    border-bottom: 1px solid rgba(129, 140, 248, 0.28);
    align-items: center; justify-content: space-between; gap: 12px;
    font-size: 12.5px; color: #e0e7ff;
  }
  .update-banner.show { display: flex; animation: fadeIn .2s ease-out; }

  .content {
    flex: 1; overflow-y: auto; padding: 22px 26px 48px;
  }
  .tab-pane { display: none; max-width: 1120px; margin: 0 auto; }
  .tab-pane.active { display: block; animation: fadeIn .18s ease-out; }

  /* KPI Metrics Strip */
  .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; margin-bottom: 18px; }
  @media (max-width: 960px) { .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  .kpi {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: var(--radius); padding: 16px 18px;
    box-shadow: var(--highlight);
    transition: border-color .16s;
  }
  .kpi:hover { border-color: var(--border-strong); }
  .kpi-top { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: var(--text-2); }
  .kpi-val { font-size: 28px; font-weight: 700; letter-spacing: -.03em; margin-top: 8px; color: #fff; }
  .kpi-sub { font-size: 11.5px; color: var(--text-3); margin-top: 5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  /* Cards */
  .grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
  @media (max-width: 980px) { .grid-2 { grid-template-columns: 1fr; } }
  .card {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: var(--radius); padding: 18px 20px;
    box-shadow: var(--highlight);
  }
  .card-head {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    margin-bottom: 14px; flex-wrap: wrap;
  }
  .card-title { font-size: 14px; font-weight: 600; color: #fff; display: flex; align-items: center; gap: 8px; }
  .card-sub { font-size: 12px; color: var(--text-3); }

  /* Live Execution Radar */
  .radar-card {
    background: linear-gradient(180deg, rgba(22, 25, 35, 0.95) 0%, rgba(17, 19, 26, 0.95) 100%);
    border: 1px solid rgba(129, 140, 248, 0.22);
    border-radius: var(--radius); padding: 18px 20px;
    margin-bottom: 16px;
    box-shadow: 0 8px 30px rgba(0,0,0,0.28), var(--highlight);
  }
  .live-call {
    position: relative; overflow: hidden;
    background: var(--well); border: 1px solid rgba(56, 189, 248, 0.3);
    border-radius: 12px; padding: 12px 14px; margin-top: 10px;
    display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  }
  .live-call::after {
    content: ""; position: absolute; left: 0; bottom: 0; height: 2px; width: 32%;
    background: linear-gradient(90deg, transparent, #38bdf8, #818cf8, transparent);
    animation: shimmer 1.5s linear infinite;
  }
  .radar-idle {
    background: var(--well); border: 1px dashed rgba(255,255,255,0.1);
    border-radius: 11px; padding: 13px 16px;
    display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
    font-size: 12.5px; color: var(--text-2);
  }

  /* Client Cards */
  .clients-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 10px; }
  .client-card {
    background: var(--well); border: 1px solid var(--border);
    border-radius: 12px; padding: 13px;
    display: flex; flex-direction: column; gap: 9px; transition: all .15s;
  }
  .client-card:hover { border-color: var(--border-strong); background: rgba(255,255,255,0.02); }
  .client-card.busy { border-color: rgba(56,189,248,0.45); box-shadow: 0 0 20px rgba(56,189,248,0.1); }
  .client-card.online { border-color: rgba(16,185,129,0.32); }
  .client-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .avatar {
    width: 30px; height: 30px; border-radius: 9px; display: grid; place-items: center;
    font-weight: 700; font-size: 12.5px; color: #fff; flex: 0 0 auto;
    box-shadow: inset 0 1px 0 rgba(255,255,255,0.25);
  }
  .client-meta { font-size: 11.5px; color: var(--text-3); line-height: 1.55; }

  /* Dispatch Task Flow */
  .task-card {
    background: var(--well); border: 1px solid var(--border);
    border-radius: 12px; padding: 12px 14px; margin-bottom: 10px;
  }
  .task-card.running { border-color: rgba(99,102,241,0.45); }
  .task-flow { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; font-size: 12.5px; }
  .arrow { color: var(--text-3); font-size: 12px; }
  .task-log {
    margin-top: 8px; padding: 10px 12px; border-radius: 9px;
    background: #05060a; border: 1px solid var(--border);
    font-size: 11px; color: #d4d4d8; white-space: pre-wrap; word-break: break-all;
    max-height: 130px; overflow: auto; line-height: 1.5;
  }

  /* Health Matrix */
  .health-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 10px; }
  .health-item {
    background: var(--well); border: 1px solid var(--border);
    border-radius: 12px; padding: 13px 14px;
    display: flex; flex-direction: column; gap: 6px;
  }
  .health-item.ok { border-left: 2.5px solid var(--ok); }
  .health-item.warn { border-left: 2.5px solid var(--warn); }
  .health-item.err { border-left: 2.5px solid var(--err); }
  .health-item.off { border-left: 2.5px solid #3f3f46; }
  .tool-chips { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
  .tool-chip {
    font-size: 10.5px; padding: 2px 7px; border-radius: 6px;
    background: rgba(255,255,255,0.04); border: 1px solid var(--border); color: var(--text-2);
  }

  /* Controls & Inputs */
  button {
    font-family: inherit;
    background: var(--surface-2); color: var(--text);
    border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
    padding: 6px 12px; font-size: 12px; font-weight: 500;
    cursor: pointer; transition: all .14s;
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  }
  button:hover { background: var(--surface-hover); border-color: rgba(255,255,255,0.22); }
  button:disabled { opacity: .5; cursor: not-allowed; }
  button.primary {
    background: linear-gradient(180deg, #6366f1 0%, #4f46e5 100%);
    border-color: rgba(129,140,248,0.6); color: #fff; font-weight: 600;
    box-shadow: 0 2px 10px rgba(79,70,229,0.35), inset 0 1px 0 rgba(255,255,255,0.2);
  }
  button.primary:hover { filter: brightness(1.08); }
  button.ghost { background: transparent; border-color: transparent; color: var(--text-2); }
  button.ghost:hover { background: rgba(255,255,255,0.06); color: #fff; }
  button.danger {
    background: rgba(239,68,68,0.12); border-color: rgba(239,68,68,0.35); color: #fca5a5;
  }
  button.danger:hover { background: rgba(239,68,68,0.22); }
  button.pause-btn {
    width: 100%; justify-content: center; padding: 8px 10px;
    background: rgba(245,158,11,0.1); border-color: rgba(245,158,11,0.3); color: #fcd34d;
  }
  button.pause-btn.active {
    background: rgba(239,68,68,0.22); border-color: rgba(239,68,68,0.55); color: #fecaca;
  }
  button.update-ready {
    background: rgba(16,185,129,0.14); border-color: rgba(16,185,129,0.42); color: #6ee7b7;
  }

  input[type=text], select {
    font-family: inherit;
    background: var(--well); color: var(--text);
    border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
    padding: 7px 10px; font-size: 12.5px; outline: none; transition: border-color .14s;
  }
  input[type=text]:focus, select:focus { border-color: var(--brand); }

  .row {
    display: flex; align-items: center; justify-content: space-between; gap: 14px;
    padding: 10px 0; border-bottom: 1px solid var(--border);
  }
  .row:last-child { border-bottom: none; }
  .row-label { font-size: 13px; font-weight: 500; color: var(--text); }
  .row-desc { font-size: 11.5px; color: var(--text-3); margin-top: 2px; line-height: 1.45; }

  .switch { position: relative; width: 38px; height: 22px; flex: 0 0 auto; }
  .switch input { opacity: 0; width: 0; height: 0; }
  .slider {
    position: absolute; inset: 0; background: #27272a; border: 1px solid var(--border-strong);
    border-radius: 999px; transition: .18s; cursor: pointer;
  }
  .slider:before {
    content: ""; position: absolute; width: 16px; height: 16px; left: 2px; top: 2px;
    background: #fff; border-radius: 50%; transition: .18s; box-shadow: 0 1px 3px rgba(0,0,0,.4);
  }
  .switch input:checked + .slider { background: var(--brand); border-color: var(--brand); }
  .switch input:checked + .slider:before { transform: translateX(16px); }
  .switch.warn input:checked + .slider { background: var(--warn); border-color: var(--warn); }

  .tag {
    display: inline-flex; align-items: center; gap: 5px;
    font-size: 11px; padding: 2px 8px; border-radius: 999px; font-weight: 500;
  }
  .tag.ok { background: rgba(16,185,129,0.14); color: #6ee7b7; border: 1px solid rgba(16,185,129,0.25); }
  .tag.busy { background: rgba(56,189,248,0.16); color: #7dd3fc; border: 1px solid rgba(56,189,248,0.32); }
  .tag.off { background: rgba(255,255,255,0.05); color: var(--text-2); border: 1px solid var(--border); }
  .tag.warn { background: rgba(245,158,11,0.15); color: #fcd34d; border: 1px solid rgba(245,158,11,0.28); }
  .tag.err { background: rgba(239,68,68,0.16); color: #fca5a5; border: 1px solid rgba(239,68,68,0.3); }

  .url-line {
    background: var(--well); border: 1px solid var(--border); border-radius: 10px;
    padding: 9px 11px; font-size: 12px; display: flex; align-items: center; justify-content: space-between;
    gap: 10px; margin-bottom: 8px; word-break: break-all;
  }
  .pin-box {
    background: var(--well); border: 1px dashed rgba(99,102,241,0.45);
    border-radius: 12px; padding: 13px 15px; display: flex; align-items: center; justify-content: space-between;
    gap: 10px; margin-bottom: 12px;
  }
  .pin-val { font-size: 22px; font-weight: 700; letter-spacing: 4px; color: #a5b4fc; }

  .agents-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
  .agent-item {
    background: var(--well); border: 1px solid var(--border); border-radius: 12px;
    padding: 12px; display: flex; flex-direction: column; gap: 7px;
  }
  .agent-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }

  /* Tables */
  .table-wrap {
    max-height: 360px; overflow: auto;
    background: var(--well); border: 1px solid var(--border); border-radius: 12px;
  }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th {
    color: var(--text-3); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: .04em;
    background: rgba(17,19,26,0.92); position: sticky; top: 0; backdrop-filter: blur(8px);
  }
  tr:last-child td { border-bottom: none; }
  tbody tr:hover td { background: rgba(255,255,255,0.02); }

  /* Update Dialog (Opened only when user clicks Check Update or Update Banner) */
  .modal-backdrop {
    position: fixed; inset: 0; z-index: 120;
    background: rgba(4, 5, 10, 0.72); backdrop-filter: blur(10px);
    display: none; align-items: center; justify-content: center; padding: 20px;
  }
  .modal-backdrop.open { display: flex; animation: fadeIn .16s ease-out; }
  .modal-card {
    width: 100%; max-width: 500px;
    background: var(--surface); border: 1px solid var(--border-strong);
    border-radius: 18px; padding: 22px 24px;
    box-shadow: 0 28px 80px rgba(0,0,0,0.75), var(--highlight);
  }
  .modal-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px; }
  .modal-ver {
    display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
    background: var(--well); border: 1px solid var(--border);
    border-radius: 11px; padding: 11px 14px; margin-bottom: 12px;
  }
  .modal-notes {
    background: var(--well); border: 1px solid var(--border);
    border-radius: 10px; padding: 11px 13px; font-size: 12px; color: var(--text-2);
    max-height: 170px; overflow: auto; white-space: pre-wrap; line-height: 1.6; margin-bottom: 14px;
  }
  .modal-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; align-items: center; }

  .toast {
    position: fixed; right: 22px; bottom: 22px;
    background: rgba(22, 25, 35, 0.96); border: 1px solid var(--border-strong);
    color: #fff; padding: 10px 15px; border-radius: 11px; font-size: 12.5px;
    display: none; z-index: 140; box-shadow: 0 14px 36px rgba(0,0,0,0.6);
  }
</style>
</head>
<body>
<div class="shell">
  <!-- ==================== LEFT SIDEBAR ==================== -->
  <aside class="sidebar">
    <div class="brand-row">
      <div class="brand-mark">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>
      </div>
      <div style="min-width:0;">
        <div class="brand-title">Gemini Hub</div>
        <div class="brand-sub"><span class="mono" id="verBadge">v-</span><span>·</span><span id="osBadge">-</span></div>
      </div>
    </div>

    <div class="nav-group-label" data-i18n="navConsole">控制台</div>
    <nav class="nav-list" role="tablist">
      <button class="nav-item active" data-tab="live">
        <span class="nav-left">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>
          <span data-i18n="tabLive">实时总览</span>
        </span>
        <span class="nav-pill num" id="badgeLive">0</span>
      </button>
      <button class="nav-item" data-tab="health">
        <span class="nav-left">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/></svg>
          <span data-i18n="tabHealth">功能与健康</span>
        </span>
        <span class="nav-pill num" id="badgeHealth">-</span>
      </button>
      <button class="nav-item" data-tab="security">
        <span class="nav-left">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
          <span data-i18n="tabSecurity">安全与接入</span>
        </span>
      </button>
      <button class="nav-item" data-tab="audit">
        <span class="nav-left">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
          <span data-i18n="tabAudit">审计与性能</span>
        </span>
      </button>
    </nav>

    <div class="sidebar-spacer"></div>

    <div class="sidebar-card">
      <div class="sse-row">
        <span style="display:flex;align-items:center;gap:7px;"><span class="dot pulse" id="sseDot"></span><span id="sseLabel">实时推送在线</span></span>
        <span class="mono" style="font-size:11px;color:var(--text-3);" id="portBadge">:-</span>
      </div>
      <div style="display:flex;flex-direction:column;gap:7px;">
        <button id="checkUpdateBtn" style="width:100%;">检查更新</button>
        <button class="pause-btn" id="quickPauseBtn">暂停远程写入</button>
      </div>
    </div>
  </aside>

  <!-- ==================== MAIN WORKSPACE ==================== -->
  <div class="main">
    <div class="topbar">
      <div class="topbar-left">
        <div class="page-title" id="topPageTitle">实时总览</div>
        <div class="page-meta mono" id="subtitle">Loading...</div>
      </div>
      <div class="topbar-actions">
        <span class="card-sub num" id="liveUpdatedAt"></span>
        <button class="ghost" id="popoutBtn" title="以独立桌面小窗打开">独立小窗</button>
        <button class="ghost" id="langBtn">EN / 中文</button>
        <button class="primary" id="refreshBtn">刷新</button>
      </div>
    </div>

    <!-- One-time non-intrusive update notification bar -->
    <div class="update-banner" id="updateBanner">
      <div style="display:flex;align-items:center;gap:9px;">
        <span class="dot"></span>
        <span id="updateBannerText">发现新版本</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;">
        <button class="primary" id="bannerViewUpdBtn" style="padding:4px 10px;">查看更新</button>
        <button class="ghost" id="bannerDismissBtn" style="padding:4px 8px;">不再提示</button>
      </div>
    </div>

    <div class="content">
      <!-- ==================== TAB 1: LIVE MISSION CONTROL ==================== -->
      <section class="tab-pane active" id="tab-live">
        <div class="kpi-grid">
          <div class="kpi">
            <div class="kpi-top"><span data-i18n="kpiInFlight">此刻执行中</span><span class="dot off" id="kpiFlightDot"></span></div>
            <div class="kpi-val num" id="kpiInFlightVal">0</div>
            <div class="kpi-sub" id="kpiInFlightSub">等待云端指令</div>
          </div>
          <div class="kpi">
            <div class="kpi-top"><span data-i18n="kpiClients">控制通道</span><span class="tag off" id="kpiClientsTag">0 活跃</span></div>
            <div class="kpi-val num" id="kpiClientsVal">0</div>
            <div class="kpi-sub" id="kpiClientsSub">Gemini / Muse / Cue / Dot</div>
          </div>
          <div class="kpi">
            <div class="kpi-top"><span data-i18n="kpiTasks">派活任务</span><span class="tag off" id="kpiTasksTag">0 运行中</span></div>
            <div class="kpi-val num" id="kpiTasksVal">0</div>
            <div class="kpi-sub" id="kpiTasksSub">dispatch_agent / shell / build</div>
          </div>
          <div class="kpi">
            <div class="kpi-top"><span data-i18n="kpiHealth">功能就绪度</span><span class="tag ok" id="kpiHealthTag">-</span></div>
            <div class="kpi-val num" id="kpiHealthVal">-</div>
            <div class="kpi-sub" id="kpiHealthSub">工具组与子系统实时体检</div>
          </div>
        </div>

        <div class="radar-card">
          <div class="card-head" style="margin-bottom:10px;">
            <div class="card-title"><span class="dot pulse"></span><span data-i18n="radarTitle">此刻正在干嘛 · 实时执行雷达</span></div>
            <span class="card-sub">每次工具调用通过 SSE 实时推送</span>
          </div>
          <div id="inFlightBox"></div>
        </div>

        <div class="grid-2" style="margin-bottom:16px;">
          <div class="card">
            <div class="card-head">
              <div class="card-title" data-i18n="whoControlTitle">谁在控制 · 多端通道与资源锁</div>
              <button id="releaseAllLocksBtn" class="danger">释放全部锁</button>
            </div>
            <div class="clients-grid" id="liveClientsGrid"></div>
            <div id="liveLocksBox" style="margin-top:12px;"></div>
          </div>

          <div class="card">
            <div class="card-head">
              <div class="card-title" data-i18n="dispatchBoardTitle">派活给谁 · 异步任务调度流</div>
              <button id="refreshTasksBtn">刷新任务</button>
            </div>
            <div id="tasksBoardBox" style="max-height:420px;overflow:auto;"></div>
          </div>
        </div>

        <div class="card">
          <div class="card-head">
            <div class="card-title" data-i18n="recentLiveTitle">最近实时动态</div>
            <span class="card-sub">按调用方实时追踪</span>
          </div>
          <div class="table-wrap" style="max-height:240px;">
            <table>
              <thead><tr><th>时间</th><th>控制方</th><th>工具</th><th>动作摘要</th><th>状态</th><th>耗时</th></tr></thead>
              <tbody id="recentActivityBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- ==================== TAB 2: HEALTH MATRIX & TOOLS ==================== -->
      <section class="tab-pane" id="tab-health">
        <div class="card" style="margin-bottom:16px;">
          <div class="card-head">
            <div class="card-title" data-i18n="subsystemsTitle">子系统与依赖健康体检（哪些正常 / 哪些未加载）</div>
            <button id="refreshHealthBtn">重新体检</button>
          </div>
          <div class="health-grid" id="subsystemsGrid"></div>
        </div>

        <div class="card" style="margin-bottom:16px;">
          <div class="card-head">
            <div class="card-title" data-i18n="toolGroupsMatrixTitle">9 大工具组加载矩阵</div>
            <div style="display:flex;align-items:center;gap:10px;">
              <span class="card-sub" id="toolGroupsSummary">-</span>
              <button id="resetToolGroupsBtn">全部开启</button>
            </div>
          </div>
          <div class="health-grid" id="toolGroupsMatrix"></div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-head">
              <div class="card-title" data-i18n="agentsTitle">本机可插拔多智能体</div>
              <span class="card-sub">仅开启的 CLI 可被派活</span>
            </div>
            <div class="agents-grid" id="agentsGrid"></div>
          </div>
          <div class="card">
            <div class="card-head">
              <div class="card-title" data-i18n="mcpHubTitle">外部 stdio MCP 聚合</div>
              <button id="scanMcpBtn" data-i18n="scanMcp">扫描本机 IDE</button>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;">
              <button data-action="mcp-preset" data-val="ast-grep">+ ast-grep</button>
              <button data-action="mcp-preset" data-val="serena">+ serena</button>
              <button data-action="mcp-preset" data-val="context7">+ context7</button>
            </div>
            <div id="mcpHubList" style="max-height:260px;overflow:auto;"></div>
          </div>
        </div>
      </section>

      <!-- ==================== TAB 3: SECURITY & ACCESS ==================== -->
      <section class="tab-pane" id="tab-security">
        <div class="grid-2" style="margin-bottom:16px;">
          <div class="card">
            <div class="card-head">
              <div class="card-title" data-i18n="popupTitle">桌面面板弹出与更新</div>
              <span class="tag ok" id="autoOpenTag">-</span>
            </div>
            <div class="row">
              <div>
                <div class="row-label" data-i18n="autoOpenLabel">自动弹出时机</div>
                <div class="row-desc" data-i18n="autoOpenDesc">每次启动最多自动弹 1 次，绝不重复叠开窗口</div>
              </div>
              <select id="autoOpenSel">
                <option value="on-client">客户端首次接入弹 1 次</option>
                <option value="on-start">服务启动时弹 1 次</option>
                <option value="off">仅手动打开</option>
              </select>
            </div>
            <div class="row">
              <div>
                <div class="row-label" data-i18n="winModeLabel">窗口形态</div>
                <div class="row-desc" data-i18n="winModeDesc">独立小窗使用无地址栏 App 窗口</div>
              </div>
              <select id="winModeSel">
                <option value="app">独立桌面小窗</option>
                <option value="browser">默认浏览器标签</option>
              </select>
            </div>
            <div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap;">
              <button id="manualCheckUpdateBtn">检查新版本</button>
              <button id="simulateUpdateBtn" style="display:none;">模拟新版本提示</button>
              <button class="ghost" id="testPopoutBtn">弹出独立小窗</button>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <div class="card-title" data-i18n="endpointsTitle">MCP 接入端点与穿透</div>
              <span class="tag ok" id="tunnelTag">-</span>
            </div>
            <div id="secretPathSection">
              <div class="row-desc" style="margin-bottom:8px;">快速直连链接（SecretPath）：</div>
              <div class="url-line">
                <span class="mono" id="legacyUrl">-</span>
                <div style="display:flex;gap:6px;flex-shrink:0;">
                  <button id="copyLegacyBtn">复制</button>
                  <button class="danger" id="rotateSecretBtn">换锁</button>
                </div>
              </div>
            </div>
            <div id="oauthUrlSection" style="display:none;">
              <div class="row-desc" style="margin-bottom:8px;">OAuth 2.1 标准端点：</div>
              <div class="url-line"><span class="mono" id="oauthUrl">-</span><button id="copyOauthBtn">Copy</button></div>
            </div>
            <div class="row-desc" id="inactiveEndpointNote" style="margin-top:4px;"></div>
            <div class="row" style="margin-top:8px;">
              <div><div class="row-label">穿透模式</div><div class="row-desc">修改后需重启守护进程生效</div></div>
              <select id="tunnelModeSel">
                <option value="tailscale-funnel">Tailscale Funnel</option>
                <option value="cloudflare-quick">Cloudflare Quick</option>
                <option value="cloudflare-named">Cloudflare Named</option>
                <option value="ngrok">ngrok</option>
                <option value="none">Local Only</option>
              </select>
            </div>
          </div>
        </div>

        <div class="grid-2" style="margin-bottom:16px;">
          <div class="card">
            <div class="card-head"><div class="card-title" data-i18n="secTitle">实时安全策略</div></div>
            <div class="row">
              <div><div class="row-label">权限档位 (securityProfile)</div><div class="row-desc">power 全权 / standard 仅改码 / readonly 只读</div></div>
              <select id="secProfileSel">
                <option value="power">power</option>
                <option value="standard">standard</option>
                <option value="readonly">readonly</option>
              </select>
            </div>
            <div class="row">
              <div><div class="row-label">紧急暂停写入 (423 Locked)</div><div class="row-desc">一键熔断远程写入、改码与命令执行</div></div>
              <label class="switch warn"><input type="checkbox" id="swPauseWrites"><span class="slider"></span></label>
            </div>
            <div class="row">
              <div><div class="row-label">只读模式</div><div class="row-desc">禁止一切文件写入与桌面操作</div></div>
              <label class="switch warn"><input type="checkbox" id="swReadOnly"><span class="slider"></span></label>
            </div>
            <div class="row">
              <div><div class="row-label">禁用 Shell / 派活</div><div class="row-desc">阻止 run_shell / run_script / dispatch_agent</div></div>
              <label class="switch warn"><input type="checkbox" id="swDisableShell"><span class="slider"></span></label>
            </div>
            <div class="row">
              <div><div class="row-label">Secret Shield 自动脱敏</div><div class="row-desc">返回云端前遮蔽密钥与 Token</div></div>
              <label class="switch"><input type="checkbox" id="swSecretShield"><span class="slider"></span></label>
            </div>
            <div class="row">
              <div><div class="row-label">敏感目录红线保护</div><div class="row-desc">拦截 .ssh / .aws / 浏览器密码库</div></div>
              <label class="switch"><input type="checkbox" id="swSensitiveGuard"><span class="slider"></span></label>
            </div>
            <div class="row">
              <div><div class="row-label">HTTP 鉴权模式</div><div class="row-desc">SecretPath / OAuth 2.1 / 双模并行</div></div>
              <select id="authModeSel">
                <option value="legacy">SecretPath 直连</option>
                <option value="oauth2">OAuth 2.1 (PIN)</option>
                <option value="dual">Dual 双模并行</option>
              </select>
            </div>
          </div>

          <div style="display:flex;flex-direction:column;gap:16px;">
            <div class="card" id="oauthCard">
              <div class="card-head">
                <div class="card-title">OAuth 2.1 一次性门禁</div>
                <span class="tag off" id="tokenCountTag">OFF</span>
              </div>
              <div id="oauthInactiveBanner" style="display:none;">
                <div class="row-desc" style="margin-bottom:10px;">当前使用快速直连模式，OAuth 2.1 已关闭。</div>
                <button class="primary" id="switchToOauthBtn">切换为 OAuth 2.1</button>
              </div>
              <div id="oauthActiveBody">
                <div class="pin-box">
                  <div>
                    <div class="row-desc">一次性授权 PIN</div>
                    <div class="pin-val mono" id="pinVal">----</div>
                  </div>
                  <div style="display:flex;gap:6px;">
                    <button id="copyPinBtn">Copy</button>
                    <button id="rotatePinBtn">换新</button>
                  </div>
                </div>
                <div id="tokenList" style="max-height:110px;overflow:auto;margin-bottom:10px;"></div>
                <button class="danger" style="width:100%;" id="revokeAllBtn">吊销全部 OAuth Token</button>
              </div>
            </div>

            <div class="card">
              <div class="card-head"><div class="card-title">授权工作区白名单</div></div>
              <div class="row">
                <div><div class="row-label">允许访问任意路径</div><div class="row-desc">仍受敏感目录红线保护</div></div>
                <label class="switch warn"><input type="checkbox" id="swAllowAll"><span class="slider"></span></label>
              </div>
              <div id="rootsList" style="margin:8px 0;max-height:120px;overflow:auto;"></div>
              <div style="display:flex;gap:6px;">
                <input type="text" id="newRootInput" style="flex:1;" placeholder="E:\\projects">
                <button id="pickFolderBtn">选目录</button>
                <button class="primary" id="addRootBtn">添加</button>
              </div>
            </div>
          </div>
        </div>

        <div class="card" style="margin-bottom:16px;" id="permissionCenterCard">
          <div class="card-head">
            <div>
              <div class="card-title" data-i18n="permCenterTitle">客户端精细权限中心（Permission Center）</div>
              <div class="row-desc">针对 config.json 中配置的 clientPaths 独立通道设置专属权限档位、工具组裁剪与目录沙箱</div>
            </div>
            <button id="refreshClientPermsBtn">刷新</button>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:12px;padding:10px;border:1px dashed var(--border);border-radius:8px;">
            <input type="text" id="newClientIdInput" class="mono" style="width:140px;font-size:12px;" placeholder="客户端ID (如 muse)">
            <select id="newClientProfileSel" style="font-size:12px;">
              <option value="standard">standard</option>
              <option value="power">power</option>
              <option value="readonly">readonly</option>
            </select>
            <input type="text" id="newClientRootsInput" class="mono" style="flex:1;min-width:180px;font-size:12px;" placeholder="可选专属目录白名单（逗号分隔，留空继承全局）">
            <button class="primary" id="createClientBtn">+ 新增专属通道</button>
          </div>
          <div id="newClientSecretBanner" style="display:none;margin-bottom:10px;padding:8px 10px;border-radius:8px;border:1px solid var(--ok);background:rgba(16,185,129,.08);">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <span class="mono" id="newClientSecretText" style="font-size:12px;word-break:break-all;"></span>
              <button id="copyNewClientSecretBtn">复制专属链接</button>
            </div>
          </div>
          <div id="clientPermsBox"></div>
        </div>

        <div class="card">
          <div class="card-head">
            <div class="card-title">改码 Checkpoints（一键回滚）</div>
            <button id="refreshCpBtn">刷新</button>
          </div>
          <div id="cpList" style="max-height:200px;overflow:auto;"></div>
        </div>
      </section>

      <!-- ==================== TAB 4: AUDIT & METRICS ==================== -->
      <section class="tab-pane" id="tab-audit">
        <div class="card" style="margin-bottom:16px;">
          <div class="card-head">
            <div class="card-title" data-i18n="metricsTitle">单工具调用统计与耗时（P95 / 错误率）</div>
            <button id="refreshMetricsBtn">刷新</button>
          </div>
          <div class="table-wrap" style="max-height:240px;">
            <table>
              <thead><tr><th>Tool</th><th>Calls</th><th>OK</th><th>Err/Blk</th><th>Error %</th><th>Avg</th><th>P95</th><th>Max</th></tr></thead>
              <tbody id="metricsBody"></tbody>
            </table>
          </div>
        </div>

        <div class="card">
          <div class="card-head">
            <div class="card-title" data-i18n="auditTitle">工具调用审计日志（已脱敏）</div>
            <div style="display:flex;gap:8px;align-items:center;">
              <input type="text" id="auditFilter" placeholder="筛选工具名..." style="width:170px;">
              <label style="font-size:12px;color:var(--text-2);display:flex;align-items:center;gap:5px;"><input type="checkbox" id="auditOnlyErr"> 仅看异常</label>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Time</th><th>Client</th><th>Tool</th><th>Status</th><th>Duration</th><th>Detail</th></tr></thead>
              <tbody id="auditBody"></tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  </div>
</div>

<div class="toast" id="toast"></div>

<!-- Update Dialog (User-initiated via Check Update or Update Banner) -->
<div class="modal-backdrop" id="updateModal" role="dialog" aria-modal="true">
  <div class="modal-card">
    <div class="modal-head">
      <div>
        <div style="font-size:15px;font-weight:700;color:#fff;" id="updModalTitle">版本更新</div>
        <div class="row-desc" id="updModalSub">您可以选择立即更新，或跳过此版本</div>
      </div>
      <button class="ghost" id="updCloseX" style="padding:4px 8px;">×</button>
    </div>
    <div class="modal-ver">
      <span class="tag off mono" id="updCurVer">v-</span>
      <span class="arrow">→</span>
      <span class="tag ok mono" id="updNewVer">v-</span>
      <span class="tag off" id="updMetaTag">-</span>
    </div>
    <div class="modal-notes" id="updNotes">-</div>
    <div class="task-log mono" id="updProgressLog" style="display:none;margin-bottom:12px;"></div>
    <div class="modal-actions">
      <a id="updReleaseLink" href="#" target="_blank" rel="noopener" style="margin-right:auto;font-size:12px;color:#818cf8;text-decoration:none;">查看 Release</a>
      <button id="updSkipBtn">跳过此版本</button>
      <button id="updSnoozeBtn">暂不更新</button>
      <button class="primary" id="updNowBtn">立即更新</button>
    </div>
  </div>
</div>

<script nonce="${cspNonce}">
const CSRF = ${JSON.stringify(csrfToken)};
let STATE = null;
let LIVE = null;
let HEALTH = null;
let UPDATE_INFO = null;
let LANG = "zh";
let LAST_SCANNED_MCP = [];

const CLIENT_STYLES = {
  gemini: { label: "Gemini", color: "linear-gradient(135deg,#4f46e5,#38bdf8)", short: "G" },
  muse:   { label: "Meta Muse", color: "linear-gradient(135deg,#7c3aed,#ec4899)", short: "M" },
  cue:    { label: "Manus Cue", color: "linear-gradient(135deg,#0891b2,#22d3ee)", short: "C" },
  dot:    { label: "ChatGPT Dot", color: "linear-gradient(135deg,#059669,#34d399)", short: "D" },
  xuexue: { label: "雪雪", color: "linear-gradient(135deg,#e11d48,#fb7185)", short: "雪" },
  today:  { label: "Today", color: "linear-gradient(135deg,#d97706,#fbbf24)", short: "T" },
  legacy: { label: "SecretPath", color: "linear-gradient(135deg,#52525b,#71717a)", short: "L" },
  stdio:  { label: "Local Stdio", color: "linear-gradient(135deg,#3f3f46,#52525b)", short: "S" },
  local:  { label: "Local Hub", color: "linear-gradient(135deg,#3f3f46,#52525b)", short: "H" }
};

function clientMeta(id) {
  const key = String(id || "local").toLowerCase();
  return CLIENT_STYLES[key] || {
    label: id || "Unknown",
    color: "linear-gradient(135deg,#4f46e5,#0ea5e9)",
    short: String(id || "?").slice(0, 1).toUpperCase()
  };
}

const TAB_TITLES = {
  zh: { live: "实时总览", health: "功能与健康", security: "安全与接入", audit: "审计与性能" },
  en: { live: "Mission Control", health: "Health & Modules", security: "Security & Access", audit: "Audit & Metrics" }
};

const I18N = {
  zh: {
    navConsole: "控制台", tabLive: "实时总览", tabHealth: "功能与健康", tabSecurity: "安全与接入", tabAudit: "审计与性能",
    kpiInFlight: "此刻执行中", kpiClients: "控制通道", kpiTasks: "派活任务", kpiHealth: "功能就绪度",
    radarTitle: "此刻正在干嘛 · 实时执行雷达", whoControlTitle: "谁在控制 · 多端通道与资源锁",
    dispatchBoardTitle: "派活给谁 · 异步任务调度流", recentLiveTitle: "最近实时动态",
    subsystemsTitle: "子系统与依赖健康体检（哪些正常 / 哪些未加载）", toolGroupsMatrixTitle: "9 大工具组加载矩阵",
    agentsTitle: "本机可插拔多智能体", mcpHubTitle: "外部 stdio MCP 聚合", scanMcp: "扫描本机 IDE",
    popupTitle: "桌面面板弹出与更新", autoOpenLabel: "自动弹出时机", autoOpenDesc: "每次启动最多自动弹 1 次，绝不重复叠开窗口",
    winModeLabel: "窗口形态", winModeDesc: "独立小窗使用无地址栏 App 窗口", endpointsTitle: "MCP 接入端点与穿透",
    secTitle: "实时安全策略", permCenterTitle: "客户端精细权限中心（Permission Center）", metricsTitle: "单工具调用统计与耗时（P95 / 错误率）", auditTitle: "工具调用审计日志（已脱敏）"
  },
  en: {
    navConsole: "Console", tabLive: "Mission Control", tabHealth: "Health & Tools", tabSecurity: "Security & Access", tabAudit: "Audit & Metrics",
    kpiInFlight: "Running Now", kpiClients: "Control Channels", kpiTasks: "Dispatched Tasks", kpiHealth: "Modules Ready",
    radarTitle: "Live Execution Radar", whoControlTitle: "Active Clients & Resource Locks",
    dispatchBoardTitle: "Task Dispatch Pipeline", recentLiveTitle: "Recent Live Activity",
    subsystemsTitle: "Subsystems & Dependencies Health", toolGroupsMatrixTitle: "Tool Groups Matrix",
    agentsTitle: "Pluggable Local Agents", mcpHubTitle: "External stdio MCP Hub", scanMcp: "Scan Local IDEs",
    popupTitle: "Desktop Window & Updates", autoOpenLabel: "Auto-Open Trigger", autoOpenDesc: "Opens at most once per session — never stacks windows",
    winModeLabel: "Window Mode", winModeDesc: "App mode opens a frameless desktop window", endpointsTitle: "Endpoints & Tunnel",
    secTitle: "Live Security Policy", permCenterTitle: "Per-Client Permission Center", metricsTitle: "Tool Latency & Error Rate (P95)", auditTitle: "Tool Audit Log (Redacted)"
  }
};

function applyI18n() {
  const dict = I18N[LANG] || I18N.zh;
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const k = el.getAttribute("data-i18n");
    if (dict[k]) el.textContent = dict[k];
  });
  const activeNav = document.querySelector(".nav-item.active");
  if (activeNav) {
    const t = activeNav.getAttribute("data-tab");
    document.getElementById("topPageTitle").textContent = (TAB_TITLES[LANG] || TAB_TITLES.zh)[t] || t;
  }
}

function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.style.display = "block";
  clearTimeout(window._t);
  window._t = setTimeout(() => { t.style.display = "none"; }, 2600);
}

function maybeReloadOnStaleCsrf(status) {
  if (status !== 403) return false;
  try {
    const last = Number(sessionStorage.getItem("hub_csrf_reload_ts") || 0);
    if (Date.now() - last > 3000) {
      sessionStorage.setItem("hub_csrf_reload_ts", String(Date.now()));
      location.reload();
      return true;
    }
  } catch {}
  return false;
}
async function apiGet(p) {
  const r = await fetch(p, { headers: { "X-CSRF-Token": CSRF } });
  if (maybeReloadOnStaleCsrf(r.status)) return {};
  return r.json();
}
async function apiPost(p, body = {}) {
  const r = await fetch(p, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": CSRF },
    body: JSON.stringify(body)
  });
  if (maybeReloadOnStaleCsrf(r.status)) return { ok: false, reloaded: true };
  return r.json();
}

function copyText(txt) {
  if (!txt || txt === "-") return;
  navigator.clipboard?.writeText(txt).then(() => toast("已复制到剪贴板")).catch(() => toast(txt));
}
function copyLegacy() {
  if (STATE?.endpoints?.legacyFull) copyText(STATE.endpoints.legacyFull);
}
function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
function fmtMs(ms) {
  const n = Number(ms) || 0;
  if (n < 1000) return n + "ms";
  if (n < 60000) return (n / 1000).toFixed(1) + "s";
  const m = Math.floor(n / 60000);
  const s = Math.floor((n % 60000) / 1000);
  return m + "m " + s + "s";
}
function fmtAgo(iso) {
  if (!iso) return "从未活跃";
  const diff = Math.max(0, Date.now() - Date.parse(iso));
  if (diff < 5000) return "刚刚";
  if (diff < 60000) return Math.floor(diff / 1000) + "秒前";
  if (diff < 3600000) return Math.floor(diff / 60000) + "分钟前";
  return iso.replace("T", " ").slice(5, 19);
}

// Sidebar tab navigation
document.querySelectorAll(".nav-item").forEach((btn) => {
  btn.onclick = () => {
    const id = btn.getAttribute("data-tab");
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("active", p.id === "tab-" + id));
    document.getElementById("topPageTitle").textContent = (TAB_TITLES[LANG] || TAB_TITLES.zh)[id] || id;
    if (id === "health") refreshHealth();
    if (id === "audit") { refreshMetrics(); refreshAudit(); }
  };
});

async function refreshLive() {
  try {
    const lv = await apiGet("/api/live");
    LIVE = lv;
    renderLive(lv);
  } catch {}
}

function renderLive(lv) {
  if (!lv) return;
  const inFlight = lv.inFlight || [];
  const clients = lv.clients || [];
  const tasks = lv.tasks || [];
  const runningTasks = tasks.filter((t) => t.status === "running");
  const activeClients = clients.filter((c) => c.status === "busy" || c.status === "online");

  document.getElementById("badgeLive").textContent = String(inFlight.length + runningTasks.length);
  document.getElementById("kpiInFlightVal").textContent = String(inFlight.length);
  document.getElementById("kpiInFlightSub").textContent = inFlight.length
    ? (clientMeta(inFlight[0].clientId).label + " · " + inFlight[0].toolName)
    : "空闲待命中";
  document.getElementById("kpiFlightDot").className = "dot " + (inFlight.length ? "pulse" : "off");

  document.getElementById("kpiClientsVal").textContent = String(clients.length);
  document.getElementById("kpiClientsTag").textContent = activeClients.length + " 活跃";
  document.getElementById("kpiClientsTag").className = "tag " + (activeClients.length ? "ok" : "off");
  document.getElementById("kpiClientsSub").textContent = activeClients.length
    ? ("主控: " + activeClients.map((c) => clientMeta(c.id).label).join(", "))
    : ("已接入 " + clients.length + " 条独立通道");

  document.getElementById("kpiTasksVal").textContent = String(runningTasks.length);
  document.getElementById("kpiTasksTag").textContent = runningTasks.length ? (runningTasks.length + " 运行中") : ("共 " + tasks.length + " 条");
  document.getElementById("kpiTasksTag").className = "tag " + (runningTasks.length ? "busy" : "off");
  document.getElementById("kpiTasksSub").textContent = runningTasks.length
    ? (clientMeta(runningTasks[0].requestedBy).label + " → " + runningTasks[0].target)
    : "暂无运行中的派活任务";

  const qBtn = document.getElementById("quickPauseBtn");
  qBtn.classList.toggle("active", Boolean(lv.pauseWrites));
  qBtn.textContent = lv.pauseWrites ? "已熔断写入（点此恢复）" : "暂停远程写入";

  document.getElementById("liveUpdatedAt").textContent = "已运行 " + fmtMs((lv.uptimeSec || 0) * 1000);

  // In-Flight Radar
  const box = document.getElementById("inFlightBox");
  if (!inFlight.length) {
    box.innerHTML = '<div class="radar-idle"><span style="display:flex;align-items:center;gap:8px;"><span class="dot"></span>当前所有通道空闲待命 —— 客户端调用工具时会在此实时显示进度</span><span class="tag off mono">' + esc(lv.securityProfile) + '</span></div>';
  } else {
    box.innerHTML = inFlight.map((c) => {
      const cm = clientMeta(c.clientId);
      return '<div class="live-call">' +
        '<div style="display:flex;align-items:center;gap:10px;min-width:0;">' +
          '<div class="avatar" style="background:' + cm.color + ';">' + esc(cm.short) + '</div>' +
          '<div style="min-width:0;">' +
            '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
              '<strong style="font-size:13px;">' + esc(cm.label) + '</strong>' +
              '<span class="arrow">→</span>' +
              '<span class="tag busy mono">' + esc(c.toolName) + '</span>' +
            '</div>' +
            '<div class="row-desc mono" style="margin-top:3px;word-break:break-all;">' + esc(c.argsSummary || "executing...") + '</div>' +
          '</div>' +
        '</div>' +
        '<div class="mono num" style="font-size:12.5px;font-weight:600;color:#7dd3fc;">' + fmtMs(c.elapsedMs) + '</div>' +
      '</div>';
    }).join("");
  }

  // Clients Grid
  const cg = document.getElementById("liveClientsGrid");
  if (!clients.length) {
    cg.innerHTML = '<div class="row-desc">单通道模式（暂未检测到活跃客户端）</div>';
  } else {
    cg.innerHTML = clients.map((c) => {
      const cm = clientMeta(c.id);
      const stLabel = c.status === "busy" ? "执行中" : (c.status === "online" ? "在线" : (c.status === "idle" ? "近期" : "待命"));
      const stClass = c.status === "busy" ? "busy" : (c.status === "online" ? "ok" : "off");
      const perm = [c.securityProfile, c.readOnlyMode ? "只读" : "", c.disableShell ? "禁Shell" : "", c.pauseWrites ? "423" : ""].filter(Boolean).join(" · ");
      return '<div class="client-card ' + esc(c.status) + '">' +
        '<div class="client-head">' +
          '<div style="display:flex;align-items:center;gap:8px;min-width:0;">' +
            '<div class="avatar" style="background:' + cm.color + ';">' + esc(cm.short) + '</div>' +
            '<div style="min-width:0;"><div style="font-size:13px;font-weight:600;color:#fff;">' + esc(cm.label) + '</div><div class="mono" style="font-size:10.5px;color:var(--text-3);">' + esc(c.id) + '</div></div>' +
          '</div>' +
          '<span class="tag ' + stClass + '">' + stLabel + '</span>' +
        '</div>' +
        '<div class="client-meta">' +
          (c.currentTool ? ('<div>正在调用 <span class="mono" style="color:#7dd3fc;">' + esc(c.currentTool) + '</span></div>') :
            (c.lastTool ? ('<div>最近 <span class="mono" style="color:var(--text-2);">' + esc(c.lastTool) + '</span></div>') : '<div>最近 -</div>')) +
          '<div class="num">' + esc(fmtAgo(c.lastSeenAt)) + ' · ' + c.totalCalls + ' 次 · <span class="mono">' + esc(perm || "power") + '</span></div>' +
        '</div>' +
      '</div>';
    }).join("");
  }

  // Active Locks
  const locks = lv.activeLocks || {};
  const lockKeys = Object.keys(locks);
  const lb = document.getElementById("liveLocksBox");
  if (!lockKeys.length) {
    lb.innerHTML = '<div class="row-desc">当前无独占桌面或浏览器资源锁</div>';
  } else {
    lb.innerHTML = lockKeys.map((slot) => {
      const lk = locks[slot];
      const cm = clientMeta(lk.owner);
      return '<div class="row" style="padding:7px 0;"><div><div class="row-label mono">' + esc(slot) + ' → ' + esc(cm.label) + '</div><div class="row-desc">' + esc(lk.tool) + ' · ' + (lk.inFlight ? "执行中" : (lk.remainingSec + "s 冷却")) + '</div></div><button class="danger" data-action="release-lock" data-val="' + encodeURIComponent(slot) + '">释放</button></div>';
    }).join("");
  }

  // Dispatch Tasks Board
  const tb = document.getElementById("tasksBoardBox");
  if (!tasks.length) {
    tb.innerHTML = '<div class="row-desc">暂无后台派活记录。当客户端调用 dispatch_agent 或异步命令时，这里会展示「发起方 → 执行方」的实时流。</div>';
  } else {
    tb.innerHTML = tasks.slice(0, 14).map((t) => {
      const from = clientMeta(t.requestedBy);
      const stCls = t.status === "running" ? "busy" : (t.status === "done" || t.status === "completed" ? "ok" : (t.status === "cancelled" ? "warn" : "err"));
      const stTxt = t.status === "running" ? "运行中" : (t.status === "done" || t.status === "completed" ? "已完成" : (t.status === "cancelled" ? "已终止" : t.status));
      const tail = (t.stderrTail || t.stdoutTail || "").trim();
      return '<div class="task-card ' + (t.status === "running" ? "running" : "") + '">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
          '<div class="task-flow">' +
            '<span class="tag off">' + esc(from.label) + '</span>' +
            '<span class="arrow">→</span>' +
            '<span class="tag ok mono">' + esc(t.target) + '</span>' +
            '<span class="tag ' + stCls + '">' + esc(stTxt) + '</span>' +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:8px;">' +
            '<span class="mono num" style="font-size:11px;color:var(--text-3);">' + fmtMs(t.elapsedMs) + (t.pid ? (" · PID " + t.pid) : "") + '</span>' +
            (t.status === "running" ? ('<button class="danger" data-action="cancel-task" data-val="' + encodeURIComponent(t.id) + '">终止</button>') : '') +
          '</div>' +
        '</div>' +
        '<div class="row-desc mono" style="margin-top:6px;word-break:break-all;">' + esc(t.label) + '</div>' +
        (tail ? ('<details style="margin-top:6px;"><summary style="font-size:11px;color:var(--text-3);cursor:pointer;">输出尾部</summary><div class="task-log mono">' + esc(tail) + '</div></details>') : '') +
      '</div>';
    }).join("");
  }

  // Recent Activity
  const rb = document.getElementById("recentActivityBody");
  const recent = lv.recentActivity || [];
  rb.innerHTML = recent.slice(0, 20).map((r) => {
    const cm = clientMeta(r.clientId);
    return '<tr>' +
      '<td class="mono num" style="white-space:nowrap;color:var(--text-3);">' + esc((r.ts || "").replace("T", " ").slice(11, 19)) + '</td>' +
      '<td><span class="tag off">' + esc(cm.label) + '</span></td>' +
      '<td class="mono">' + esc(r.toolName) + '</td>' +
      '<td class="mono" style="max-width:340px;word-break:break-all;color:var(--text-2);">' + esc(r.argsSummary || "-") + '</td>' +
      '<td>' + (r.ok ? '<span class="tag ok">OK</span>' : '<span class="tag err">ERR</span>') + '</td>' +
      '<td class="mono num">' + fmtMs(r.durationMs) + '</td>' +
    '</tr>';
  }).join("") || '<tr><td colspan="6" style="color:var(--text-3);padding:14px;">本次启动后暂无调用记录（历史记录在「审计与性能」查看）。</td></tr>';
}

async function refreshHealth() {
  try {
    const h = await apiGet("/api/health-matrix");
    HEALTH = h;
    renderHealth(h);
  } catch {}
}

function renderHealth(h) {
  if (!h) return;
  const sum = h.summary || {};
  document.getElementById("badgeHealth").textContent = (sum.loadedTools || 0) + "/" + (sum.totalTools || 0);
  document.getElementById("kpiHealthVal").textContent = (sum.loadedTools || 0) + " / " + (sum.totalTools || 0);
  document.getElementById("kpiHealthTag").textContent = sum.warnSubsystems ? (sum.warnSubsystems + " 提醒") : "全部就绪";
  document.getElementById("kpiHealthTag").className = "tag " + (sum.warnSubsystems ? "warn" : "ok");
  document.getElementById("kpiHealthSub").textContent = "子系统 " + (sum.okSubsystems || 0) + "/" + (sum.totalSubsystems || 0) + " 正常 · 未加载 " + (sum.unloadedTools || 0);

  const sg = document.getElementById("subsystemsGrid");
  sg.innerHTML = (h.subsystems || []).map((s) => {
    const tagTxt = s.status === "ok" ? "正常" : (s.status === "warn" ? "需检查" : (s.status === "err" ? "异常" : "待机"));
    return '<div class="health-item ' + esc(s.status) + '">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
        '<strong style="font-size:13px;color:#fff;">' + esc(s.name) + '</strong>' +
        '<span class="tag ' + esc(s.status) + '">' + tagTxt + '</span>' +
      '</div>' +
      '<div class="mono" style="font-size:11px;color:var(--text-2);word-break:break-all;">' + esc(s.detail) + '</div>' +
      '<div class="row-desc">' + esc(s.reason) + '</div>' +
    '</div>';
  }).join("");

  document.getElementById("toolGroupsSummary").textContent = "已加载 " + (sum.loadedTools || 0) + " / " + (sum.totalTools || 0);
  const gm = document.getElementById("toolGroupsMatrix");
  gm.innerHTML = (h.groups || []).map((g) => {
    const stTxt = g.status === "ok" ? "已加载" : (g.status === "warn" ? "策略受限" : "未加载");
    return '<div class="health-item ' + esc(g.status) + '">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
        '<div><strong style="font-size:13px;color:#fff;">' + esc(g.label) + '</strong> <span class="mono" style="font-size:11px;color:var(--text-3);">(' + g.toolCount + ')</span></div>' +
        '<label class="switch"><input type="checkbox" data-action="toggle-tool-group" data-val="' + encodeURIComponent(g.id) + '" ' + (g.enabled ? "checked" : "") + '><span class="slider"></span></label>' +
      '</div>' +
      '<div><span class="tag ' + esc(g.status) + '">' + stTxt + '</span> <span class="mono" style="font-size:11px;color:var(--text-3);">' + esc(g.id) + '</span></div>' +
      '<div class="row-desc">' + esc(g.reason) + '</div>' +
      '<div class="tool-chips">' + (g.tools || []).map((t) => '<span class="tool-chip mono">' + esc(t) + '</span>').join("") + '</div>' +
    '</div>';
  }).join("");
}

function renderUpdateUi(u) {
  if (!u) return;
  UPDATE_INFO = u;
  const btn = document.getElementById("checkUpdateBtn");
  const banner = document.getElementById("updateBanner");
  if (u.updateAvailable && u.latest) {
    btn.classList.add("update-ready");
    btn.textContent = "发现新版本 v" + u.latest;
  } else {
    btn.classList.remove("update-ready");
    btn.textContent = "检查更新";
  }
  if (u.shouldPrompt && u.latest) {
    document.getElementById("updateBannerText").textContent = "发现新版本 v" + u.latest + "（当前 v" + u.current + "）";
    banner.classList.add("show");
  } else {
    banner.classList.remove("show");
  }
  document.getElementById("updCurVer").textContent = "当前 v" + (u.current || "-");
  document.getElementById("updNewVer").textContent = "最新 v" + (u.latest || u.current || "-");
  document.getElementById("updMetaTag").textContent = (u.source || "github") + " · " + (u.installType || "local");
  document.getElementById("updNotes").textContent = u.releaseNotes || "包含最新功能与修复。";
  const rawRelUrl = String(u.releaseUrl || "").trim();
  document.getElementById("updReleaseLink").href = /^https?:\/\//i.test(rawRelUrl) ? rawRelUrl : "#";
}

function openUpdateModal() {
  if (!UPDATE_INFO) return;
  renderUpdateUi(UPDATE_INFO);
  document.getElementById("updProgressLog").style.display = "none";
  document.getElementById("updNowBtn").disabled = false;
  document.getElementById("updNowBtn").textContent = "立即更新";
  document.getElementById("updateModal").classList.add("open");
}

async function refreshUpdate(forceCheck = false) {
  try {
    const u = forceCheck ? await apiPost("/api/update/check") : await apiGet("/api/update");
    renderUpdateUi(u);
    if (forceCheck) {
      if (u?.updateAvailable) {
        openUpdateModal();
      } else {
        toast("当前已是最新版本 v" + (u?.current || "-") + (u?.latest ? ("（线上 v" + u.latest + "）") : ""));
      }
    }
  } catch {}
}

async function refreshAll() {
  const s = await apiGet("/api/state");
  if (!s || !s.policy) return;
  STATE = s;
  document.getElementById("osBadge").textContent = s.platform;
  document.getElementById("verBadge").textContent = "v" + s.version;
  document.getElementById("portBadge").textContent = ":" + s.mcpPort;
  document.getElementById("subtitle").textContent = "MCP :" + s.mcpPort + " · Studio :" + s.adminPort + " · " + s.dataDir;
  document.getElementById("tunnelTag").textContent = s.tunnelMode || "auto";

  const autoOpen = s.policy.autoOpenStudio || "on-client";
  const winMode = s.policy.studioWindowMode || "app";
  document.getElementById("autoOpenSel").value = autoOpen;
  document.getElementById("winModeSel").value = winMode;
  document.getElementById("autoOpenTag").textContent = autoOpen === "off" ? "手动" : (autoOpen === "on-start" ? "启动弹1次" : "接入弹1次");
  document.getElementById("autoOpenTag").className = "tag " + (autoOpen === "off" ? "off" : "ok");

  const authModeVal = (s.policy.authMode === "oauth2" || s.policy.authMode === "dual") ? s.policy.authMode : "legacy";
  const isOAuth = authModeVal === "oauth2" || authModeVal === "dual";
  const isLegacyOn = authModeVal === "legacy" || authModeVal === "dual";
  document.getElementById("oauthUrl").textContent = s.endpoints.oauthUrl;
  document.getElementById("legacyUrl").textContent = s.endpoints.legacyMasked;
  document.getElementById("secretPathSection").style.display = isLegacyOn ? "block" : "none";
  document.getElementById("oauthUrlSection").style.display = isOAuth ? "block" : "none";
  document.getElementById("oauthInactiveBanner").style.display = isOAuth ? "none" : "block";
  document.getElementById("oauthActiveBody").style.display = isOAuth ? "block" : "none";
  document.getElementById("inactiveEndpointNote").textContent = authModeVal === "dual"
    ? "当前为 Dual 双模并行，SecretPath 与 OAuth 2.1 均已开启。"
    : (authModeVal === "oauth2" ? "当前为 OAuth 2.1 模式，SecretPath 已关闭。" : "当前为 SecretPath 快速直连模式。");
  document.getElementById("tunnelModeSel").value = s.tunnelMode || "cloudflare-quick";

  document.getElementById("pinVal").textContent = s.oauth.pin;
  const tokTag = document.getElementById("tokenCountTag");
  tokTag.textContent = isOAuth ? (s.oauth.activeTokens.length + " active") : "OFF";
  tokTag.className = "tag " + (isOAuth ? "ok" : "off");
  const tl = document.getElementById("tokenList");
  tl.innerHTML = s.oauth.activeTokens.length
    ? s.oauth.activeTokens.map((t) =>
        '<div class="row" style="padding:6px 0;"><div><div class="row-label">' + esc(t.client_name) + '</div><div class="row-desc mono">' + esc(t.id) + '</div></div><button class="danger" data-action="revoke-token" data-val="' + encodeURIComponent(t.id) + '">吊销</button></div>'
      ).join("")
    : '<div class="row-desc">暂无活跃 OAuth Token</div>';

  document.getElementById("secProfileSel").value = s.policy.securityProfile || "power";
  document.getElementById("swPauseWrites").checked = Boolean(s.policy.pauseWrites);
  document.getElementById("swReadOnly").checked = Boolean(s.policy.readOnlyMode);
  document.getElementById("swDisableShell").checked = Boolean(s.policy.disableShell);
  document.getElementById("swSecretShield").checked = Boolean(s.policy.secretShield);
  document.getElementById("swSensitiveGuard").checked = Boolean(s.policy.sensitivePathGuard);
  document.getElementById("authModeSel").value = authModeVal;
  document.getElementById("swAllowAll").checked = Boolean(s.policy.allowAllPaths);

  document.getElementById("rootsList").innerHTML = (s.policy.allowedRoots || []).map((r) =>
    '<div class="row" style="padding:6px 0;"><span class="mono" style="font-size:12px;word-break:break-all;">' + esc(r) + '</span><button class="danger" data-action="remove-root" data-val="' + encodeURIComponent(r) + '">×</button></div>'
  ).join("") || '<div class="row-desc">暂无白名单目录</div>';

  document.getElementById("agentsGrid").innerHTML = (s.agents || []).map((a) =>
    '<div class="agent-item"><div class="agent-top"><strong style="font-size:13px;color:#fff;">' + esc(a.label) + '</strong><label class="switch"><input type="checkbox" ' + (a.enabled ? "checked" : "") + ' data-action="toggle-agent" data-val="' + encodeURIComponent(a.id) + '"><span class="slider"></span></label></div>' +
    '<div><span class="tag ' + (a.installed ? "ok" : "off") + '">' + (a.installed ? "已安装" : "未找到") + '</span> <span class="mono" style="font-size:11px;color:var(--text-3);">' + esc(a.id) + '</span></div>' +
    '<div class="row-desc mono" style="word-break:break-all;">' + esc(a.resolvedCommand || a.command || "-") + '</div></div>'
  ).join("");

  await Promise.all([refreshLive(), refreshHealth(), refreshUpdate(false), refreshAudit(), refreshCheckpoints(), refreshMcpHub(), refreshMetrics(), refreshClientPermissions()]);
}

async function refreshMetrics() {
  try {
    const res = await apiGet("/api/metrics");
    const list = (res.tools || []).slice(0, 25);
    document.getElementById("metricsBody").innerHTML = list.map((m) =>
      '<tr><td class="mono">' + esc(m.tool) + '</td><td class="mono num">' + m.calls + '</td><td class="mono num">' + m.okCount + '</td><td class="mono num">' + (m.errorCount + m.blockedCount) + '</td><td class="mono num">' + m.errorRate + '%</td><td class="mono num">' + m.avgMs + 'ms</td><td class="mono num">' + m.p95Ms + 'ms</td><td class="mono num">' + m.maxMs + 'ms</td></tr>'
    ).join("") || '<tr><td colspan="8" style="color:var(--text-3);padding:12px;">暂无统计数据</td></tr>';
  } catch {}
}

async function refreshCheckpoints() {
  try {
    const res = await apiGet("/api/checkpoints?limit=12");
    const list = res.checkpoints || [];
    document.getElementById("cpList").innerHTML = list.length
      ? list.map((cp) =>
          '<div class="row" style="padding:7px 0;"><div><div class="row-label mono" style="font-size:12px;">' + esc(cp.id) + '</div><div class="row-desc">' + esc(cp.tool) + ' · ' + (cp.files?.length || 0) + ' file(s) · ' + esc((cp.ts || "").replace("T"," ").slice(0,19)) + '</div></div><button class="danger" data-action="restore-cp" data-val="' + encodeURIComponent(cp.id) + '">回滚</button></div>'
        ).join("")
      : '<div class="row-desc">暂无 Checkpoints 记录</div>';
  } catch {}
}

async function refreshMcpHub() {
  try {
    const res = await apiGet("/api/mcp-hub");
    const list = res.servers || [];
    document.getElementById("mcpHubList").innerHTML = list.length
      ? list.map((srv) =>
          '<div class="row" style="padding:7px 0;gap:6px;">' +
          '<div style="min-width:0;flex:1;"><div class="row-label">' + esc(srv.id) + ' <span class="tag ' + (srv.connected ? "ok" : (srv.enabled ? "off" : "warn")) + '">' + (srv.connected ? ("connected · " + srv.toolCount) : (srv.enabled ? srv.mode : "disabled")) + '</span></div>' +
          '<div class="row-desc mono" style="overflow:hidden;text-overflow:ellipsis;">' + esc(srv.command + " " + (srv.args || []).join(" ")) + '</div></div>' +
          '<div style="display:flex;gap:4px;flex-shrink:0;">' +
          '<button data-action="mcp-toggle" data-val="' + encodeURIComponent(srv.id) + '">' + (srv.enabled ? "关" : "开") + '</button>' +
          '<button data-action="mcp-reconnect" data-val="' + encodeURIComponent(srv.id) + '">重连</button>' +
          '<button class="danger" data-action="mcp-remove" data-val="' + encodeURIComponent(srv.id) + '">×</button>' +
          '</div></div>'
        ).join("")
      : '<div class="row-desc">未配置外部 stdio MCP，点击「扫描本机 IDE」可自动发现。</div>';
  } catch {}
}

async function refreshAudit() {
  const tool = document.getElementById("auditFilter").value.trim();
  const onlyErrors = document.getElementById("auditOnlyErr").checked ? "1" : "0";
  const res = await apiGet("/api/audit?limit=80&tool=" + encodeURIComponent(tool) + "&onlyErrors=" + onlyErrors);
  document.getElementById("auditBody").innerHTML = (res.entries || []).map((e) => {
    const statusTag = e.blockedBy ? '<span class="tag warn">BLOCKED</span>' : (e.ok === false ? '<span class="tag err">ERR</span>' : '<span class="tag ok">OK</span>');
    const detail = typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail || "");
    const who = String(e.principal || "local").replace(/^client:/, "");
    return '<tr><td class="mono num" style="white-space:nowrap;color:var(--text-3);">' + esc((e.ts || "").replace("T"," ").slice(0,19)) + '</td><td><span class="tag off">' + esc(who) + '</span></td><td class="mono">' + esc(e.tool) + '</td><td>' + statusTag + '</td><td class="mono num">' + (e.durationMs != null ? e.durationMs + "ms" : "-") + '</td><td class="mono" style="word-break:break-all;max-width:420px;color:var(--text-2);">' + esc(detail.slice(0, 220)) + '</td></tr>';
  }).join("") || '<tr><td colspan="6" style="color:var(--text-3);padding:14px;">暂无审计记录</td></tr>';
}

async function savePolicy(patch) {
  const r = await apiPost("/api/policy", patch);
  if (r && r.ok === false) { toast(r.error || "保存失败"); return; }
  const rr = Array.isArray(r?.restartRequired) && r.restartRequired.length ? ("（需重启: " + r.restartRequired.join(", ") + "）") : "";
  toast("已保存" + rr);
  await refreshAll();
}
async function toggleAgent(id, enabled) {
  await apiPost("/api/agent-toggle", { id, enabled });
  toast(id + ": " + (enabled ? "已开启" : "已关闭"));
  await refreshAll();
}
async function revokeOne(id) {
  await apiPost("/api/oauth/revoke", { id });
  toast("已吊销 Token");
  await refreshAll();
}
async function removeRoot(rootPath) {
  const next = (STATE?.policy?.allowedRoots || []).filter((r) => r !== rootPath);
  await savePolicy({ allowedRoots: next });
}

document.getElementById("autoOpenSel").onchange = (e) => savePolicy({ autoOpenStudio: e.target.value });
document.getElementById("winModeSel").onchange = (e) => savePolicy({ studioWindowMode: e.target.value });
document.getElementById("secProfileSel").onchange = (e) => savePolicy({ securityProfile: e.target.value });
document.getElementById("swPauseWrites").onchange = (e) => savePolicy({ pauseWrites: e.target.checked });
document.getElementById("swReadOnly").onchange = (e) => savePolicy({ readOnlyMode: e.target.checked });
document.getElementById("swDisableShell").onchange = (e) => savePolicy({ disableShell: e.target.checked });
document.getElementById("swSecretShield").onchange = (e) => savePolicy({ secretShield: e.target.checked });
document.getElementById("swSensitiveGuard").onchange = (e) => savePolicy({ sensitivePathGuard: e.target.checked });
document.getElementById("authModeSel").onchange = (e) => savePolicy({ authMode: e.target.value });
document.getElementById("tunnelModeSel").onchange = (e) => savePolicy({ tunnelMode: e.target.value });
document.getElementById("swAllowAll").onchange = (e) => savePolicy({ allowAllPaths: e.target.checked });
document.getElementById("quickPauseBtn").onclick = () => {
  const curPaused = LIVE && typeof LIVE.pauseWrites === "boolean" ? LIVE.pauseWrites : Boolean(STATE?.policy?.pauseWrites);
  savePolicy({ pauseWrites: !curPaused });
};

async function triggerPopout() {
  const r = await apiPost("/api/studio/popout", { mode: "app" });
  toast(r.ok ? "已弹出独立桌面小窗" : (r.error || "弹出失败"));
}
document.getElementById("popoutBtn").onclick = triggerPopout;
document.getElementById("testPopoutBtn").onclick = triggerPopout;

// User-driven update checks (never auto-pops modal unless user clicks!)
document.getElementById("checkUpdateBtn").onclick = () => {
  if (UPDATE_INFO?.updateAvailable) openUpdateModal();
  else refreshUpdate(true);
};
document.getElementById("manualCheckUpdateBtn").onclick = () => refreshUpdate(true);
document.getElementById("bannerViewUpdBtn").onclick = () => openUpdateModal();
document.getElementById("bannerDismissBtn").onclick = async () => {
  const u = await apiPost("/api/update/skip", { version: UPDATE_INFO?.latest });
  renderUpdateUi(u);
  toast("已忽略本次版本提示");
};
document.getElementById("copyLegacyBtn").onclick = () => copyLegacy();
document.getElementById("copyOauthBtn").onclick = () => copyText(document.getElementById("oauthUrl").textContent);
document.getElementById("copyPinBtn").onclick = () => copyText(document.getElementById("pinVal").textContent);
document.getElementById("copyNewClientSecretBtn").onclick = () => copyText(document.getElementById("newClientSecretText").textContent);
if (new URLSearchParams(location.search).get("debug") === "1") {
  const simBtn = document.getElementById("simulateUpdateBtn");
  if (simBtn) simBtn.style.display = "inline-flex";
}
document.getElementById("createClientBtn").onclick = async () => {
  const id = (document.getElementById("newClientIdInput")?.value || "").trim();
  const profile = document.getElementById("newClientProfileSel")?.value || "standard";
  const newRootsText = (document.getElementById("newClientRootsInput")?.value || "").trim();
  const rawRoots = newRootsText.toLowerCase() === "none"
    ? []
    : (newRootsText ? newRootsText.split(",").map((x) => x.trim()).filter(Boolean) : null);
  if (!id) { toast("请输入客户端 ID"); return; }
  const r = await apiPost("/api/clients/create", { clientId: id, securityProfile: profile, allowedRoots: rawRoots });
  if (!r?.ok) { toast(r?.error || "创建失败"); return; }
  document.getElementById("newClientIdInput").value = "";
  document.getElementById("newClientRootsInput").value = "";
  const origin = STATE?.endpoints?.oauthUrl ? STATE.endpoints.oauthUrl.replace(/\\/mcp$/, "") : ("http://127.0.0.1:" + (STATE?.mcpPort || 28790));
  const fullUrl = origin + (r.secretPath || "");
  document.getElementById("newClientSecretText").textContent = fullUrl;
  document.getElementById("newClientSecretBanner").style.display = "block";
  toast("已创建客户端通道 " + id);
  await refreshClientPermissions();
  await refreshLive();
};
document.getElementById("simulateUpdateBtn").onclick = async () => {
  const u = await apiPost("/api/update/simulate", {});
  renderUpdateUi(u);
  toast("已触发一次顶部新版本提示（可点「查看更新」）");
};
document.getElementById("updCloseX").onclick = () => document.getElementById("updateModal").classList.remove("open");
document.getElementById("updSnoozeBtn").onclick = async () => {
  const u = await apiPost("/api/update/snooze", { hours: 24 });
  renderUpdateUi(u);
  document.getElementById("updateModal").classList.remove("open");
  toast("已暂不更新");
};
document.getElementById("updSkipBtn").onclick = async () => {
  const u = await apiPost("/api/update/skip", { version: UPDATE_INFO?.latest });
  renderUpdateUi(u);
  document.getElementById("updateModal").classList.remove("open");
  toast("已跳过版本 v" + (UPDATE_INFO?.latest || ""));
};
document.getElementById("updNowBtn").onclick = async () => {
  const btn = document.getElementById("updNowBtn");
  const logBox = document.getElementById("updProgressLog");
  btn.disabled = true;
  btn.textContent = "正在更新...";
  logBox.style.display = "block";
  logBox.textContent = "正在执行更新，请稍候...";
  try {
    const res = await apiPost("/api/update/apply", {});
    if (res.ok && res.updatingAsync) {
      const prevVersion = STATE?.version || UPDATE_INFO?.current || "";
      logBox.textContent = (res.output || "正在后台脱离更新并自动重启...") + "\\n\\n等待服务自动重启恢复中，请勿关闭窗口...";
      btn.textContent = "后台更新重启中...";
      toast("已启动后台脱离更新，服务即将自动重启");
      let sawDisconnect = false;
      let attempts = 0;
      const pollTimer = setInterval(async () => {
        attempts++;
        try {
          const st = await apiGet("/api/state");
          const upd = await apiGet("/api/update").catch(() => null);
          const newVer = st?.version || "";
          const lastRes = upd?.lastUpdateResult || null;
          if ((newVer && prevVersion && newVer !== prevVersion) || (sawDisconnect && newVer) || (attempts >= 4 && lastRes && (lastRes.status === "completed" || lastRes.status === "failed"))) {
            clearInterval(pollTimer);
            if (lastRes && lastRes.status === "failed") {
              logBox.textContent = "后台更新未能完成（请查看日志 " + (lastRes.logFile || "") + "）：\\n" + (lastRes.summary || lastRes.error || "");
              btn.disabled = false;
              btn.textContent = "重试更新";
              toast("后台更新失败，请查看日志");
            } else {
              logBox.textContent = "更新并重启完成！当前运行版本: v" + (newVer || prevVersion) + (lastRes?.logFile ? "\\n日志: " + lastRes.logFile : "");
              btn.textContent = "已完成";
              toast("已自动更新至 v" + (newVer || prevVersion));
              setTimeout(() => location.reload(), 1200);
            }
          }
        } catch {
          sawDisconnect = true;
        }
        if (attempts >= 45) {
          clearInterval(pollTimer);
          logBox.textContent += "\\n\\n等待重连超时：如果后台 npm 更新仍在进行，请稍后刷新页面或查看日志 " + (res.logFile || "");
          btn.disabled = false;
          btn.textContent = "刷新检查";
        }
      }, 2500);
    } else if (res.ok) {
      logBox.textContent = (res.output || "更新完成") + (res.restartNeeded ? "\\n\\n更新成功，请重启本机服务生效。" : "");
      btn.textContent = "已完成";
      toast("更新成功");
      setTimeout(() => refreshUpdate(false), 800);
    } else {
      logBox.textContent = res.error || "自动更新未能完成";
      btn.disabled = false;
      btn.textContent = "重试更新";
      toast(res.error || "更新失败");
    }
  } catch (err) {
    logBox.textContent = "更新请求异常: " + (err?.message || err);
    btn.disabled = false;
    btn.textContent = "重试更新";
    toast("更新请求失败");
  }
};

document.getElementById("addRootBtn").onclick = async () => {
  const val = document.getElementById("newRootInput").value.trim();
  if (!val) return;
  const cur = STATE?.policy?.allowedRoots || [];
  if (!cur.includes(val)) await savePolicy({ allowedRoots: [...cur, val] });
  document.getElementById("newRootInput").value = "";
};
document.getElementById("pickFolderBtn").onclick = async () => {
  const res = await apiPost("/api/pick-folder");
  if (!res.cancelled && res.path) {
    document.getElementById("newRootInput").value = res.path;
    const cur = STATE?.policy?.allowedRoots || [];
    if (!cur.includes(res.path)) await savePolicy({ allowedRoots: [...cur, res.path] });
  } else if (res.error) toast(res.error);
};
document.getElementById("rotateSecretBtn").onclick = async () => {
  if (!confirm("生成新 SecretPath？旧链接会立刻失效。")) return;
  const r = await apiPost("/api/secret-path/rotate");
  if (r.ok) { toast("已换新锁，请复制新链接"); await refreshAll(); }
};
document.getElementById("switchToOauthBtn").onclick = () => savePolicy({ authMode: "oauth2" });
document.getElementById("rotatePinBtn").onclick = async () => { await apiPost("/api/oauth/rotate-pin"); toast("PIN 已轮换"); await refreshAll(); };
document.getElementById("revokeAllBtn").onclick = async () => {
  if (!confirm("吊销全部 OAuth 2.1 Token？")) return;
  const r = await apiPost("/api/oauth/revoke-all");
  toast("已吊销 " + r.revokedTokens + " 个 Token");
  await refreshAll();
};
async function refreshClientPermissions() {
  try {
    const res = await apiGet("/api/clients/permissions");
    const box = document.getElementById("clientPermsBox");
    if (!box) return;
    const list = res?.clients || [];
    const allGroups = Object.keys(res?.toolGroups || STATE?.toolGroupsCatalog || {});
    const globalEnabledGroups = Array.isArray(res?.globalDefaults?.enabledToolGroups)
      ? (res.globalDefaults.enabledToolGroups.includes("none") ? [] : res.globalDefaults.enabledToolGroups)
      : (Array.isArray(STATE?.policy?.enabledToolGroups) ? (STATE.policy.enabledToolGroups.includes("none") ? [] : STATE.policy.enabledToolGroups) : allGroups);
    if (!list.length) {
      box.innerHTML = '<div class="row-desc">当前未配置多客户端专属路由（可在 config.json 的 <span class="mono">clientPaths</span> 中为不同 AI 分配独立路径后在此精细管控权限）。</div>';
      return;
    }
    box.innerHTML = list.map((c) => {
      const cm = clientMeta(c.id);
      const cid = encodeURIComponent(c.id);
      const hasCustomGroups = Array.isArray(c.enabledToolGroups) && c.enabledToolGroups.length > 0;
      const activeGroups = hasCustomGroups
        ? (c.enabledToolGroups.includes("none") ? [] : c.enabledToolGroups.filter((g) => globalEnabledGroups.includes(g)))
        : globalEnabledGroups;
      const origCustomAttr = hasCustomGroups ? esc(c.enabledToolGroups.join(",")) : "";
      const isDenyAllRoots = Array.isArray(c.allowedRoots) && c.allowedRoots.length === 0;
      const rootsVal = isDenyAllRoots ? "none" : (Array.isArray(c.allowedRoots) ? c.allowedRoots.join(", ") : "");
      const groupChips = allGroups.map((g) => {
        const globallyAllowed = globalEnabledGroups.includes(g);
        const checked = globallyAllowed && activeGroups.includes(g) ? "checked" : "";
        const disabledAttr = globallyAllowed ? "" : ' disabled title="全局策略已禁用该工具组"';
        const styleExtra = globallyAllowed ? "cursor:pointer;" : "opacity:0.48;cursor:not-allowed;";
        const offBadge = globallyAllowed ? "" : ' <span style="font-size:10px;color:var(--text-3);">(全局已关)</span>';
        return '<label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;padding:3px 7px;border:1px solid var(--border);border-radius:6px;' + styleExtra + '">' +
          '<input type="checkbox" data-client-group="' + cid + '" data-global-enabled="' + (globallyAllowed ? "1" : "0") + '" value="' + esc(g) + '" ' + checked + disabledAttr + '> <span class="mono">' + esc(g) + '</span>' + offBadge + '</label>';
      }).join(" ");
      return '<div class="task-card" data-client-card="' + cid + '" data-orig-groups="' + origCustomAttr + '" style="margin-bottom:10px;">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">' +
          '<div style="display:flex;align-items:center;gap:8px;">' +
            '<div class="avatar" style="background:' + cm.color + ';">' + esc(cm.short) + '</div>' +
            '<div><strong style="color:#fff;font-size:13px;">' + esc(cm.label) + '</strong> <span class="mono" style="font-size:11px;color:var(--text-3);">(' + esc(c.id) + ')</span></div>' +
            (c.expired ? '<span class="tag err">已过期</span>' : '<span class="tag ok">epoch ' + esc(String(c.policyEpoch || 1)) + '</span>') +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
            '<select data-client-profile="' + cid + '">' +
              '<option value="power"' + (c.securityProfile === "power" ? " selected" : "") + '>power</option>' +
              '<option value="standard"' + (c.securityProfile === "standard" ? " selected" : "") + '>standard</option>' +
              '<option value="readonly"' + (c.securityProfile === "readonly" ? " selected" : "") + '>readonly</option>' +
            '</select>' +
            '<label style="font-size:12px;display:inline-flex;align-items:center;gap:4px;"><input type="checkbox" data-client-readonly="' + cid + '"' + (c.readOnlyMode ? " checked" : "") + '> 只读</label>' +
            '<label style="font-size:12px;display:inline-flex;align-items:center;gap:4px;"><input type="checkbox" data-client-pause="' + cid + '"' + (c.pauseWrites ? " checked" : "") + '> 423暂停写</label>' +
            '<label style="font-size:12px;display:inline-flex;align-items:center;gap:4px;"><input type="checkbox" data-client-noshell="' + cid + '"' + (c.disableShell ? " checked" : "") + '> 禁Shell</label>' +
            '<button class="primary" data-action="save-client-perm" data-val="' + cid + '">保存权限</button>' +
            '<button class="danger" data-action="delete-client" data-val="' + cid + '">删除</button>' +
          '</div>' +
        '</div>' +
        '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;">' + groupChips + '</div>' +
        '<div style="display:flex;gap:6px;align-items:center;">' +
          '<span class="row-desc" style="white-space:nowrap;">专属目录白名单:</span>' +
          '<input type="text" class="mono" style="flex:1;font-size:11.5px;" data-client-roots="' + cid + '" placeholder="留空继承全局 allowedRoots，填 none 禁止全部路径，多个绝对路径用逗号分隔" value="' + esc(rootsVal) + '">' +
        '</div>' +
      '</div>';
    }).join("");
  } catch {}
}

document.getElementById("refreshClientPermsBtn").onclick = () => refreshClientPermissions();
document.getElementById("refreshCpBtn").onclick = () => refreshCheckpoints();
document.getElementById("refreshMetricsBtn").onclick = () => refreshMetrics();
document.getElementById("refreshHealthBtn").onclick = () => refreshHealth();
document.getElementById("refreshTasksBtn").onclick = () => refreshLive();
document.getElementById("scanMcpBtn").onclick = async () => {
  const r = await apiPost("/api/mcp-hub/scan");
  const found = r.discovered || [];
  LAST_SCANNED_MCP = found;
  const box = document.getElementById("mcpHubList");
  if (!found.length) { toast("未扫描到本机 IDE MCP"); return; }
  box.innerHTML =
    '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;"><span class="row-desc">扫描结果（点击导入或返回已配置列表）</span><button data-action="mcp-back">返回已配置列表</button></div>' +
    found.map((d) =>
      '<div class="row" style="padding:6px 0;gap:6px;"><div style="min-width:0;flex:1;"><div class="row-label">' + esc(d.id) + ' <span class="tag off">' + esc(d.source) + '</span></div><div class="row-desc mono">' + esc(d.command + " " + (d.args || []).join(" ")) + '</div></div><button class="primary" data-action="mcp-import" data-val="' + encodeURIComponent(d.id) + '">导入</button></div>'
    ).join("");
  toast("发现 " + found.length + " 个 MCP 服务");
};
document.getElementById("resetToolGroupsBtn").onclick = () => savePolicy({ enabledToolGroups: [] });
document.getElementById("releaseAllLocksBtn").onclick = async () => {
  const r = await apiPost("/api/locks/release", {});
  toast("已释放 " + (r.released || 0) + " 个资源锁");
  await refreshLive();
};
document.getElementById("refreshBtn").onclick = () => refreshAll();
document.getElementById("langBtn").onclick = () => { LANG = LANG === "zh" ? "en" : "zh"; applyI18n(); };
document.getElementById("auditFilter").oninput = () => refreshAudit();
document.getElementById("auditOnlyErr").onchange = () => refreshAudit();

document.addEventListener("click", (e) => {
  const btn = e.target?.closest?.("[data-action]");
  if (!btn) return;
  const action = btn.getAttribute("data-action");
  const val = decodeURIComponent(btn.getAttribute("data-val") || "");
  if (action === "save-client-perm") {
    const cid = encodeURIComponent(val);
    const profEl = document.querySelector('select[data-client-profile="' + cid + '"]');
    const roEl = document.querySelector('input[data-client-readonly="' + cid + '"]');
    const pauseEl = document.querySelector('input[data-client-pause="' + cid + '"]');
    const noShellEl = document.querySelector('input[data-client-noshell="' + cid + '"]');
    const rootsEl = document.querySelector('input[data-client-roots="' + cid + '"]');
    const cardEl = document.querySelector('[data-client-card="' + cid + '"]');
    const origGroupsRaw = (cardEl?.getAttribute("data-orig-groups") || "").trim();
    const origCustomGroups = origGroupsRaw ? origGroupsRaw.split(",").filter(Boolean) : null;
    const groupEls = [...document.querySelectorAll('input[data-client-group="' + cid + '"]')];
    const enabledInGlobalEls = groupEls.filter((el) => el.getAttribute("data-global-enabled") !== "0");
    const disabledInGlobalSet = new Set(groupEls.filter((el) => el.getAttribute("data-global-enabled") === "0").map((el) => el.value));
    const checkedGroups = enabledInGlobalEls.filter((el) => el.checked).map((el) => el.value);
    const rootsText = (rootsEl?.value || "").trim();
    const rawRoots = rootsText.toLowerCase() === "none"
      ? []
      : (rootsText ? rootsText.split(",").map((x) => x.trim()).filter(Boolean) : null);
    const patch = {
      securityProfile: profEl?.value || "power",
      readOnlyMode: Boolean(roEl?.checked),
      pauseWrites: Boolean(pauseEl?.checked),
      disableShell: Boolean(noShellEl?.checked),
      allowedRoots: rawRoots
    };
    if (enabledInGlobalEls.length > 0) {
      const allGlobalAndChecked = enabledInGlobalEls.length === groupEls.length && checkedGroups.length >= groupEls.length;
      if (allGlobalAndChecked) {
        patch.enabledToolGroups = null;
      } else if (!origCustomGroups && checkedGroups.length >= enabledInGlobalEls.length) {
        // Inherited global and user did not uncheck any globally-enabled group: keep inheriting global
        patch.enabledToolGroups = null;
      } else {
        const preservedDisabled = origCustomGroups
          ? origCustomGroups.filter((g) => disabledInGlobalSet.has(g))
          : [];
        const merged = [...new Set([...checkedGroups, ...preservedDisabled])];
        patch.enabledToolGroups = merged.length === 0 ? ["none"] : merged;
      }
    }
    apiPost("/api/clients/permissions", {
      clientId: val,
      patch
    }).then((r) => {
      toast(r?.ok ? ("已更新客户端 " + val + " 权限") : (r?.error || "保存失败"));
      refreshClientPermissions();
      refreshLive();
    });
    return;
  }
  if (action === "delete-client") {
    if (!confirm("确定删除客户端通道 " + val + "？该专属 SecretPath 将立刻失效。")) return;
    apiPost("/api/clients/delete", { clientId: val }).then((r) => {
      toast(r?.ok ? ("已删除客户端通道 " + val) : (r?.error || "删除失败"));
      refreshClientPermissions();
      refreshLive();
    });
    return;
  }
  if (action === "mcp-back") {
    refreshMcpHub();
    return;
  }
  if (action === "remove-root") removeRoot(val);
  else if (action === "revoke-token") revokeOne(val);
  else if (action === "cancel-task") {
    if (!confirm("确定立即终止任务 " + val + " ？")) return;
    apiPost("/api/tasks/cancel", { id: val }).then((r) => { toast(r.ok ? "已终止任务" : (r.error || "终止失败")); refreshLive(); });
  } else if (action === "restore-cp") {
    if (!confirm("回滚检查点 " + val + "？")) return;
    apiPost("/api/checkpoints/restore", { id: val }).then((r) => { toast(r.ok ? ("已回滚 " + r.restoredCount + " 个文件") : (r.error || "回滚失败")); refreshAll(); });
  } else if (action === "release-lock") {
    apiPost("/api/locks/release", { slot: val }).then(() => { toast("已释放锁"); refreshLive(); });
  } else if (action === "mcp-import") {
    const item = LAST_SCANNED_MCP.find((x) => x.id === val);
    if (!item) return;
    const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
    cur[item.id] = { command: item.command, args: item.args || [], ...(item.cwd ? { cwd: item.cwd } : {}), mode: "catalog", enabled: true };
    savePolicy({ externalMcpServers: cur });
  } else if (action === "mcp-toggle") {
    const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
    if (!cur[val]) return;
    cur[val] = { ...cur[val], enabled: cur[val].enabled === false };
    savePolicy({ externalMcpServers: cur });
  } else if (action === "mcp-reconnect") {
    apiPost("/api/mcp-hub/reconnect", { server: val }).then((r) => { toast(r.ok ? ("已重连 " + val) : (r.error || "重连失败")); refreshAll(); });
  } else if (action === "mcp-remove") {
    const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
    delete cur[val];
    savePolicy({ externalMcpServers: cur });
  } else if (action === "mcp-preset") {
    const PRESETS = {
      "ast-grep": { command: "uvx", args: ["--from", "git+https://github.com/ast-grep/ast-grep-mcp", "ast-grep-server"], mode: "catalog", enabled: true },
      "serena": { command: "uvx", args: ["--from", "git+https://github.com/oraios/serena", "serena-mcp-server"], mode: "catalog", enabled: true },
      "context7": { command: "npx", args: ["-y", "@upstash/context7-mcp"], mode: "catalog", enabled: true }
    };
    const tpl = PRESETS[val];
    if (!tpl) return;
    const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
    cur[val] = tpl;
    savePolicy({ externalMcpServers: cur });
  }
});

document.addEventListener("change", (e) => {
  const profSel = e.target?.closest?.("select[data-client-profile]");
  if (profSel) {
    const cid = profSel.getAttribute("data-client-profile");
    const roEl = document.querySelector('input[data-client-readonly="' + cid + '"]');
    const noShellEl = document.querySelector('input[data-client-noshell="' + cid + '"]');
    if (profSel.value === "readonly") {
      if (roEl) roEl.checked = true;
      if (noShellEl) noShellEl.checked = true;
    } else if (profSel.value === "standard") {
      if (roEl) roEl.checked = false;
      if (noShellEl) noShellEl.checked = true;
    } else if (profSel.value === "power") {
      if (roEl) roEl.checked = false;
      if (noShellEl) noShellEl.checked = false;
    }
    return;
  }
  const inp = e.target?.closest?.('input[data-action="toggle-agent"]');
  if (inp) { toggleAgent(decodeURIComponent(inp.getAttribute("data-val") || ""), Boolean(inp.checked)); return; }
  const tg = e.target?.closest?.('input[data-action="toggle-tool-group"]');
  if (tg) {
    const allNames = Object.keys(STATE?.toolGroupsCatalog || {});
    if (!allNames.length) return;
    const checked = [...document.querySelectorAll('input[data-action="toggle-tool-group"]:checked')].map((el) => decodeURIComponent(el.getAttribute("data-val") || ""));
    const nextGroups = checked.length >= allNames.length ? [] : (checked.length === 0 ? ["none"] : checked);
    savePolicy({ enabledToolGroups: nextGroups });
  }
});

let _liveRefreshTimer = null;
let sseConnected = false;
function scheduleLiveRefresh() {
  if (_liveRefreshTimer) return;
  _liveRefreshTimer = setTimeout(() => {
    _liveRefreshTimer = null;
    refreshLive();
  }, 250);
}

function connectSse() {
  try {
    const es = new EventSource("/api/events");
    es.onopen = () => {
      sseConnected = true;
      document.getElementById("sseDot").className = "dot pulse";
      document.getElementById("sseLabel").textContent = "实时推送在线";
    };
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data || "{}");
        if (msg.type === "client_presence" && msg.event === "connect") {
          toast(clientMeta(msg.clientId).label + " 已接入控制");
        }
        if ((msg.type === "update_available" || msg.type === "update_state") && msg.update) {
          renderUpdateUi(msg.update);
        }
        if (msg.type !== "hello") scheduleLiveRefresh();
      } catch {}
    };
    es.onerror = () => {
      sseConnected = false;
      document.getElementById("sseDot").className = "dot warn";
      document.getElementById("sseLabel").textContent = "重连中...";
      fetch("/api/live", { headers: { "X-CSRF-Token": CSRF } })
        .then((r) => maybeReloadOnStaleCsrf(r.status))
        .catch(() => {});
    };
  } catch {}
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    refreshLive().catch(() => {});
    refreshAudit().catch(() => {});
  }
});

applyI18n();
refreshAll();
connectSse();
setInterval(() => {
  if (document.hidden || sseConnected) return;
  refreshLive().catch(() => {});
}, 2500);
setInterval(() => {
  if (document.hidden) return;
  refreshLive().catch(() => {});
}, 15000);
setInterval(() => {
  if (document.hidden) return;
  refreshAudit().catch(() => {});
}, 12000);
</script>
</body>
</html>`;
}

export function startAdminConsole({
  port,
  mcpPort,
  version,
  dataDir = os.tmpdir(),
  getConfig,
  updateConfig,
  rotateSecretPath,
  getOAuthStatus,
  rotatePin,
  revokeAllTokens,
  revokeToken,
  getAgents,
  setAgentEnabled,
  readAuditRecent,
  getMetrics = () => ({ totalEvents: 0, tools: [] }),
  validatePolicyPatch = () => ({ ok: true, errors: [], restartRequired: [] }),
  getCheckpoints = () => [],
  restoreCheckpoint = () => ({ ok: false }),
  getMcpHubStatus = () => [],
  scanMcpHub = () => [],
  reconnectMcpHub = async () => ({ ok: false }),
  toolGroupsCatalog = {},
  getClientsState = () => ({ clients: [], activeLocks: {} }),
  releaseLock = () => ({ released: 0 }),
  getClientPermissions = () => ({ clients: [], toolGroups: {}, allToolsCount: 0, globalDefaults: {} }),
  saveClientPermission = () => ({ ok: false, error: "Not configured" }),
  createClientPath = () => ({ ok: false, error: "Not configured" }),
  deleteClientPath = () => ({ ok: false, error: "Not configured" }),
  getLiveSnapshot = () => ({ ts: new Date().toISOString(), uptimeSec: 0, inFlight: [], recentActivity: [], clients: [], activeLocks: {}, tasks: [], runningTasksCount: 0 }),
  getHealthMatrix = () => ({ summary: {}, subsystems: [], groups: [] }),
  getTasksList = () => [],
  cancelTask = async () => ({ ok: false }),
  getUpdateStatus = () => ({ current: version, latest: null, updateAvailable: false, shouldPrompt: false }),
  checkUpdateNow = async () => getUpdateStatus(),
  snoozeUpdate = () => getUpdateStatus(),
  skipUpdate = () => getUpdateStatus(),
  simulateUpdate = () => getUpdateStatus(),
  runSelfUpdate = async () => ({ ok: false, error: "Self-update not configured" }),
  subscribeLive = null,
  tunnelModeOverride = "",
  maskSecretPath
}) {
  const csrfToken = crypto.randomBytes(24).toString("hex");
  const urlFile = path.join(dataDir, "current-public-url.txt");
  const autoOpenStampFile = path.join(dataDir, ".studio-auto-open.json");
  const sseClients = new Set();
  let lastUiHeartbeatMs = 0;
  let hasAutoOpenedOnce = false;
  let isListening = false;
  let unsubscribeLive = null;

  function wasRecentlyAutoOpenedAcrossRestarts(windowMs = 90000) {
    try {
      if (!fs.existsSync(autoOpenStampFile)) return false;
      const d = JSON.parse(fs.readFileSync(autoOpenStampFile, "utf8"));
      return Number.isFinite(d?.atMs) && (Date.now() - d.atMs) < windowMs;
    } catch { return false; }
  }
  function markAutoOpenedStamp() {
    try {
      fs.writeFileSync(autoOpenStampFile, JSON.stringify({ atMs: Date.now() }), "utf8");
    } catch {}
  }

  function isUiOpen() {
    return sseClients.size > 0 || (Date.now() - lastUiHeartbeatMs) < 15000;
  }

  function dropSseClient(res) {
    if (res && res._ssePing) {
      clearInterval(res._ssePing);
      res._ssePing = null;
    }
    sseClients.delete(res);
  }

  function broadcastSse(evt) {
    if (!sseClients.size) return;
    const payload = `data: ${JSON.stringify(evt)}\n\n`;
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed) {
        dropSseClient(res);
        continue;
      }
      try { res.write(payload); } catch { dropSseClient(res); }
    }
  }

  if (typeof subscribeLive === "function") {
    unsubscribeLive = subscribeLive((evt) => broadcastSse(evt));
  }

  function maybeAutoOpen(trigger, clientId = "") {
    if (!isListening) return;
    if (process.env.GEMINI_HUB_NO_AUTO_OPEN === "1" || process.env.NODE_ENV === "test") return;
    if (hasAutoOpenedOnce) return;
    const cfg = getConfig() || {};
    const mode = String(cfg.autoOpenStudio || "on-client").trim().toLowerCase();
    if (mode === "off") return;
    if (trigger === "start" && mode !== "on-start") return;
    if (trigger === "client" && mode !== "on-client") return;
    if (isUiOpen() || wasRecentlyAutoOpenedAcrossRestarts(90000)) {
      hasAutoOpenedOnce = true;
      return;
    }
    hasAutoOpenedOnce = true;
    markAutoOpenedStamp();
    const effectivePort = server.address()?.port || port;
    const winMode = String(cfg.studioWindowMode || "app").trim().toLowerCase();
    const out = openStudioWindow(effectivePort, winMode);
    if (out.ok) {
      console.log(`[admin-console] Auto-opened Mission Control (${out.method})`);
    }
  }

  function resolveEffectiveTunnelMode(cfg) {
    const ov = String(tunnelModeOverride || process.env.GEMINI_HUB_TUNNEL_MODE_OVERRIDE || "").trim().toLowerCase();
    if (ov) return ov;
    return String(cfg.tunnelMode || "").trim().toLowerCase() || (fs.existsSync(path.join(dataDir, "tunnel-config.yml")) ? "cloudflare-named" : "cloudflare-quick");
  }

  function computeEndpoints(cfg) {
    let baseOrigin = `http://127.0.0.1:${mcpPort}`;
    const effectiveTunnelMode = resolveEffectiveTunnelMode(cfg);
    const tunnelDisabled = effectiveTunnelMode === "none";
    if (!tunnelDisabled) {
      const domain = String(cfg.publicDomain || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
      const validDomain = domain && domain.toLowerCase() !== "mcp.example.com" ? domain : "";
      let urlOrigin = "";
      if (fs.existsSync(urlFile)) {
        try {
          const raw = fs.readFileSync(urlFile, "utf8").trim();
          if (raw) urlOrigin = new URL(raw).origin;
        } catch {}
      }
      if (effectiveTunnelMode === "cloudflare-named" && validDomain) {
        baseOrigin = `https://${validDomain}`;
      } else if (urlOrigin) {
        baseOrigin = urlOrigin;
      } else if (validDomain && effectiveTunnelMode !== "cloudflare-quick") {
        baseOrigin = `https://${validDomain}`;
      }
    }
    return {
      oauthUrl: `${baseOrigin}/mcp`,
      legacyMasked: `${baseOrigin}${maskSecretPath(cfg.secretPath)}`,
      legacyFull: `${baseOrigin}${cfg.secretPath || ""}`
    };
  }

  const server = http.createServer(async (req, res) => {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      writeJson(res, 403, { error: "Admin console accepts loopback connections only." });
      return;
    }
    for (const h of PROXY_HEADERS) {
      if (req.headers[h]) {
        writeJson(res, 403, { error: `Proxy header "${h}" rejected on local Admin Console.` });
        return;
      }
    }
    const effectivePort = server.address()?.port || port;
    if (!isLoopbackHost(req.headers.host, effectivePort)) {
      writeJson(res, 403, { error: "Invalid Host header for local Admin Console." });
      return;
    }

    let url;
    try {
      url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    } catch {
      writeJson(res, 400, { error: "Invalid request URL." });
      return;
    }

    if (url.pathname === "/" && req.method === "GET") {
      lastUiHeartbeatMs = Date.now();
      const cspNonce = crypto.randomBytes(16).toString("base64");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": `hub_admin_csrf=${csrfToken}; HttpOnly; SameSite=Strict; Path=/api/events`,
        "Content-Security-Policy": `default-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-${cspNonce}'; frame-ancestors 'none'`
      });
      res.end(renderConsoleHtml(csrfToken, cspNonce));
      return;
    }

    const reqOrigin = req.headers.origin;
    if (reqOrigin) {
      let originOk = false;
      try {
        const ou = new URL(String(reqOrigin));
        originOk = (ou.protocol === "http:" || ou.protocol === "https:") && isLoopbackHost(ou.host, effectivePort);
      } catch {}
      if (!originOk) {
        writeJson(res, 403, { error: "Cross-origin request blocked." });
        return;
      }
    }

    if (url.pathname === "/api/events" && req.method === "GET") {
      const secFetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
      if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
        writeJson(res, 403, { error: "Cross-site request blocked." });
        return;
      }
      const cookies = parseCookies(req.headers.cookie);
      const queryCsrf = url.searchParams.get("csrf");
      if (!safeEq(cookies.hub_admin_csrf, csrfToken) && !safeEq(queryCsrf, csrfToken)) {
        writeJson(res, 403, { error: "Invalid CSRF token." });
        return;
      }
      lastUiHeartbeatMs = Date.now();
      hasAutoOpenedOnce = true;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Connection": "keep-alive"
      });
      res.on("error", () => dropSseClient(res));
      res.write(`data: ${JSON.stringify({ type: "hello", ts: new Date().toISOString() })}\n\n`);
      sseClients.add(res);
      const ping = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          dropSseClient(res);
          return;
        }
        try {
          res.write(": ping\n\n");
          lastUiHeartbeatMs = Date.now();
        } catch {
          dropSseClient(res);
        }
      }, 15000);
      if (typeof ping.unref === "function") ping.unref();
      res._ssePing = ping;
      req.on("close", () => dropSseClient(res));
      res.on("close", () => dropSseClient(res));
      return;
    }

    const secFetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      writeJson(res, 403, { error: "Cross-site request blocked." });
      return;
    }
    if (!safeEq(req.headers["x-csrf-token"], csrfToken)) {
      writeJson(res, 403, { error: "Invalid CSRF token." });
      return;
    }

    try {
      if (url.pathname === "/api/live" && req.method === "GET") {
        lastUiHeartbeatMs = Date.now();
        writeJson(res, 200, getLiveSnapshot());
        return;
      }

      if (url.pathname === "/api/health-matrix" && req.method === "GET") {
        writeJson(res, 200, getHealthMatrix());
        return;
      }

      if (url.pathname === "/api/tasks" && req.method === "GET") {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 25));
        writeJson(res, 200, { tasks: getTasksList(limit) });
        return;
      }

      if (url.pathname === "/api/tasks/cancel" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (!body?.id) {
          writeJson(res, 400, { ok: false, error: "Missing task id" });
          return;
        }
        const out = await cancelTask(String(body.id));
        writeJson(res, out?.ok ? 200 : 400, out);
        return;
      }

      if (url.pathname === "/api/update" && req.method === "GET") {
        writeJson(res, 200, getUpdateStatus());
        return;
      }

      if (url.pathname === "/api/update/check" && req.method === "POST") {
        const out = await checkUpdateNow();
        writeJson(res, 200, out);
        return;
      }

      if (url.pathname === "/api/update/snooze" && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = snoozeUpdate(body?.hours ?? 24);
        writeJson(res, 200, out);
        return;
      }

      if (url.pathname === "/api/update/skip" && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = skipUpdate(body?.version || "");
        writeJson(res, 200, out);
        return;
      }

      if (url.pathname === "/api/update/simulate" && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = simulateUpdate(body?.version || "", body?.notes || "");
        writeJson(res, 200, out);
        return;
      }

      if (url.pathname === "/api/update/apply" && req.method === "POST") {
        const out = await runSelfUpdate();
        writeJson(res, out?.ok ? 200 : 400, out);
        return;
      }

      if (url.pathname === "/api/studio/popout" && req.method === "POST") {
        const body = await readJsonBody(req);
        const mode = String(body?.mode || getConfig()?.studioWindowMode || "app").toLowerCase();
        const out = openStudioWindow(effectivePort, mode);
        writeJson(res, out.ok ? 200 : 500, out);
        return;
      }

      if (url.pathname === "/api/state" && req.method === "GET") {
        lastUiHeartbeatMs = Date.now();
        const cfg = getConfig();
        writeJson(res, 200, {
          version,
          platform: process.platform,
          arch: process.arch,
          mcpPort,
          adminPort: effectivePort,
          dataDir,
          tunnelMode: resolveEffectiveTunnelMode(cfg),
          endpoints: computeEndpoints(cfg),
          oauth: getOAuthStatus(),
          policy: {
            readOnlyMode: Boolean(cfg.readOnlyMode),
            disableShell: Boolean(cfg.disableShell),
            securityProfile: ["power", "standard", "readonly"].includes(String(cfg.securityProfile || "").toLowerCase())
              ? String(cfg.securityProfile).toLowerCase()
              : "power",
            pauseWrites: Boolean(cfg.pauseWrites),
            secretShield: cfg.secretShield !== false,
            sensitivePathGuard: cfg.sensitivePathGuard !== false,
            authMode: ["legacy", "oauth2", "dual"].includes(String(cfg.authMode || "").trim().toLowerCase())
              ? String(cfg.authMode).trim().toLowerCase()
              : "legacy",
            allowAllPaths: Boolean(cfg.allowAllPaths),
            strictBuiltInPaths: Boolean(cfg.strictBuiltInPaths),
            allowBuiltInMcpScan: Boolean(cfg.allowBuiltInMcpScan),
            allowedRoots: Array.isArray(cfg.allowedRoots) ? cfg.allowedRoots : [],
            enabledToolGroups: Array.isArray(cfg.enabledToolGroups) ? cfg.enabledToolGroups : [],
            externalMcpServers: (cfg.externalMcpServers && typeof cfg.externalMcpServers === "object") ? cfg.externalMcpServers : {},
            autoOpenStudio: ["on-client", "on-start", "off"].includes(String(cfg.autoOpenStudio || "").toLowerCase())
              ? String(cfg.autoOpenStudio).toLowerCase()
              : "on-client",
            studioWindowMode: ["app", "browser"].includes(String(cfg.studioWindowMode || "").toLowerCase())
              ? String(cfg.studioWindowMode).toLowerCase()
              : "app"
          },
          toolGroupsCatalog,
          clientsState: getClientsState(),
          agents: getAgents()
        });
        return;
      }

      if (url.pathname === "/api/audit" && req.method === "GET") {
        const limit = Number(url.searchParams.get("limit")) || 80;
        const tool = url.searchParams.get("tool") || "";
        const onlyErrors = url.searchParams.get("onlyErrors") === "1";
        writeJson(res, 200, { entries: readAuditRecent({ limit, tool, onlyErrors }) });
        return;
      }

      if (url.pathname === "/api/metrics" && req.method === "GET") {
        writeJson(res, 200, getMetrics());
        return;
      }

      if (url.pathname === "/api/policy" && req.method === "POST") {
        const body = await readJsonBody(req);
        const allowedKeys = [
          "readOnlyMode", "disableShell", "secretShield", "sensitivePathGuard",
          "authMode", "allowAllPaths", "strictBuiltInPaths", "allowBuiltInMcpScan",
          "allowedRoots", "tunnelMode", "securityProfile",
          "pauseWrites", "externalMcpServers", "enabledToolGroups", "visionProxyUrl",
          "allowedOrigins", "autoOpenStudio", "studioWindowMode"
        ];
        const patch = {};
        const boolKeys = new Set(["readOnlyMode", "disableShell", "secretShield", "sensitivePathGuard", "allowAllPaths", "strictBuiltInPaths", "allowBuiltInMcpScan", "pauseWrites"]);
        for (const k of allowedKeys) {
          if (Object.prototype.hasOwnProperty.call(body, k)) {
            if (k === "authMode") {
              const am = String(body[k] ?? "").trim().toLowerCase();
              if (!["legacy", "oauth2", "dual"].includes(am)) {
                writeJson(res, 400, { ok: false, error: `Invalid authMode "${am}". Allowed: legacy, oauth2, dual.` });
                return;
              }
              patch[k] = am;
            } else if (k === "securityProfile") {
              const sp = String(body[k] ?? "").trim().toLowerCase();
              if (!["power", "standard", "readonly"].includes(sp)) {
                writeJson(res, 400, { ok: false, error: `Invalid securityProfile "${sp}". Allowed: power, standard, readonly.` });
                return;
              }
              patch[k] = sp;
            } else if (boolKeys.has(k)) {
              if (typeof body[k] !== "boolean") {
                writeJson(res, 400, { ok: false, error: `${k} must be a boolean.` });
                return;
              }
              patch[k] = body[k];
            } else if (k === "autoOpenStudio") {
              const m = String(body[k] ?? "").trim().toLowerCase();
              if (!["on-client", "on-start", "off"].includes(m)) {
                writeJson(res, 400, { ok: false, error: `Invalid autoOpenStudio "${m}". Allowed: on-client, on-start, off.` });
                return;
              }
              patch[k] = m;
            } else if (k === "studioWindowMode") {
              const w = String(body[k] ?? "").trim().toLowerCase();
              if (!["app", "browser"].includes(w)) {
                writeJson(res, 400, { ok: false, error: `Invalid studioWindowMode "${w}". Allowed: app, browser.` });
                return;
              }
              patch[k] = w;
            } else {
              patch[k] = body[k];
            }
          }
        }
        const validation = validatePolicyPatch(patch, getConfig());
        if (!validation.ok) {
          writeJson(res, 400, { ok: false, error: validation.errors.join("; "), errors: validation.errors });
          return;
        }
        const updated = updateConfig(patch);
        writeJson(res, 200, { ok: true, policy: patch, version, updatedKeys: Object.keys(patch), restartRequired: validation.restartRequired || [], allowedRoots: updated.allowedRoots });
        return;
      }

      if (url.pathname === "/api/agent-toggle" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (!body?.id) {
          writeJson(res, 400, { error: "Missing agent id" });
          return;
        }
        setAgentEnabled(String(body.id), Boolean(body.enabled));
        writeJson(res, 200, { ok: true, id: body.id, enabled: Boolean(body.enabled) });
        return;
      }

      if (url.pathname === "/api/secret-path/rotate" && req.method === "POST") {
        if (typeof rotateSecretPath !== "function") {
          writeJson(res, 501, { error: "rotateSecretPath not configured" });
          return;
        }
        const rotated = rotateSecretPath();
        writeJson(res, 200, { ok: true, masked: rotated.masked });
        return;
      }

      if (url.pathname === "/api/oauth/rotate-pin" && req.method === "POST") {
        const pin = rotatePin();
        writeJson(res, 200, { ok: true, pin });
        return;
      }

      if (url.pathname === "/api/oauth/revoke-all" && req.method === "POST") {
        const resRevoke = revokeAllTokens();
        writeJson(res, 200, { ok: true, ...resRevoke });
        return;
      }

      if (url.pathname === "/api/oauth/revoke" && req.method === "POST") {
        const body = await readJsonBody(req);
        const id = String(body?.id || "").trim();
        if (!id) {
          writeJson(res, 400, { ok: false, error: "Token id is required." });
          return;
        }
        const ok = revokeToken(id);
        writeJson(res, 200, { ok });
        return;
      }

      if (url.pathname === "/api/pick-folder" && req.method === "POST") {
        const picked = await pickNativeFolder();
        writeJson(res, 200, picked);
        return;
      }

      if (url.pathname === "/api/checkpoints" && req.method === "GET") {
        const limit = Number(url.searchParams.get("limit") || 20);
        writeJson(res, 200, { checkpoints: getCheckpoints(limit) });
        return;
      }

      if (url.pathname === "/api/checkpoints/restore" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (!body?.id) {
          writeJson(res, 400, { error: "Missing checkpoint id" });
          return;
        }
        try {
          const restored = restoreCheckpoint(String(body.id));
          writeJson(res, 200, restored);
        } catch (cpErr) {
          console.error("[admin-console] Checkpoint restore failed:", cpErr?.message || cpErr);
          writeJson(res, 400, { ok: false, error: "Checkpoint restore failed (invalid id or missing backup)" });
        }
        return;
      }

      if (url.pathname === "/api/mcp-hub" && req.method === "GET") {
        writeJson(res, 200, { servers: getMcpHubStatus() });
        return;
      }

      if (url.pathname === "/api/mcp-hub/scan" && req.method === "POST") {
        writeJson(res, 200, { discovered: scanMcpHub() });
        return;
      }

      if (url.pathname === "/api/mcp-hub/reconnect" && req.method === "POST") {
        const body = await readJsonBody(req);
        try {
          const out = await reconnectMcpHub(body?.server ? String(body.server) : undefined);
          writeJson(res, 200, { ok: true, ...out });
        } catch (err) {
          console.error("[admin-console] MCP Hub reconnect failed:", err?.message || err);
          writeJson(res, 400, { ok: false, error: "MCP Hub reconnect failed" });
        }
        return;
      }

      if (url.pathname === "/api/locks/release" && req.method === "POST") {
        const body = await readJsonBody(req);
        const out = releaseLock(body?.slot ? String(body.slot) : "");
        writeJson(res, 200, { ok: true, ...out });
        return;
      }

      if (url.pathname === "/api/clients/permissions" && req.method === "GET") {
        writeJson(res, 200, getClientPermissions());
        return;
      }

      if (url.pathname === "/api/clients/permissions" && req.method === "POST") {
        const body = await readJsonBody(req);
        const clientId = String(body?.clientId || "").trim();
        if (!clientId) {
          writeJson(res, 400, { ok: false, error: "Missing clientId" });
          return;
        }
        const out = saveClientPermission(clientId, body?.patch || body);
        writeJson(res, out?.ok ? 200 : 400, out);
        return;
      }

      if (url.pathname === "/api/clients/create" && req.method === "POST") {
        const body = await readJsonBody(req);
        const clientId = String(body?.clientId || "").trim();
        if (!clientId) {
          writeJson(res, 400, { ok: false, error: "Missing clientId" });
          return;
        }
        const out = createClientPath(clientId, body);
        writeJson(res, out?.ok ? 200 : 400, out);
        return;
      }

      if (url.pathname === "/api/clients/delete" && req.method === "POST") {
        const body = await readJsonBody(req);
        const clientId = String(body?.clientId || "").trim();
        if (!clientId) {
          writeJson(res, 400, { ok: false, error: "Missing clientId" });
          return;
        }
        const out = deleteClientPath(clientId);
        writeJson(res, out?.ok ? 200 : 400, out);
        return;
      }

      writeJson(res, 404, { error: "Not Found" });
    } catch (err) {
      if (err?.message === "Body too large") {
        writeJson(res, 413, { error: "Body too large" });
        return;
      }
      if (err instanceof SyntaxError) {
        writeJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      console.error("[admin-console] Request handler error:", err?.message || err);
      writeJson(res, 500, { error: "Internal server error" });
    }
  });

  server.on("error", (err) => {
    console.error(`[admin-console] Failed to listen on http://127.0.0.1:${port}: ${err?.message || err}`);
  });

  server.listen(port, "127.0.0.1", () => {
    isListening = true;
    const effectivePort = server.address()?.port || port;
    console.log(`[admin-console] Local-only Mission Control ready at http://127.0.0.1:${effectivePort} (never exposed to tunnel)`);
    setTimeout(() => maybeAutoOpen("start", "hub"), 800).unref();
  });

  return {
    server,
    get port() {
      return server.address()?.port || port;
    },
    csrfToken,
    notifyClientActivity: (clientId, event) => {
      if (event === "connect" || event === "tool_start") {
        maybeAutoOpen("client", clientId);
      }
    },
    notifyUpdateAvailable: () => {
      // Already broadcast via subscribeLive("update_available"); no duplicate SSE or forced popup
    },
    openWindow: (mode) => {
      const effectivePort = server.address()?.port || port;
      return openStudioWindow(effectivePort, mode || getConfig()?.studioWindowMode || "app");
    },
    close: () => {
      try { if (typeof unsubscribeLive === "function") unsubscribeLive(); } catch {}
      for (const r of [...sseClients]) {
        dropSseClient(r);
        try { r.end(); } catch {}
      }
      sseClients.clear();
      try { server.close(); } catch {}
    }
  };
}
