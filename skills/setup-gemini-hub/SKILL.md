---
name: setup-gemini-hub
description: Install, configure, and verify Gemini Local Master Hub v2.11.8 (Windows / macOS / Linux, 53 tools across 9 selectable groups) — turning Gemini Web/Desktop/Mobile (plus Meta Muse, Today, Manus Cue, Claude, ChatGPT & OpenAPI clients) into a full local PC dev & automation agent with native Windows UIA & macOS AXUIElement ask-gemini-mcp reverse bridge, Tailscale Funnel / Cloudflare Tunnel / ngrok, SecretPath or OAuth 2.1 + PIN auth, loopback Nonce-CSP Mission Control Console (:28791) with Permission Center, P95 metrics & Checkpoints, ~9ms persistent Win32 desktop worker, declarative pipelines, persistent UTF-8 terminals, multi-agent dispatch, external MCP aggregation, cua-driver 0.73.1+ GUI control, and offline OCR.
---

# Setup Gemini Local Master Hub

Use this skill when the user wants to install, configure, troubleshoot, or verify **Gemini Local Master Hub** (Windows / macOS / Linux) so that **Gemini Web / Desktop (Custom Apps)** or any MCP client can control their local computer and dispatch work to local CLI agents.

## Prerequisites to Check First

1. **Node.js 20+**: verify with `node -v`.
2. **Tunnel (pick one for remote HTTP MCP)**: [Tailscale](https://tailscale.com/) (`--tailscale` for free permanent `*.ts.net` HTTPS, zero domain required), `cloudflared` (`hub/bin/cloudflared.exe` or on `PATH`), or `ngrok` (`--ngrok`). Not required for `--stdio` or `--local`. You can also run `npx -y gemini-local-master-hub doctor` anytime for a 7-point health check.
3. **cua-driver 0.73.1+ (Windows GUI / CUA browser optional)**: on Windows, verify `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe --version` and `cua-driver doctor`. If missing or `< 0.71.0`, guide/install the standalone `cua-driver` release first (older `0.36.x` builds break Windows UIAutomation and lack `run_steps`; `0.73.1+` unlocks `browser_set_input_files`, `health_report`, literal typing and screenshot clipping). On macOS / Linux, core code, shell, DevTools browser, OAuth 2.1, Admin UI, and multi-agent dispatch work without `cua-driver`.

## Step-by-Step Installation

1. **Locate this plugin's `hub/` and `scripts/` directories** (relative to this `SKILL.md`: `../../hub` and `../../scripts`). If installing into a standalone folder (e.g. `D:\gemini-hub`), copy `hub/` and `scripts/` there first so runtime files stay outside the plugin cache.
2. **Run setup**:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup.ps1 -AllowedRoots @("D:\projects")
   ```
   - Never commit `hub/config.json`, `hub/tunnel-config.yml`, `hub/audit.jsonl`, `hub/audit.log`, or `hub/tasks/`.
   - Keep `allowAllPaths: false` unless the user explicitly requests full-disk access.
3. **Choose Which Local Agents Gemini May Dispatch Work To (REQUIRED — ask the user, never decide for them)**:
   - Every PC has a different set of AI agents, so the user decides. Run the scan first:
     ```powershell
     powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup.ps1 -ScanAgents
     ```
     It prints a table (and writes `hub/agents-detected.json`) of built-in agents: `agy` (Antigravity CLI), `gemini` (Gemini CLI), `claude` (Claude Code), `codex`, `cline`, `opencode`, `aider`, `dsh`, showing which are **installed**.
   - **Tell the user in plain language** which agents were found, what each is good at, and **ask which ones they want Gemini to be able to dispatch tasks to** (multi-select). Do not enable anything they did not pick.
   - Apply their choice:
     ```powershell
     powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup.ps1 -ScanAgents -EnableAgents claude,gemini
     ```
   - Per-agent tuning lives in `hub/config.json -> agents.<id>`: `defaultModel`, `timeoutSec`, `extraArgs` (e.g. `["--settings","{\"hooks\":{}}"]` to bypass local Claude hooks), `env`, `stripEnv`, `command`. Any other CLI can be added as a custom entry with `command` + `args` template (`{{prompt}}`, `{{model}}`, `{{cwd}}`).
   - Do a quick smoke test of each chosen agent from a terminal (e.g. `claude -p "Reply OK"`, `dsh headless "Reply OK"`); if one fails because of the user's own local config (hooks, permission presets, banned upstream account), explain the fix and let the user decide.
   - **Gemini CLI auth**: `geminiCliAuthMode` = `auto` (default: uses Google OAuth if `~/.gemini/oauth_creds.json` / `oauth-personal` exists, else `GEMINI_API_KEY`), `oauth`, or `api_key`. Set `geminiCliDefaultModel` (e.g. `gemini-3.5-flash-lite`) to avoid 404s from retired default models.
   - **Antigravity CLI** (`agy`): availability depends on the signed-in account/region; if `agy` reports `Eligibility check failed`, tell the user to sign `agy` in with an eligible account — it is not a hub bug.
4. **Configure Antigravity Models (Optional & Freely Changeable)**:
   - If the user has `agy.exe` installed, run `agy models` to list available Antigravity model IDs and **ask the user** which models they want for `agyStandardModel` (routine coding/edits/GUI automation) and `agyHeavyModel` (complex multi-file features/bug fixes) in `hub/config.json`.
   - Inform the user that leaving them blank uses their local `agy.exe` default model, and they can **change models at any time** either by editing `hub/config.json` or by specifying a model directly in chat (`model` parameter).
5. **Choose Permanent Tunnel & Auth Mode**:
   - **Zero-Domain Permanent HTTPS (Tailscale Funnel — recommended if user has no domain)**: run `scripts/setup.ps1 -TunnelMode tailscale-funnel` (or `node hub/run-all.mjs --tailscale` / `./scripts/start.sh --tailscale` on macOS/Linux) after `tailscale login`.
   - **Cloudflare Named Tunnel (if user owns a domain)**:
     ```powershell
     cloudflared tunnel login
     cloudflared tunnel create gemini-hub
     cloudflared tunnel route dns gemini-hub mcp.<user-domain>
     ```
     Copy `hub/tunnel-config.example.yml` → `hub/tunnel-config.yml`, fill in the tunnel UUID, credentials JSON path, and hostname, and set `publicDomain` in `hub/config.json`. Always keep `--protocol http2` in `run-all.mjs` for stability.
   - **Auth Modes (`legacy` / `oauth2` / `dual`) & Studio Admin Console (`http://127.0.0.1:28791`)**: Defaults to `authMode: "legacy"` (**Quick Direct URL `SecretPath`** — best for Gemini Web/Desktop with zero `.well-known` conflicts; rotate anytime with one click in Admin UI). Switch to `authMode: "oauth2"` (**OAuth 2.1 + One-Time PIN** on `/mcp`) for Claude/ChatGPT/high-security workflows, or `authMode: "dual"` to run SecretPath and OAuth 2.1 concurrently. OpenAPI 3.1 spec is exposed at `<authorizedBase>/openapi.json` (`<secretPath>/openapi.json` or `/mcp/openapi.json`). Manage everything visually at `http://127.0.0.1:28791` (or `scripts/start-ui.bat` / `./scripts/start.sh --open-ui`).
6. **CRITICAL — Start on the Real Interactive Desktop (`WinSta0\Default`)**:
   - **DO NOT** start `run-all.mjs` directly from a sandboxed agent shell (`exebox-*` isolated desktop), or `desktop_list_windows` will return `0 windows` and `desktop_get_desktop_state` will fail with `BitBlt failed (0x80070006)`.
   - Instead, register and start the interactive Windows Scheduled Task:
     ```powershell
     powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup.ps1 -RegisterTask
     ```
7. **Optional — Gemini CLI Auth**:
   - Preferred: let the user run `gemini` once interactively and sign in with Google (OAuth, free higher quota); the hub auto-detects it.
   - Alternative: API key mode — set `geminiCliApiKey` in `hub/config.json` (or User env `GEMINI_API_KEY`) and `geminiCliAuthMode: "api_key"`.
8. **Verify End-to-End**:
   ```powershell
   node .\scripts\verify.mjs
   ```
   Confirm:
   - `/health` returns `ok: true` and `version`
   - `tools/list` returns all 53 tools (including `run_pipeline`, `terminal_session`, `system_inspect`, `browser_ask_user`, `mcp_hub`, `run_script`, and `dispatch_agent` — unless trimmed via `enabledToolGroups`)
   - `desktop_list_windows` returns `> 0` visible windows
   - `desktop_ocr_find` returns detected lines and `(cx, cy)` coordinates
   - `dispatch_agent(list)` shows exactly the agents the user chose as `enabledAgents`
9. **Connect Gemini & Guide User to Enable "Always Allow"**:
   - Open **Gemini Web (`gemini.google.com`) or Gemini Desktop → Settings → Apps / Connected Apps (Custom apps) → Add Custom App**
   - Paste `https://<publicDomain><secretPath>` (or the URL printed in `hub/current-public-url.txt`) and save.
   - **Always-Allow Setup (MUST inform the user after install/upgrade)**:
     1. Tell the user to open **Gemini → Settings → Connected Apps / Custom apps**, click into **`Gemini Local Master Hub`**, and set its tool permissions to **Always allow** so Gemini won't keep popping up confirmation prompts on every tool call.
     2. Explicitly remind the user that **whenever the Hub is updated (e.g., tools added/changed and refreshed)**, Gemini may reset the app's permission state — they just need to go back into **Connected Apps** and re-enable **Always allow** once after updating.
   - **Mobile tip**: Conversations started on desktop/web continue to work with MCP inside the mobile Gemini App; to start a brand-new MCP conversation on mobile, open `gemini.google.com` in a mobile browser.
