# Changelog

All notable changes to **Gemini Local Master Hub** are documented in this file.

---

## [2.11.8] - 2026-12-24

### Windows Detached Self-Update (`EBUSY` Fix), macOS Native `Gemini.app` Send & Speed Overhaul, `newChat` Unblock & MCP Timeout Instructions (`114/114` Tests)
- **Windows Detached Global npm Self-Update (`hub/lib/self-update.mjs`, `hub/server.mjs`, `hub/run-all.mjs`, `hub/admin-console.mjs`, Issue #17)**:
  - Fixed `npm error code EBUSY (-4082)` when clicking **「立即更新」** from the `:28791` Admin Console on Windows global npm installs: moved npm execution out of `node_modules/gemini-local-master-hub` into `os.tmpdir()` via a self-cleaning detached PowerShell updater script, wired dedicated exit code `SELF_UPDATE_EXIT_CODE = 43` so `server.mjs` and `run-all.mjs` release all directory/file locks cleanly before `npm install -g` (with EBUSY retry backoff), automatically relaunches the updated Hub with original daemon args, records `self-update.log` / `self-update-status.json`, and updates Admin Console UI to poll until the new version comes back online. Also moved non-Windows `npm-global` self-update `cwd` to `os.tmpdir()`.
- **macOS Native `Gemini.app` Send Button Resolution & Accessibility Tree Speedup (`hub/gemini-macos-ax.js`, `hub/lib/gemini-desktop-adapter.mjs`, `hub/ask-gemini-mcp.mjs` `v0.3.1`, Issue #13)**:
  - Added official native Bundle ID `com.google.GeminiMacOS` to `KNOWN_BUNDLE_IDS`.
  - Replaced repeated full-window AX rescans (~11s each × 6 retries > 20s timeout) with lazy role-first attribute reading plus compact composer-container scoped scanning around the prompt box.
  - Added 4-tier Send resolution for unlabelled native `AXButton` controls (`AXButton "button"`): (1) explicit label / `AXIdentifier`, (2) pre/post-fill composer button diff (newly appeared/enabled), (3) rightmost composer-zone geometry heuristic, and (4) background `CGEventPostToPid` Return key fallback (no window activation / no focus stealing) with post-send verification (`input_cleared` / `stop_appeared`) to prevent duplicate sends.
  - Added configurable `ASK_GEMINI_MACOS_AX_TIMEOUT_MS` (default `25000ms` inspect / `45000ms` inject) and `ASK_GEMINI_MACOS_SEND_MODE` (`auto` / `ax_only` / `manual`), with structured button diagnostics on failure.
- **Unblocked `newChat: true` & Remote MCP Timeout Instructions (`hub/lib/gemini-desktop-adapter.mjs`, `hub/server.mjs`, PR #12 / Fixes #11 by `@zqy5618`)**:
  - Clicks **New chat** once before checking `state.generating` when `newChat: true` so an unrelated generating thread no longer blocks dispatching a fresh task; preserves busy-wait behavior when `newChat: false`.
  - Added `McpServer` `instructions` guiding MCP clients to prefer dedicated Hub tools / `run_pipeline` over `run_shell` and keep `wait_task` `maxWaitSec` within `10–15s` under heavy CPU load to avoid remote MCP / Tailscale Funnel `DEADLINE_EXCEEDED` timeouts.
- **Dependency & Container Updates (PR #14, PR #15)**: Updated `@modelcontextprotocol/sdk` to `1.32.3` and refreshed `Dockerfile` `node:22-alpine` base image digest; added 8 new regression tests (`tests/self-update.test.mjs`, `tests/ask-gemini-mcp.test.mjs`, `114/114` tests passing).

---

## [2.11.7] - 2026-12-23

### Native macOS `AXUIElement` Support for `ask-gemini-mcp` (`v0.3.0`) & Full CodeQL/Scorecard Security Closure (`106/106` Tests)
- **Pluggable Desktop Control Layer & Native macOS `AXUIElement` Adapter (`hub/lib/gemini-desktop-adapter.mjs`, `hub/gemini-macos-ax.js`, `hub/ask-gemini-mcp.mjs`, Issue #8)**:
  - Extracted the Gemini Desktop control layer (`locateWindow`, `inspectState`, `injectPrompt`, `close`) into `hub/lib/gemini-desktop-adapter.mjs` while keeping 100% of existing MCP tool schemas (`gemini_bridge_status`, `ask_gemini`, `get_gemini_task_result`), task IDs, async execution, lock lifecycle, and file receipt protocols intact.
  - Added native macOS support (`darwin-axuielement`) targeting `Gemini.app` via built-in `/usr/bin/osascript -l JavaScript` + `ApplicationServices` (`AXIsProcessTrusted`, bounded AX tree scan, multilingual control matching, UTF-8 `stdin` prompt delivery, `AXValue` + `AXPress` background invocation, zero Xcode CLT requirement), and added `gemini-macos-ax.js` to `hub/package.json` and `Dockerfile`.
- **CodeQL & Dependency Security Hardening (`hub/security-core.mjs`, `hub/server.mjs`, `hub/ask-gemini-mcp.mjs`, `hub/package-lock.json`, `tests/*.test.mjs`)**:
  - Eliminated polynomial ReDoS alerts in `BROWSER_CREDENTIAL_DIR_RE` and `sanitizeTaskId` (verified with 50k-char linear-time regression tests), replaced SHA-256 OAuth client-bucket hashing with cached `crypto.scryptSync`, upgraded transitive `hono` to `4.13.28` (`GHSA-fchq-xxfc-3c5m`, 0 vulnerabilities), and cleaned up test-suite CodeQL regex alerts (`106/106` tests passing).

---

## [2.11.6] - 2026-12-23

### Google OAuth Callback CSP Fix, Optional Windows MSAA Background Delegation & Receipt Path Normalization (`101/101` Tests)
- **Chrome OAuth `form-action` Callback Fix (`hub/oauth2.mjs`, PR #9 by `@adam-xuanmu`)**: For verified callbacks targeting `https://oauth-redirect.googleusercontent.com`, ends the POST form submission with an isolated `200` HTML relay (`<meta http-equiv="refresh">` + escaped manual fallback link, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, strict `Content-Security-Policy: default-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`) instead of a cross-origin 302, preventing Chrome CSP `form-action` blocks while preserving all PIN/CSRF/PKCE checks and 302 behavior for non-Google callbacks (`tests/google-callback.test.mjs`).
- **Windows Background Delegation & Receipt Reliability (`hub/ask-gemini-mcp.mjs`, `hub/gemini-action.ps1`, `scripts/new-gemini-background-shortcut.ps1`, PR #10 by `@adam-xuanmu`)**:
  - Normalized Windows receipt, detail report, task spec, and nudge paths to forward slashes (`/`) so models never drop backslash separators before hidden directories.
  - Added active approval-button detection (`isAwaitingApproval`) so waiting for user write confirmation pauses redundant nudge messages while ignoring disabled buttons from past turns.
  - Added opt-in `ASK_GEMINI_USE_MSAA=1` (Windows-only, backed by PowerShell 7 + MSAA `hub/gemini-action.ps1` with `[long]` HWND handling and Hyperlink/Button role compatibility) plus an optional `scripts/new-gemini-background-shortcut.ps1` helper (`--disable-features=CalculateNativeWinOcclusion`), keeping `cua-driver` as the default click path and syncing `hub/package.json` & `Dockerfile` packaging (`101/101` tests passing).

---

## [2.11.5] - 2026-12-21

### Permission Center Profile Transitions, Fail-Closed `createClientPath` Roots & `desktop_find_image` OS Guard (`98/98` Tests)
- **Per-Client `securityProfile` Transitions (`hub/server.mjs`)**: Fixed `saveClientPermission` to track both `wasReadonly` and `wasStandard` (with legacy profile inference) so upgrading `standard → power` cleanly resets `disableShell` to `false` (unless explicitly set), switching `power → standard` or `readonly → standard` applies `disableShell: true` by default (instead of leaving stale `false` or clearing `disableShell`), and staying within the same profile preserves explicit `disableShell` overrides; aligned `createClientPath` to honor explicit `opts.disableShell` on `standard` while defaulting to `true`.
- **Fail-Closed `createClientPath` `allowedRoots` Validation (`hub/server.mjs`)**: Aligned `createClientPath` with `saveClientPermission` so non-array values (other than `null`/`undefined`) and arrays containing empty, whitespace-only, or non-string entries are rejected with HTTP 400 (`{ ok: false }`) instead of silently falling back to global `allowAllPaths` / `allowedRoots`, while explicit `[]` continues to fail closed.
- **Cross-Platform Defense-in-Depth for `desktop_find_image` (`hub/tools/desktop-tools.mjs`)**: Added an upfront `if (!IS_WIN)` guard inside `desktop_find_image` matching `desktop_ocr_find` so direct `registerDesktopTools` invocations on macOS/Linux return a clear platform-capability error before resolving paths, capturing screenshots, or invoking PowerShell.
- **Regression Suite (`tests/permission-and-desktop-guards.test.mjs`)**: Added end-to-end Admin Console API tests covering all profile transitions, fail-closed `createClientPath` inputs, Admin Console `select[data-client-profile]` UI listener verification, and non-Windows `desktop_find_image` fast-fail (`98/98` tests passing).

---

## [2.11.4] - 2026-12-21

### Hotfix: Prevent Node 22.24+/24.x Windows Native Crash (`0xC0000409`) on Cyclic Symlink/Junction Copy (`96/96` Tests on Ubuntu + Windows)
- **Cyclic Symlink/Junction Copy Guard (`hub/local-tools.mjs`)**: Detected directory symlink/NTFS junction cycles pointing to self or an ancestor during `verifyDirectoryTreeSafe` and cleanly rejected `fs_manage(action="copy")` (and `EXDEV` cross-device `fs.cpSync` fallbacks) with a descriptive error before invoking Node.js's native C++ `fs.cpSync`, preventing an uncatchable `STATUS_STACK_BUFFER_OVERRUN` (`0xC0000409`) crash on Windows Node v22.24+ / v24.x while keeping same-device `move` and `delete` cycle-safe.
- **Cross-Platform CI Parity (`tests/v2113-audit-regression.test.mjs`)**: Replaced Windows-only sample paths with `path.join(os.tmpdir(), ...)` and verified all **96/96** tests pass on both Linux (`ubuntu-latest`) and Windows (Node 22 & Node 24).

---

## [2.11.3] - 2026-12-21

### Deep Adversarial Audit Closure: DevTools Tab Ownership, Relative-Symlink Move Guard, Win32 Exact Window Matching, Deep Sensitive Guards & Fail-Closed Client Roots (`96/96` Tests)
- **Chrome DevTools Multi-Client Isolation (`hub/devtools-bridge.mjs`)**:
  - Scoped legacy `pageIdx` handling strictly to `select_page` / `close_page` (eliminating pagination `pageIdx` collisions in `list_network_requests`, `list_console_messages`, and `get_css_styles`), validated non-negative integer `pageId` values, and enforced bound-tab resolution + cleanup on `close_page` without explicit `pageId`.
  - Prevented phantom tab ownership locking under default `--no-page-id-routing` mode by stripping/ignoring `pageId` on page-scoped tools when routing is inactive, and bypassed active-tab pre-switch refusals when `pageIdRouting=true` receives an explicit valid unowned `pageId`.
- **Filesystem Sandbox, Sensitive Path Guard & Per-Client Isolation (`hub/local-tools.mjs`, `hub/server.mjs`, `hub/tools/agent-task-tools.mjs`, `hub/tools/system-tools.mjs`, `hub/admin-console.mjs`, `hub/lib/openapi-bridge.mjs`)**:
  - Hardened `fs_manage(move/copy/delete)` with root symlink/Junction traversal, cycle tracking (`visitedDirs`), and post-destination target resolution (`verifySymlinkPostDestination`) so moving a relative symlink to a shallower directory can never escape `allowedRoots` or `SensitivePathGuard`.
  - Upgraded `local_memory`, `canClientAccessSharedMemory()`, `project_bootstrap`, and `read_conversation_transcript` to enforce full symlink & Windows 8.3 short-path canonicalization (`resolvePathWithSecurity`) even under `allowAllPaths: true`, and gated `project_bootstrap` / `_sharedMemorySync` by `local_memory` tool-group & `allowedRoots` permissions.
  - Enforced fail-closed semantics for explicit `clientPaths.<id>.allowedRoots: []` (denying all paths instead of falling back to global roots) while keeping Admin Console blank input mapped to `null` (inherit global) and supporting `none` for explicit deny-all; added `strictBuiltInPaths` and `allowBuiltInMcpScan` to `/api/state`, `/api/policy`, `validatePolicyPatch`, and `hub/config.example.json`; sandboxed `manage_process(safe_cleanup)` script paths via `resolvePathSafe`.
- **Win32 Desktop, Vision, Worker Stability, `ask-gemini-mcp` v0.2.4 & Packaging (`hub/tools/desktop-tools.mjs`, `hub/win32-desktop.ps1`, `hub/ask-gemini-mcp.mjs`, `Dockerfile`)**:
  - Added Win32 `list-windows` no-screenshot fallback for `desktop_get_window_state(include_screenshot=false)` with strict `window_id` exact matching (no `windows[0]` fallback when target window is closed) and cross-PID child-window lookup matching `ResolveHwnd`.
  - Blocked live-screen clicking when static `imagePath` is passed to `desktop_ocr_find` and `vision_inspect`, returning an explicit `clickSkippedReason`; fixed single-element PowerShell array unwrapping in `win32-desktop.ps1` and malformed/null-id worker frame fast-fail in `server.mjs`.
  - Hardened `ask-gemini-mcp` (`v0.2.4`) `isDirAllowedByHubConfig` to fail closed on `allowedRoots: []`, included all 3 `.ps1` helpers in `Dockerfile`, normalized repository EOLs per `.gitattributes`, and added comprehensive regression tests (`tests/v2113-audit-regression.test.mjs`, `96/96` passing).

---

## [2.11.2] - 2026-12-19

### Cross-Agent Deep Audit & Performance Hardening: Persistent Win32 Worker, Sensitive Delete/Symlink Guards, DevTools Tab Isolation & 86/86 Tests
- **Security & Sandbox Hardening (`hub/security-core.mjs`, `hub/local-tools.mjs`, `hub/server.mjs`, `hub/tools/system-tools.mjs`, `hub/admin-console.mjs`, `hub/oauth2.mjs`)**:
  - Closed 3 `fs_manage(delete)` & `checkContainsSensitivePath` gaps: recursive descendant `resolvePathSafe` + nested symlink checks on directory deletes (both trash and permanent), explicit browser credential/profile directory guards (`Chrome/Edge/Brave/Chromium/Vivaldi User Data`, `Firefox Profiles`), and `fs.realpathSync` resolution in `checkContainsSensitivePath` to defeat Junction/symlink bypasses.
  - Balanced built-in home-dir isolation (`hasRestrictedClientRoots`): enforced `allowedRoots` for OAuth 2.1 clients, named `clientPaths` sub-clients, `mcp_hub(action="scan")` (opt-in `allowBuiltInMcpScan`), and optional `strictBuiltInPaths: true` while keeping owner main-entry `local_memory`, conversation recall, and skill reading ergonomic.
  - Fixed Secret Shield false positives on template variables (e.g. `/mcp-$secretHex`) and restored clean `scripts/setup.ps1`; upgraded Admin Console CSP to per-request cryptographic nonces (zero inline `onclick` / `unsafe-inline` scripts), strict `Origin` + `HttpOnly; SameSite=Strict` CSRF cookie, strict `/api/policy` validation, and accurate global `enabledToolGroups` inheritance rendering; wired `GET /oauth/authorize` to emit `oauth_authorize_page` desktop notifications.
- **Win32 Desktop Performance & Coordinate Accuracy (`hub/win32-desktop.ps1`, `hub/tools/desktop-tools.mjs`, `hub/server.mjs`)**:
  - Added persistent NDJSON Win32 desktop worker (`-Action worker`, warm latency ~9ms vs ~1.4s one-shot) with serialized queue and automatic fallback.
  - Fixed Win32 fallback coordinate scaling after 1:1 OCR/template/vision captures (resets desktop scale to `1:1` to eliminate 1.5× double-scaling), added per-window scale tracking for `desktop_get_window_state`, and preserved Space (`" "`) keys in `desktop_hotkey`.
- **Browser DevTools, Terminal, Vision, OpenAPI, Pipeline & `ask-gemini-mcp` Reliability (`hub/devtools-bridge.mjs`, `hub/lib/terminal-sessions.mjs`, `hub/lib/vision.mjs`, `hub/tools/pipeline-tools.mjs`, `hub/ask-gemini-mcp.mjs`, `scripts/verify.mjs`)**:
  - Hardened `devtools-bridge.mjs`: auto-binds initial default tab ownership on first page-scoped call, detects legacy `chrome-devtools-mcp < 1.0` to avoid `--no-page-id-routing` crashes (plus `pageIdx` compatibility), and bumps `connectGeneration` in `closeDevtoolsBridge()`.
  - Fixed `read_file` & `read_conversation_transcript` `maxOutputChars` default (`32000`) and accurate truncated line headers (`next startLine=`) so pagination never drops lines; fixed `terminal_session` pagination redaction boundary & `list` `unreadChars` (`pendingRedacted.length`); normalized array `message.content` in `vision_inspect` fallback gateways; fixed `/openapi.json` non-loopback `https://` default + `ngrok.dev` + `oauthAllowedPublicHosts`; fixed `summarizeToolHandoff` field names (`projectDir`, `workspaceDir`, `destPath`), `uncaughtException` `taskProcesses` cleanup, `ask-gemini-mcp` host normalization (`0.0.0.0`/`::`/`::1`) & `core` tool-group health check, and `npm pack` `README.md`/`LICENSE` packaging.

---

## [2.11.1] - 2026-12-19

### Deep Multi-Pass Zero-Bug Hardening: Sandbox Guards, `ask-gemini-mcp` v0.2.3, Win32 Multi-Monitor & Permission Center UI (`68/68` Tests)
- **Sandbox, Path Guard & Per-Client Isolation (`hub/security-core.mjs`, `hub/local-tools.mjs`, `hub/lib/system-inspect.mjs`, `hub/tools/agent-task-tools.mjs`, `hub/server.mjs`)**:
  - Propagated `isSensitivePath` across `batch_search`, `project_diagnostics` (including `node_syntax`), `project_bootstrap`, and `system_inspect(dir_size)`; hardened `git_inspect` and `git_action` (`add -A` & `commit -a`) with `realpathSync` repo containment, OS-aware case folding, and dirty sensitive-file blocking.
  - Enforced per-client `allowedRoots` containment and symlink guards across `list_antigravity_conversations`, `read_conversation_transcript`, `dispatch_agent(list_skills | read_skill)`, and dynamic default workspace/`cwd`; fixed `saveClientPermission` preserving `disableShell`, rejecting relative `allowedRoots`, and storing `["none"]` fail-closed when 0 tool groups are checked.
  - Refined `assertSafeRegex` to allow small bounded quantifiers (such as IPv4/IPv6 patterns and `[+]` character classes) while continuing to block catastrophic nested/overlapping backtracking.
- **`ask-gemini-mcp` v0.2.3 Reliability & Portability (`hub/ask-gemini-mcp.mjs`, `Dockerfile`)**:
  - Resolved symlinked global npm bin entrypoints via `fs.realpathSync`; drained in-flight async RPC responses before exiting on `stdio` EOF; aligned `GEMINI_HUB_DATA_DIR` and auto-fell back receipt storage to `<workspace>/.gemini-hub-receipts` when outside `allowedRoots`; bounded total MCP wall-clock budget under 170s; returned exit code `1` on failed CLI `--result`; included `ask-gemini-mcp.mjs` in `Dockerfile`.
- **Desktop Win32 Fallback, Cross-Platform Vision, Bridges & Mission Control UI (`hub/win32-desktop.ps1`, `hub/tools/desktop-tools.mjs`, `hub/lib/vision.mjs`, `hub/devtools-bridge.mjs`, `hub/cua-bridge.mjs`, `hub/mcp-hub.mjs`, `hub/oauth2.mjs`, `hub/admin-console.mjs`, `hub/run-all.mjs`)**:
  - Upgraded Win32 desktop fallback with `VirtualScreen` multi-monitor capture, unique capture filenames, inline MCP image blocks, DPI/multi-monitor coordinate mapping, `desktop_drag` fallback, `tmp_captures` screenshot access for OCR/vision/template-match, and automatic 24h stale capture pruning (`pruneHubStorage`).
  - Fixed JPEG `0xFF` fill-byte header parsing and added Linux/macOS Pillow/`sips` crop & resize in `vision.mjs`; added handshake timeouts & auto-recovery in `cua-bridge` and `devtools-bridge`; added `ngrok` host support in OAuth 2.1 and `bearerAuth` declaration for `dual`/`requireBearerHeader` in OpenAPI 3.1; added Antigravity 2.x `~/.gemini/config/mcp_config.json` discovery & `ask-gemini-mcp` recursion guard in `mcp_hub`; bound Windows/Linux sleep-prevention helpers to parent daemon PID; and rendered the visual **Permission Center** card in Mission Control.
  - Synced `setup.ps1`, `setup.sh`, `start.sh`, `verify.mjs`, and `.gitattributes` LF line-ending rules.

---

## [2.11.0] - 2026-12-17

### Reverse Delegation MCP Bridge (`ask-gemini-mcp`) & Companion Antigravity Plugin Ecosystem
- **Built-in Reverse Delegation Bridge (`hub/ask-gemini-mcp.mjs`, npm bin `ask-gemini-mcp`)**:
  - Allows Antigravity (or any local MCP stdio client) to offload heavy, high-token codebase exploration, audits, bulk refactoring, test loops, and media generation to local **Gemini Desktop** connected to this Hub — using background Windows UIA injection (zero focus stealing) and a compact file-receipt protocol (`ask_gemini_<taskId>.done.md`).
  - Exposes 3 MCP tools (`gemini_bridge_status`, `ask_gemini`, `get_gemini_task_result` with `waitSec` 0–120s polling + cancellation), atomic process lock with detached grace period, 7-day auto receipt cleanup (`pruneOldReceipts`), 150s default timeout to stay under Antigravity's 180s host limit, and CLI flags (`--status`, `--ask`, `--result <id> [--wait N]`).
  - Added automated regression tests (`tests/ask-gemini-mcp.test.mjs`).
- **Companion Antigravity Plugin Suite**:
  - Published 3 standalone Antigravity plugins designed to pair with this Hub: **[agy-ask-gemini](https://github.com/441777523/agy-ask-gemini)** (reverse delegation skill + MCP), **[agy-quota-guard](https://github.com/441777523/agy-quota-guard)** (zero-cost PreInvocation quota guard hook), and **[agy-memory](https://github.com/441777523/agy-memory)** (lightweight cross-session memory synced with `MEMORY.handoff.md`).

---

## [2.10.2] - 2026-12-17

### Full-Codebase Audit Hardening: Security Guards, OAuth2 CSP, Graceful Shutdown & 28 Fixes (`53/53` Tests)
- **Desktop Notification & Path Guard Hardening (`hub/lib/storage-memory.mjs`, `hub/security-core.mjs`, `hub/local-tools.mjs`)**:
  - Switched Windows `notifyDesktop()` to pass title/message via child environment variables (`HUB_NOTIFY_TITLE` / `HUB_NOTIFY_MSG`) to eliminate PowerShell ASCII/Unicode curly-quote injection, and added `--` separators for POSIX `osascript`/`notify-send`.
  - Hardened `resolvePathWithSecurity` with post-resolve mixed-slash UNC & `\\?\` checks and bounded recursive symlink inspection (up to 16 hops); added `checkContainsSensitivePath` parent-directory protection for `fs_manage(copy/move/delete)`; wired sensitive-path filtering into `find_files`, `grep_search`, and `project_bootstrap`.
  - Expanded browser credential detection to cover SQLite WAL/SHM/journal sidecars, `Login Data For Account`, and macOS/Linux Chrome & Firefox profiles; extended Secret Shield to match line-numbered/grep-prefixed outputs and SendGrid (`SG.`) keys; hardened `assertSafeRegex` (nested quantifiers & overlapping alternations) and `globToRegex` (consecutive `*` collapse).
  - Fixed `Buffer.allocUnsafe` short-read leak in `createAuditLogger.readRecent` and `readTailLinesSafe`, and `USER_HOME` empty fallback (`os.homedir()`).
- **OAuth 2.1, Auth & Policy Enforcement (`hub/oauth2.mjs`, `hub/server.mjs`, `hub/tools/*`)**:
  - Updated `/oauth/authorize` CSP `form-action` to `'self' <approved-redirect-origin>` so Chromium/Safari allow cross-origin 302 callbacks; hardened `isTrustedPublicHost` and stripped duplicate schemes from `publicDomain`.
  - Prevented `resolveAuthorizedClient` from falling through to `legacy:secretPath` when a matched `clientPaths` entry fails Bearer auth; removed dead `AUTH_FAIL_GLOBAL_MAX` counter and wired per-IP rate limiting to `/oauth/authorize` and `/oauth/token` failures.
  - Fixed `tool-groups.mjs` fail-open on typo/invalid group names and Admin Console unchecking the last group; added missing path keys (`destination_root`, `output_dir`, `dir`, `launch_path`, `screenshot_out_file`) to `browser_cua`, `desktop_window_control`, and `desktop_run_steps`; enforced `readOnlyMode`/`pauseWrites` on disk-writing `browser_devtools` actions and `disableShell` on `replay_trajectory`/`start_recording`; validated default `cwd` in `terminal_session(start)` and `manage_process(start_detached)`.
- **Graceful Shutdown, Admin Console & Runtime Reliability (`hub/admin-console.mjs`, `hub/run-all.mjs`, `hub/devtools-bridge.mjs`, `hub/mcp-hub.mjs`, `hub/winrt-ocr.ps1`, `scripts/setup.ps1`)**:
  - Made `terminalSessions.closeAll()`, `mcpHub.closeAll()`, `closeCuaBridge()`, and `closeDevtoolsBridge()` return Promises so `SIGINT`/`SIGTERM` cleanly awaits subprocess termination; guarded delayed PID kill in `mcp-hub.mjs` against reused PIDs and deduplicated colliding `mcp_ext_*` direct tool names.
  - Fixed Mission Control UI for `authMode: "dual"`, SSE `error` handling & `ping` cleanup on `close()`, `#quickPauseBtn` reading live SSE state, and `updReleaseLink` URL validation.
  - Fixed `run-all.mjs` fail-open public tunnel launch on `"tunnelMode": "local"`/unknown modes, `wakeLockChild` `exit` tracking, `openBrowserUrl` error handling, and daemon lock fail-closed contention.
  - Fixed `devtools-bridge.mjs` dead `--isolated` retry branch and `list_pages` multi-client tab-isolation poisoning; fixed `run_pipeline` multi-task `wait_task` missing-ID detection; fixed `saveClientPermission` `standard` profile `disableShell`, `tools/call` thrown-error audit/telemetry, `expandAgentArgs` placeholder corruption, `git_action(add)` `extraArgs`, `edit_file` idempotency conflict, `httpServer.requestTimeout` (620s), `applyIndentationShift`, `winrt-ocr.ps1` `Windows.Globalization.Language` fallback load, `doctor.mjs` null-config crash, `system-inspect.mjs` `.cmd` exit codes, and `setup.ps1` UTF-8/Unicode launcher encoding + `npm ci` exit check.

---

## [2.10.1] - 2026-12-16

### Per-Client Permission Center, `authMode: "dual"` Preservation & Full `mcp_hub` Circuit Reset
- **Per-Client Permission Center (`hub/server.mjs`, `hub/admin-console.mjs`)**: Added fine-grained per-client `allowedRoots` and `enabledTools` isolation with `GET/POST /api/clients/permissions` management endpoints in the local Mission Control console.
- **Preserve `authMode: "dual"` in Mission Control (`hub/admin-console.mjs`)**: Fixed `/api/state` and `/api/policy` so `authMode: "dual"` is accurately reported and preserved instead of being overwritten as `"legacy"` when saving policy changes.
- **Full `mcp_hub` Reconnect Circuit Reset (`hub/mcp-hub.mjs`)**: Full `reconnect` (without a specific `server` name) now resets tripped `crashes` / `circuitUntil` circuit-breaker states and actively reconnects `direct`-mode servers.

---

## [2.10.0] - 2026-12-13

### Mission Control Desktop Console, Auto-Popup, Dual-Source Update Checker & 15 Hardening Fixes
- **Redesigned Mission Control UI (`hub/admin-console.mjs`, `hub/server.mjs`)**: Linear/Raycast-style fixed-sidebar desktop console at `http://127.0.0.1:28791` (loopback-only) with 4 views: **Mission Control** (SSE live in-flight execution radar, multi-client presence & resource-lock cards, `caller → target` async task dispatch pipeline with 1-click cancel), **Health & Tools** (10-subsystem diagnostics + 9-group 53-tool load matrix), **Security & Access**, and **Audit & Metrics** (client-attributed redacted audit log + P95 latency table).
- **Once-Per-Session Frameless Auto-Popup & Dual-Source Update Checker (`hub/admin-console.mjs`, `hub/server.mjs`)**: Automatically opens a single frameless Edge/Chrome App window on first client connect (`autoOpenStudio: "on-client" | "on-start" | "off"`, `studioWindowMode: "app" | "browser"`, with 90s cross-restart debounce); checks GitHub Releases + npm registry fallback every 2 hours, showing a non-intrusive dismissible top banner and user-triggered Check / Apply / Skip update dialog (Windows `npm.cmd` safe via `resolveWindowsSpawn`).
- **15 Security, Reliability & Pipeline Fixes (`hub/server.mjs`, `hub/admin-console.mjs`, `hub/security-core.mjs`, `hub/local-tools.mjs`, `hub/devtools-bridge.mjs`, `hub/tools/agent-task-tools.mjs`, `hub/tools/pipeline-tools.mjs`)**:
  - Fixed `createMcpServer` `null.includes` `TypeError` when global `enabledToolGroups` defaults to all while a client specifies subset groups (`A1`).
  - Preserved signal-termination failure status (`code === null, signal !== null`) in `local-tools.mjs` and `runManagedSyncProcess` so killed checks fail and trigger `batch_edit(rollbackOnFail)` (`A10`).
  - Updated `run_pipeline` to halt under `stopOnError` on failed/timeout/cancelled/orphaned tasks, all-missing batch waits, and `browser_ask_user` `handoffRequired: true` (`A4`).
  - Enforced `idempotencyKey` payload-hash conflict detection (`isError: true, conflict: true`) in `createFileReceiptLedger` and `write_file` (`A5`).
  - Required non-empty build artifacts (`settle.exists && settle.fileCount > 0`) before marking `cocos_build` as `done` (`A11`).
  - Unified agent-enabled checks across `dispatch_antigravity`, `dispatch_gemini_cli`, and `dispatch_agent` (`A15`).
  - Aborted `browser_devtools` calls safely when re-selecting a client's bound `pageId` fails (`A16`).
  - Applied `redactSecrets` to live telemetry summaries (`summarizeLiveArgs`) and `_sharedMemorySync` handoffs, skipping handoff injection for read-only clients (`A2`/`G3`).
  - Fixed `cancelLiveTask` to reject non-running tasks and invoke `activeTaskCancels` callbacks safely (`G2`); emitted `task_update` SSE on natural task completion (`G4`); enforced HTTP 400 fail-closed validation for invalid `securityProfile` in `/api/policy` (`G5`); added automatic CSRF reload on Hub restart (`G6`); and deduplicated SSE broadcasts with 250ms client debounce (`G7`).

---

## [2.0.9] - 2026-12-11

### Encoding Safety, Sidecar Guards, Deep/YAML Secret Redaction & Execution Reliability
- **Non-UTF-8 Edit Protection (`hub/local-tools.mjs`)**: `editFileSafe` and `batchEditSafe` now validate file encoding via `detectFileEncoding` + fatal UTF-8 decoding before modifying files, refusing to silently corrupt GBK, UTF-16, or binary files into `U+FFFD`.
- **Sensitive File Sidecar Guard & Fail-Closed Security Profiles (`hub/security-core.mjs`)**: `checkSensitivePath` now blocks same-prefix sidecars (`.tmp-*`, `.bak`, `~`) of single-file `blockedPaths` across all read/search entrypoints; misspelled or unknown non-empty `securityProfile` values now fail closed to `readonly` instead of falling back to `power`.
- **Deep-Nested & Unquoted YAML Secret Redaction (`hub/security-core.mjs`)**: `redactDeep` no longer bypasses secret redaction beyond `maxDepth` (depth 9+ objects are safely redacted instead of returned raw), and `SECRET_RULES` now redacts unquoted YAML credentials (`password: ...`, `api_key: ...`, `token: ...`, `secret: ...`).
- **Execution Cleanup Confirmation, Atomic Config Writes & Terminal Pagination (`hub/server.mjs`, `hub/tools/agent-task-tools.mjs`, `hub/lib/terminal-sessions.mjs`)**: Sync command timeout results now explicitly return `cleanupConfirmed: true|false`; `updateConfigLive` writes via unique per-call temp files to avoid concurrent `.tmp` collisions; `cancel_task` refreshes `loadTask(taskId)` on every poll iteration; `terminal_session` `sliceUnread` paginates unread output sequentially (`hasMoreUnread`, `remainingChars`) without advancing past unread head content; optional `authMode: "dual"` supports OAuth 2.1 alongside legacy routes. Expanded CI test suite to **31 test suites**.

---

## [2.0.8] - 2026-12-11

### Security Hardening, Stability, Cross-Platform & Live-Audit Fixes
- **Monotonic Multi-Client Policy & Path/SSRF Guards (`hub/security-core.mjs`, `hub/server.mjs`, `hub/tools/desktop-tools.mjs`, `hub/tools/browser-tools.mjs`)**: Per-client `policyOverrides` can now only tighten global `securityProfile` (`readonly < standard < power`) and `enabledToolGroups` (set intersection); added `desktop_run_steps` to `ALWAYS_SHELL_TOOLS` / `STANDARD_BLOCKED_SHELL`, blocked `mcp_hub(search)` in `readonly` / `pauseWrites`, blocked `browser_devtools(reconnect/select_page)` & `browser_cua(motion_policy)` in read-only/paused modes, enforced loopback-only `browserUrl` (SSRF guard), and added `validateToolPathArgs` path validation to `desktop_window_control`.
- **OAuth2 Revocation & Approval Hardening (`hub/oauth2.mjs`, `hub/admin-console.mjs`)**: `revokeTokenByHash` now rejects empty input and purges all superseded grace-window tokens sharing the same `refreshHash`; `POST /oauth/authorize` enforces `client_id`, adds `X-Frame-Options: DENY` + `CSP: frame-ancestors 'none'` on 403/429 responses, and bounds `state.tokens`.
- **Crash Prevention & Concurrency Safety (`hub/lib/terminal-sessions.mjs`, `hub/tools/system-tools.mjs`, `hub/mcp-hub.mjs`, `hub/devtools-bridge.mjs`, `hub/server.mjs`)**: Attached `child.stdin.on("error")` and removed Windows timer-jitter stall in `terminal_session`; guarded POSIX `manage_process(start_detached)` spawn errors and `ports` filtering; added `try/catch` around HTTP `new URL(...)`; added 25s connect timeout + `syncConfig()` cleanup in `mcp-hub`; added serialized queue + reconnect generation guard + `onclose` binding reset in `devtools-bridge`.
- **Toolchain, Skills, Bootstrap & Cross-Platform Fixes (`hub/lib/system-inspect.mjs`, `hub/tools/agent-task-tools.mjs`, `hub/local-tools.mjs`, `hub/lib/storage-memory.mjs`, `hub/lib/vision.mjs`, `hub/tools/pipeline-tools.mjs`, `hub/lib/openapi-bridge.mjs`, `hub/run-all.mjs`, `hub/doctor.mjs`)**: Fixed Windows `.cmd` `#< CLIXML` version pollution in `system_inspect(toolchains)`; added `id`/`source` disambiguation in `dispatch_agent(list_skills/read_skill)`; fixed `projectBootstrapSafe` `localMemorySafe` import and added 1st-level `subPackageJsons` discovery; rotated `audit.jsonl` with unique atomic `.tmp` files and UTF-16LE `-EncodedCommand` Windows `notifyDesktop`; added pure-Node PNG/JPEG dimension & MIME parsing in `vision.mjs`, POSIX `detached: true` process-group killing, `run_pipeline` `AbortSignal` support, OpenAPI `securitySchemes` + IPv6 CORS + `DELETE` method, live config reload in `run-all.mjs`, and `doctor` path checks. Expanded CI test suite to **30 test suites**.

---

## [2.0.7] - 2026-12-11

### Security Policy, Verification Semantics & Search Precision
- **Close `securityProfile="standard"` Shell Execution Bypass (`hub/security-core.mjs`)**: `standard` profile now blocks `run_checks`, `batch_edit(verify)`, `project_diagnostics`, `cocos_build`, `mcp_hub(SPAWNING_MCP_HUB_ACTIONS)` (including `search`), and `wait_task(sendInput)` while keeping allowlisted `git_action` available.
- **Path-Guarded `restore_checkpoint` & Handoff Tracking (`hub/lib/storage-memory.mjs`, `hub/tools/system-tools.mjs`, `hub/server.mjs`)**: Both MCP `fs_manage(restore_checkpoint)` and Admin Console checkpoint restore now validate every target path through `resolvePathSafe` before restoring, and `summarizeToolHandoff` records `restore_checkpoint` events in `MEMORY.handoff.md`.
- **Fail `batch_edit` When `verify` Fails Even With `rollbackOnFail=false` (`hub/server.mjs`)**: Returns `ok: false`, `verifyPassed: false`, `editsApplied: true`, `rolledBack: false`, and `isError: true` (halting pipelines) while still recording `checkpointId` for undo; rollback responses also report `unrestoredFiles` and `partialRollback`.
- **Strict Line-Range Validation for `read_file` & `batch_read` (`hub/server.mjs`, `hub/local-tools.mjs`)**: Rejects inverted ranges (`endLine < startLine`) and out-of-bounds `startLine > totalLines` with clear errors, while preserving normal clamping when `endLine > totalLines`, empty-file `startLine=1` reads, and `read_file` open-ended `startLine` pagination (`endLine` defaults to `startLine + 249`).
- **Exact `N+1` Truncation & Windows Backslash Glob Normalization (`hub/local-tools.mjs`)**: Pure-Node `find_files` and `grep_search` only set `truncated: true` when a `(maxResults + 1)`-th match actually exists (matching `ripgrep`); Windows relative globs like `lib\exec-utils.mjs` now normalize `\` to `/` across `find_files`, `grep_search`, and `ripgrep`.
- **Allow Default Read-Only `dispatch_agent({})` & Hygiene (`hub/security-core.mjs`, `hub/server.mjs`, `hub/lib/openapi-bridge.mjs`)**: Policy checks and handoff logging match `action === "run"` strictly so omitting `action` (default `"list"`) is no longer blocked or logged as a mutation; synced OpenAPI fallback version and tool-count comment. Expanded CI test suite to **29 test suites**.

---

## [2.0.6] - 2026-12-11

### Data Integrity, Rollback Safety & Pipeline Hardening
- **Fail-Closed Edit Backups & SHA-256 Integrity Verification (`hub/lib/exec-utils.mjs`, `hub/local-tools.mjs`, `hub/lib/storage-memory.mjs`)**: `saveEditBackup` now embeds `sha256` in `.bak.json` and throws on backup write failure (cleaning partial artifacts so edits abort safely without modifying target files); `batchEditSafe` creates all backups up front before writing any file; `readAndVerifyEditBackup` strictly validates byte length and SHA-256 integrity across `restore_backup`, `restore_checkpoint`, and `batch_edit(rollbackOnFail)` (rejecting tampered or hash-less backups).
- **Atomic Pre-Validated `batch_edit` Rollback (`hub/server.mjs`)**: Two-phase rollback verifies every target file still exists on disk, matches `sha256After` (preventing silent clobbering of concurrent edits or recreating files deleted during `verify`), and has valid backups before restoring any file.
- **`run_pipeline` Unresolved Reference Guard & Scoped Batch Detection (`hub/tools/pipeline-tools.mjs`)**: Fails fast with clear error messages on unresolved `{{steps.*}}` references before invoking downstream tools (preserving non-`steps` literals like `{{userName}}`), tracks `invokedSteps` separately from `executedSteps`, scopes `allBatchResultsFailed` strictly to Hub batch tools (`batch_read`/`batch_search`/`batch_outline`), and guarantees validation error payloads stay valid JSON within `maxOutputChars`.
- **Accurate `grep_search`, `code_outline` & `toolchains` Reporting (`hub/local-tools.mjs`, `hub/lib/system-inspect.mjs`)**: `grepSearchSafe` enforces `maxResults` even inside `contextLines` windows; `codeOutlineSafe` sets `truncated: true` accurately when hitting `maxItems`; `system_inspect(toolchains)` supports single & multi-word browser queries (`chrome firefox`) without short-token false positives and reports both `browsersInstalledCount` (matched) and `browsersTotalInstalledCount`. Expanded CI suite to **28 test suites**.

---

## [2.0.5] - 2026-12-10

### Bug Fixes & Performance Improvements (Live Windows Dot Audit)
- **Reject Numeric & Duplicate Step Aliases in `run_pipeline` (`hub/tools/pipeline-tools.mjs`)**: Up-front validation now rejects purely numeric `id`s (like `"0"`, which previously shadowed index `0` and caused subsequent `{{steps.0...}}` references to read the wrong file) as well as duplicate or invalid aliases.
- **Stop `run_pipeline` When All `batch_*` Sub-Items Fail (`hub/tools/pipeline-tools.mjs`)**: Semantic failure detection now catches batch responses (`batch_read`, `batch_outline`, `batch_search`) whose non-empty `results` array has every item with `ok === false`, halting immediately under `stopOnError: true`.
- **Fair Water-Filling Output Budget in `run_pipeline` (`hub/tools/pipeline-tools.mjs`)**: Eliminated premature average-dividing truncation when total output easily fits inside `maxOutputChars`, and switched over-budget trimming to max-min fair water-filling so short steps donate unused quota to longer steps.
- **Normalized Path Deduplication in `system_inspect(file_stat)` (`hub/lib/system-inspect.mjs`)**: Normalizes and deduplicates resolved paths (case-insensitively on Windows) before applying the 30-file cap so `package.json` and `PACKAGE.JSON` are never hashed or counted twice.
- **Dedicated Fast `listening_ports` & `scheduled_tasks` Actions (`hub/lib/system-inspect.mjs`, `hub/tools/system-tools.mjs`)**: Split ports and scheduled tasks into standalone read-only `system_inspect` actions (keeping `services_and_tasks` for compatibility) to avoid enumerating Windows Scheduled Tasks when only checking ports.
- **Clear CLI vs Browser Counts in `system_inspect(toolchains)` (`hub/lib/system-inspect.mjs`)**: Added `cliInstalledCount` and `browsersInstalledCount` alongside backward-compatible `installedCount`. Expanded CI test suite to **27 test suites**.

---

## [2.0.4] - 2026-12-10

### Bug Fixes & Release Hygiene (v2.0.3 Cloud Linux Audit)
- **Atomic Read-Only (`0444`) File Restore & Rollback (`hub/lib/exec-utils.mjs`, `hub/local-tools.mjs`, `hub/lib/storage-memory.mjs`, `hub/server.mjs`)**: Added `atomicWriteFilePreserveMode` and switched `fs_manage(action="restore_backup")` (plus `batch_edit` and `restore_checkpoint` rollback paths) from direct overwrite / `copyFileSync` to atomic temp-file + `preserveFileMode` + `renameSync` (with Windows read-only attribute handling), eliminating `EACCES` when restoring `0444` files.
- **Strict `run_pipeline` `maxOutputChars` Enforcement (`hub/tools/pipeline-tools.mjs`)**: Removed the fixed `200`-char per-step and `1000`-char `finalOutput` floors; dynamically fits serialized JSON output within `maxOutputChars` (gracefully compacting JSON / trimming step outputs with `outputTruncated: true` when needed) so 15-step `returnAllSteps` pipelines never blow past the caller's budget.
- **Explicit `run_pipeline` Media Truncation Reporting (`hub/tools/pipeline-tools.mjs`)**: When total non-text/image blocks exceed the 8-block attachment cap, returns `attachedMediaCount`, `totalMediaCount`, `droppedMediaCount`, `mediaTruncated: true`, and `mediaLimit: 8` instead of silently dropping extra images.
- **Manifest Version Parity (`plugin.json` + CI Guard)**: Synced `plugin.json` to `2.0.4` and added an automated CI regression test asserting version parity across `hub/package.json`, `hub/package-lock.json`, `server.json`, and `plugin.json` (**26 test suites**).

---

## [2.0.3] - 2026-12-10

### Bug Fixes & Data Safety (v2.0.2 Cloud Linux Audit)
- **Preserve POSIX Executable Permissions Across All Edits & Restores (`hub/lib/exec-utils.mjs`, `hub/local-tools.mjs`, `hub/lib/storage-memory.mjs`, `hub/server.mjs`)**: `saveEditBackup` now records `originalMode`, and `edit_file`, `batch_edit`, `batch_edit(rollbackOnFail)`, `restore_backup`, and `restore_checkpoint` all apply `preserveFileMode` before atomic rename so scripts (e.g. `0755`) never silently degrade to `0644` on Linux/macOS.
- **Honor CLI `--local` / `--tunnel=*` Overrides in Studio (`hub/run-all.mjs`, `hub/server.mjs`, `hub/admin-console.mjs`)**: `run-all.mjs` forwards explicit CLI tunnel overrides via `GEMINI_HUB_TUNNEL_MODE_OVERRIDE`; Studio `/api/state` and `computeEndpoints` now reflect `tunnelMode: "none"` and `http://127.0.0.1:<port>` instead of stale config or old public URLs.
- **Pass Through Non-Text / Image Blocks in `run_pipeline` (`hub/tools/pipeline-tools.mjs`)**: Pure-image and multimodal step outputs (e.g. screenshots) are preserved in the returned MCP `content` array (latest step by default, or all steps when `returnAllSteps=true`) with `attachedMediaCount` and non-empty `finalOutput` summaries.
- **Strict `batch_outline` Character Quota (`hub/local-tools.mjs`)**: Removed the fixed 80-char per-file floor and accounted for truncation suffix length inside each file's fair quota so `usedChars <= maxTotalChars` always holds.
- **Safe Trash Retention Based on Deletion Time (`hub/local-tools.mjs`, `hub/lib/storage-memory.mjs`)**: `fs_manage(action="delete")` refreshes moved trash timestamps with `utimesSync`, and `pruneHubStorage` parses the deletion epoch prefix (`${Date.now()}_...`) instead of relying on the original file's `mtime`, preventing recently deleted older files from being purged early. Expanded CI test suite to **25 test suites**.

---

## [2.0.2] - 2026-12-10

### Bug Fixes & Hardening (Cloud Linux QA + CodeQL)
- **`run_pipeline` Semantic Error Enforcement (`hub/server.mjs`, `hub/tools/pipeline-tools.mjs`)**: `run_checks` now returns `isError: true` when `allPassed === false`, and `run_pipeline` also checks structured step payloads for `ok === false || allPassed === false` so `stopOnError: true` reliably halts subsequent steps (such as `write_file`).
- **Executable Permissions on POSIX Shell Scripts (`scripts/setup.sh`, `scripts/start.sh`)**: Updated Git file modes from `100644` to `100755` so fresh Linux/macOS clones can invoke `./scripts/setup.sh` and `./scripts/start.sh` directly without exit code `126`.
- **`terminal_session` Explicit Wait Outcome (`hub/lib/terminal-sessions.mjs`, `hub/tools/terminal-tools.mjs`)**: Added `matched`, `timedOut`, and `waitReason` (`matched` / `timeout` / `idle` / `exited`); returns `ok: false` + `isError: true` when `expectRegex` times out, while prioritizing a regex match even if the process exits immediately after emitting it.
- **Studio Localhost Fallback When Tunnel Disabled (`hub/admin-console.mjs`)**: `computeEndpoints` now respects `tunnelMode === "none"` and displays `http://127.0.0.1:<port>` instead of stale `current-public-url.txt` or `publicDomain`.
- **Strict `batch_read` Character Budget (`hub/local-tools.mjs`)**: Reserves space for truncation notices inside each item's fair quota so `totalReturnedChars` never exceeds `maxTotalChars`.
- **Clean `run-all.mjs --stdio` Exit Code (`hub/run-all.mjs`)**: Removed the unsettled top-level `await new Promise(() => {})` so closing stdin exits cleanly with code `0` instead of Node exit code `13`.
- **CodeQL Security Polish**: Eliminated polynomial ReDoS in `normPathForCompare` & `looksLikeRegexPattern`, enforced explicit `shell: false`, isolated `execPowershellAsync`, and removed `cmd.exe` / `/bin/sh` wrappers across diagnostics, vision, OCR, and Windows spawn helpers. Expanded automated CI test suite to **24 test suites**.

---

## [2.0.1] - 2026-12-10

### Documentation, Packaging & Community Sync
- **Plain-Language Gemini-First Docs & Full CN/EN Alignment**: Refreshed `README.md`, `README_EN.md`, `llms.txt`, `SECURITY.md`, and `skills/setup-gemini-hub/SKILL.md` so Gemini Web/Desktop/Mobile stays front and center while highlighting out-of-the-box multi-cloud compatibility (Meta Muse, Today, Manus Cue, Claude, ChatGPT, Open WebUI).
- **Updated `v2.0.0` Architecture Diagrams**: Upgraded `assets/architecture.svg` and `assets/architecture_en.svg` to reflect all 53 tools across 9 groups, OpenAPI 3.1, declarative pipelines, persistent UTF-8 terminals, P95 Studio Console, and hardened Windows path guards.
- **Official QQ Community Group & npm README Sync**: Added QQ community group `1103202551` across Chinese & English docs, and synced the updated README onto npm (`2.0.1`).

---

## [2.0.0] - 2026-12-10

### Highlights — Universal Multi-Cloud-AI Local Master Hub (53 Tools / 9 Tool Groups)
Built to connect **every major cloud AI product** — **Gemini (Web / Desktop / Mobile)**, **Meta Muse**, **Today**, **Manus Cue**, **Claude**, **ChatGPT (Developer Mode / Custom GPT Actions)**, **Open WebUI**, **Dify**, and any **Streamable HTTP MCP / OpenAPI 3.1 / stdio** client — to one shared, hardened local machine hub without collisions.

### Added
- **Universal Multi-Client Virtual Routes (`clientPaths`) + Anti-Collision Locks + Cross-Client Shared Memory Sync**:
  - Give each cloud AI (`gemini`, `muse`, `today`, `cue`, etc.) its own isolated endpoint, `clientId`, optional `bearerToken`, independent policy (`readOnlyMode`, `disableShell`, `securityProfile`, `pauseWrites`), and per-client `enabledToolGroups` trimming.
  - `createClientResourceLocker` prevents concurrent desktop/browser takeovers across clients; **DevTools Per-Client Tab Isolation** (`clientPageBindings`) automatically restores each client's bound Chrome tab on switch; `createSharedMemorySync` tracks cross-client `MEMORY.handoff.md` deltas (filtering temp-dir noise and embedding `_sharedMemorySync` cleanly inside JSON responses).
- **Built-in OpenAPI 3.1 Facade + Explicit CORS Whitelist (`hub/lib/openapi-bridge.mjs`)**:
  - Exposes `GET <authorizedBase>/openapi.json?groups=core,git&maxOps=30` and `POST <authorizedBase>/rest/<toolName>` reusing full auth, security policies (`423 Locked`), resource locks, Secret Shield, and audit logging — enabling non-MCP platforms (ChatGPT Custom GPT Actions, Open WebUI, Dify, Coze) out of the box.
  - Optional explicit `allowedOrigins` CORS whitelist (rejects `*` wildcards and unauthorized `OPTIONS` preflights with `403`).
- **Declarative Multi-Step Pipeline (`run_pipeline`, Tool #51, `hub/tools/pipeline-tools.mjs`)**:
  - Safe Code Mode without `vm` or `eval`: execute 1–15 chained Hub tool calls in one remote round-trip with `{{steps.<idOrIdx>.text}}` / `{{steps.<idOrIdx>.json.path}}` interpolation, prototype-pollution (`hasOwnProperty` + `__proto__`) guard, recursion guard, and exact `completedSteps` / `executedSteps` / `failedSteps` reporting.
- **Pure-Node Persistent Interactive Terminal (`terminal_session`, Tool #52, `hub/lib/terminal-sessions.mjs`)**:
  - Persistent `powershell`, `bash` (auto-detects Git Bash on Windows), `python` (UTF-8), and `node` REPL sessions across turns without native `node-pty` compilation.
  - Windows PowerShell 5.1 uses a UTF-8 Base64-framed stdin loop + dot-sourced scriptblock (`*>&1`) with `-InputFormat Text -OutputFormat Text` — preserving local & global session variables, Chinese/emoji I/O, `Write-Error`, cmdlet errors, `Write-Host`, and native `stderr` with **zero CP936 mojibake and zero `#< CLIXML` noise**.
  - Supports `expectRegex` / `idleReadyMs`, 8-session cap, 600s idle reaper, 256 KB ring buffer, Secret Shield redaction, process-tree cleanup, and policy gating (`pauseWrites`, `readonly`, `disableShell`, `standard`).
- **Human-in-the-Loop Browser Handoff (`browser_ask_user`, Tool #53, `hub/tools/browser-tools.mjs`)**:
  - Triggers a local OS desktop notification asking the owner to complete login, 2FA, or CAPTCHA manually in the open tab without ever attempting to bypass security checks.
- **Zero-Shell System & Hardware Inspector (`system_inspect`, Tool #50, `hub/lib/system-inspect.mjs`)**:
  - 7 read-only actions (`disk_space` with MB/human display for small drives, `dir_size`, `file_stat`, `toolchains` with `<hubDir>/bin/cloudflared` detection & stderr/exit-code parsing, `processes`, `services_and_tasks`, `machine_overview`).
- **9 Selectable Tool Groups (`enabledToolGroups`, `hub/tools/tool-groups.mjs`)**:
  - Trim exposed tools by group (`core`, `git`, `exec`, `agents`, `memory`, `desktop`, `browser`, `cocos`, `mcp_hub`) globally or per client to save 60%+ context tokens and satisfy platform tool-count caps.
- **Gateway Observability, Spellcheck, Safe Hot-Reload & Admin Console Presets**:
  - Per-tool **Calls / Errors / Error Rate / Avg / P95 / Max latency** metrics (`GET /api/metrics` + Admin Console P95 card).
  - Levenshtein **"Did you mean?"** unknown-tool suggestions across MCP and REST endpoints.
  - `validatePolicyPatch` blocks unsafe/unauthenticated `secretPath` or wildcard `*` CORS reloads and surfaces `restartRequired` keys.
  - Admin Console 1-click `+ ast-grep`, `+ serena`, `+ context7` external MCP presets; `mcp_hub` process-tree cleanup and `GEMINI_HUB_DEPTH >= 1` self-recursion guard.
- **Modular 23-File Architecture (`hub/lib/` + `hub/tools/`) & Shared CUA Socket Attach**:
  - Split `server.mjs` and `local-tools.mjs` into clean domain modules under `hub/lib/` and `hub/tools/`.
  - `cua-bridge.mjs` auto-detects and attaches to a running `cua-driver` shared socket (`\\.\pipe\cua-driver`).

### Security & Bug Fixes
- **Windows Path Canonicalization Hardening (`hub/security-core.mjs`)**: Blocked Windows extended-length/device prefixes (`\\?\`, `\\.\`), NTFS Alternate Data Streams (`::$DATA`), and expanded 8.3 short filenames via `fs.realpathSync.native` inside `SensitivePathGuard`.
- **Browser & Desktop Policy / Path Guard Hardening (`hub/security-core.mjs`, `hub/tools/browser-tools.mjs`)**: Added `take_heapsnapshot`, `screencast_start/stop`, `performance_start/stop_trace`, `set_logpoints`, `move_cursor`, `zoom`, and `page` to mutating policy sets; enforced `resolvePathSafe` across all `browser_devtools` and `browser_cua` file-path arguments.
- **Multi-Text-Block Overwrite Fix (`hub/cua-bridge.mjs`, `hub/devtools-bridge.mjs`, `hub/server.mjs`)**: Collapsed multi-block text tool responses into a single text block so cloud clients that only render the last text block never drop UIA trees or summaries.
- **Reliability & Parity Fixes**: Fixed `batch_edit(rollbackOnFail=true)` checking `res.verify.ok`; fixed missing `ctx` destructures (`cocosProjectLocks`, `loadTask`, `TMP_CAPTURES_DIR`, `resolveCmdShimTarget`) and missing `resolveBinary` in `hub/run-all.mjs`; enforced global auth rate-limit ceiling; bounded OAuth CSRF/code maps; made `editFileSafe` atomic; added OOM/binary guards to `batch_read` & `code_outline`; unified line-count parity (`file_stat` === `read_file` === `batch_read` === `code_outline`); deduplicated `manage_process(list_ports)` with `localAddress`; fixed `batch_search` non-git `diff_stat`, `grep_search` `matchCount` with `contextLines`, default `_backup*`/`trash`/`audit.log` excludes, cross-platform `curl` in `vision.mjs`, and checkpoint-protected `edit_backups` pruning. Expanded CI suite to **23 automated tests**.

---

## [1.8.1] - 2026-12-10

### Added
- **First-Run Diagnostics (`doctor` CLI, `hub/doctor.mjs`)**: `gemini-local-master-hub doctor` (and `npm run doctor`) verifies Node.js version, `config.json` policy/auth state, local `/health` and Admin Console `:28791`, `tailscale`/`cloudflared`/`ngrok` availability, Chrome CDP `9222`, and enabled agents.
- **One-Command Agent Rule Installer (`install-rule` CLI)**: `gemini-local-master-hub install-rule --agent antigravity|claude|cursor --mention <AppName>` idempotently writes/updates workspace or global hub usage rules (`--lang zh|en`, `--dry-run`).
- **ngrok Tunnel Support (`--ngrok` / `--tunnel=ngrok`)**: Supports `ngrok http` with optional `cfg.ngrokDomain` and probes `127.0.0.1:4040/api/tunnels` to record the active HTTPS endpoint.
- **Cross-Platform Desktop Notification Helper (`notifyDesktop`)**: Rate-limited OS notifications (`PowerShell` balloon / `osascript` / `notify-send`, opt-out via `GEMINI_HUB_NO_NOTIFY=1`).

---

## [1.8.0] - 2026-12-10

### Added
- **External `stdio` MCP Aggregator (`mcp_hub`, `hub/mcp-hub.mjs`)**: Aggregates third-party local `stdio` MCP servers (`scan` IDE configs, `list_servers`, `search`, `call`, `reconnect`) with `catalog` / `direct` exposure modes, 600s idle reaper, 3-crash circuit breaker, sensitive env stripping, and Secret Shield output redaction (48 KB cap).
- **Optimistic `expectedSha256` Lock, `rollbackOnFail` & Batch Checkpoints**: `edit_file` & `batch_edit` support `expectedSha256` conflict detection; `batch_edit` supports `rollbackOnFail: true` when `verify` fails; all edits record atomic checkpoints (`fs_manage` `list_checkpoints` / `restore_checkpoint` + Admin Console `/api/checkpoints`).
- **3-Tier Security Profiles (`power` / `standard` / `readonly`) & Emergency `pauseWrites` (`423 Locked`)**: `standard` allows code edits and `run_checks` while blocking arbitrary `run_shell`/`run_script`/`dispatch_*`; `pauseWrites` immediately halts all remote mutations/executions.
- **Framework-Aware Log Compaction (`compactLogSafe`)**: Detects `pytest`, `node --test`, `tsc`, `go test`, `cargo`, and `vitest`/`jest` output patterns.
- **Cross-Platform Offline OCR & SSE `notifications/progress` Keepalive**: `desktop_ocr_find(imagePath=...)` runs Apple Vision (`darwin`) or `tesseract` (`linux`) offline; `wait_task` emits `notifications/progress` heartbeats when `progressToken` is provided.
- **Automated CI Test Suite (`tests/hub.test.mjs`, `.github/workflows/ci.yml`)**: Runs `node --check` and `node --test` across Ubuntu and Windows.

---

## [1.7.2] - 2026-12-10

### Fixed
- **Task Reconciliation Cache Race (`hub/server.mjs`)**: `loadTask` & `reconcileTaskIfDead` now re-read the disk task record before marking a non-owned `running` task as `orphaned`, preventing an observing hub instance from overwriting a completed `done` record.
- **Atomic Batch Edit Rollback (`hub/local-tools.mjs`)**: `batchEditSafe` now writes via a same-directory temporary file + `fs.renameSync` and registers the file in `writtenBackups` before committing, ensuring a failed mid-write never leaves a truncated file behind.
- **Restart-Safe Write Deduplication (`hub/security-core.mjs`)**: `createFileReceiptLedger` now hydrates recent receipts within the dedupe window from `file-receipts.jsonl` on startup so retries after a restart do not double-append.
- **Batch `wait_task` Missing IDs & Incremental Offsets (`hub/server.mjs`)**: `allFinished` is now `false` when `missingIds.length > 0`, and batch `wait_task` honors per-task `offsets[taskId]` (or `stdoutOffset`/`stderrOffset`) via `sliceIncremental` instead of resetting to `0`.
- **Sync Command Spill Integrity (`hub/server.mjs`)**: Awaits `spillStream.end()` before resolving, surfaces `spillWriteError` / 50 MB `spillTruncated` state accurately instead of always claiming `full output saved`, and exposes `spillComplete`.
- **Cross-Platform `scripts/verify.mjs`**: Reads `health.platform` and skips Windows-only `desktop_list_windows` / `desktop_ocr_find` checks on non-Windows servers instead of failing healthy Linux/macOS hubs.

---

## [1.7.1] - 2026-12-10

### Security
- **CodeQL SAST Alerts Resolved (0 Open CodeQL Alerts)**:
  - Replaced modulo-biased random PIN generation in `hub/oauth2.mjs` with `crypto.randomInt()`.
  - Eliminated ReDoS-prone regular expressions in `hub/oauth2.mjs` (`verifyBearerToken`), `hub/security-core.mjs` (`normPathForCompare`), and `hub/devtools-bridge.mjs` (`probeChromeDebugUrl`, `isProfileLockError`).
  - Redacted raw internal error details in `hub/admin-console.mjs` HTTP 500 responses and folder-picker error payloads.
- **Supply-Chain & Dependency CVE Fix**:
  - Upgraded `zod` to `^4.6.6` (`4.6.7` locked) to resolve `GHSA-mrhx-c7xc-m3w5` (`npm audit`: 0 vulnerabilities) and updated `z.record(z.any())` calls in `hub/server.mjs` to `z.record(z.string(), z.any())` for Zod v3/v4 compatibility.
  - Added `hub/package-lock.json` and switched `Dockerfile`, `scripts/setup.sh`, `scripts/start.sh`, and `scripts/setup.ps1` to `npm ci --omit=dev`.

### Fixed
- **`cancel_task` Lifecycle Integrity (`hub/server.mjs`)**: No longer writes `status: "cancelled"` before process termination; waits for the owning `close`/`finally` handler to persist terminal state and returns `isError: true, ok: false` when a task is not owned by the current hub instance (e.g., after restart). Also aligned `cocos_build` cancellation.
- **Config Hot-Reload Key Deletion (`hub/server.mjs`)**: Replaced `Object.assign(config, fresh)` with full snapshot replacement (`config = fresh`) so keys removed from `config.json` (such as `allowAllPaths`) no longer linger in memory.
- **Log Truncation Metadata (`hub/server.mjs`)**: `get_task_status` now exposes `firstStdoutOffset`, `firstStderrOffset`, `stdoutDroppedBeforeOffset`, and `stderrDroppedBeforeOffset`, and updates `fullLogHint` to accurately describe retained tail logs.
- **Chunked UTF-8 Decoding (`hub/server.mjs`)**: Uses `StringDecoder("utf8")` in large-file `readFileRange` and `.setEncoding("utf8")` on child process `stdout`/`stderr` streams to prevent multi-byte CJK characters from splitting into `\uFFFD` across chunk boundaries.
- **Explicit Named Tunnel Guard (`hub/run-all.mjs`)**: `--named` / `tunnelMode: "cloudflare-named"` now stops tunnel startup with a clear error when `tunnel-config.yml` is missing instead of silently falling back to a public Quick Tunnel.
- **Node.js `>=20.0.0` Compatibility & Verification (`hub/run-all.mjs`, `scripts/verify.mjs`)**: Replaced `import.meta.dirname` (Node 20.11+) with `fileURLToPath(import.meta.url)`; updated `scripts/verify.mjs` to support `authMode: "oauth"` (`GEMINI_HUB_ACCESS_TOKEN`) and fail non-zero on JSON-RPC errors, `isError`, or empty tool lists.

### Ecosystem
- Listed on **ToolSDK MCP Registry** (`toolsdk-ai/toolsdk-mcp-registry` PR #1867).

---

## [1.7.0] - 2026-12-08

### Highlights
- **Cross-Platform Native Support (Windows / macOS / Linux)**: Core engineering, search, shell (`PowerShell` on Windows, `bash`/`sh` on macOS/Linux), `run_script` (`node`/`python3`), `manage_process`, `dispatch_agent`, `browser_devtools`, OAuth 2.1, Secret Shield, Admin Console, and Tailscale Funnel now run natively across Windows, macOS, and Linux (`scripts/start.sh`, `scripts/setup.sh`, `scripts/start-ui.bat`). Windows-only WinRT OCR / Win32 GUI tools degrade gracefully with explicit capability notices.
- **Zero-Domain Permanent HTTPS via Tailscale Funnel**: `hub/run-all.mjs` natively integrates `tailscale funnel` (`--tailscale` / `tunnelMode: "tailscale-funnel"`) for a free permanent `https://<node>.<tailnet>.ts.net` endpoint without owning a domain, plus external HTTPS `/health` self-checks and `ENOENT` install hints.
- **Clean Binary Auth Mode (`SecretPath` Default vs Strict `OAuth 2.1 + PIN`) (`hub/oauth2.mjs`)**:
  - **Default — Quick Direct URL (`authMode: "legacy"`)**: Zero-handshake high-entropy `SecretPath` URL with zero `.well-known` discovery exposure (preventing Gemini Connected Apps permission popups from probing OAuth metadata) plus **One-Click Rotate SecretPath** (`POST /api/secret-path/rotate`) that instantly invalidates the old URL and activates a new cryptographic path without restarting.
  - **Optional — Strict OAuth 2.1 + Local One-Time PIN (`authMode: "oauth2"`)**: Full clean-room RFC 9728 / RFC 8414 / RFC 7591 Dynamic Client Registration + PKCE `S256` (strict 43–128 char base64url validation on GET/POST) + one-time `scrypt`-hashed local owner PIN approval page (auto-rotates after approval, 5-failure lockout). Issues 30-day access tokens and 90-day non-rotating refresh tokens with a 5-minute superseded-token grace window (eliminating cloud multi-worker 401 refresh races), stores only hashes on disk (`0600`), guards against `X-Forwarded-Host` poisoning, and disables legacy `SecretPath` when active.
- **Standard MCP Tool Annotations (`readOnlyHint`)**: All 48 tools now declare MCP standard `annotations` (`17` strictly read-only tools tagged `readOnlyHint: true`, `31` write/execution tools tagged `readOnlyHint: false`) so clients like Gemini Desktop accurately classify read vs write permissions.
- **Secret Shield, Sensitive Path Guard & Structured JSONL Audit (`hub/security-core.mjs`)**:
  - **Secret Shield**: Automatically redacts API keys, GitHub/npm/AWS/Stripe/Slack/Hub tokens, JWTs, Bearer headers, credentialed URLs, PEM private keys, `secretPath`, and `.env` / quoted high-entropy secrets in all MCP outputs and audit logs without mangling normal JS/Python code identifiers.
  - **Sensitive Path Guard**: Hard-blocks `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker/config.json`, `.npmrc`, `.netrc`, `.git-credentials`, `.codex/auth.json`, `.gemini/oauth_creds.json`, `.claude/.credentials.json`, OS Keychains/Credential Manager, Chrome/Edge/Firefox credential DBs, and hub internal secret files (`config.json`, `oauth-state.json`, `tunnel-config.yml`, `current-public-url.txt`) — including dangling symlink traversal and browser file-upload path guards (`browser_cua(set_input_files)` / `browser_devtools(upload_file)`).
  - **Live Runtime Policy & JSONL Audit**: Real-time `readOnlyMode` and `disableShell` kill-switches across all 48 exact tool names (including `git_action`, `batch_edit.verify`, `click=true` vision actions, `wait_task.sendInput`, `desktop_type_text`, `cancel_task`, `desktop_run_steps`, `desktop_clipboard`), plus single-row per-call JSONL audit logging (`audit.jsonl`) via `AsyncLocalStorage` and 2s mtime-based `config.json` hot-reload.
- **Standalone Local-Only Admin Console (`hub/admin-console.mjs`)**: Loopback-isolated Studio Web UI on `http://127.0.0.1:28791` (rejects proxy headers, validates loopback `Host` and CSRF token, zero inline JS quote injection) with bilingual ZH/EN UI, mode-linked cards (hiding inactive auth URLs/PINs), **One-Click Rotate SecretPath**, OAuth PIN rotation & emergency Revoke All Tokens, live security switches, native OS folder picker, one-click `dispatch_agent` toggles, and live audit log viewer.
- **Reliability Polish**: Indentation-preserving fuzzy whitespace fallback + `closestMatchHint` in `edit_file` / `batch_edit`, cross-platform wake lock (`SetThreadExecutionState` / `caffeinate` / `systemd-inhibit`), SHA-256 idempotent write receipts (`file-receipts.jsonl`, 60s duplicate-append guard), and updated `Dockerfile` including all new modules.

---

## [1.6.0] - 2026-12-07

### Highlights
- **48 Tools**: new pluggable **`dispatch_agent`** — Gemini can hand tasks to whichever local CLI agents *the user chooses* (Claude Code, Codex, Cline, OpenCode, Aider, DSH, Antigravity, Gemini CLI, or any custom CLI defined in `config.json -> agents`).
- **User-chosen agent setup**: `scripts/setup.ps1 -ScanAgents` detects installed agents and writes `hub/agents-detected.json`; `-EnableAgents` / `-DisableAgents` apply the user's choice. The `setup-gemini-hub` skill now instructs the installing AI to show the scan and ask the user which agents to enable.
- **Full bridge parity**: `browser_cua` adds `set_input_files` / `pointer` / `motion_policy` (cua-driver 0.73.1+); `browser_devtools` exposes all 33 chrome-devtools-mcp actions (upload_file, hover, drag, Lighthouse, performance traces, heap snapshots, logpoints, screencast); `desktop_window_control` adds `list_apps`, cursor/zoom/page, `get_accessibility_tree`, `health_report`, `verify_state`, `check_permissions`, `get_recording_state`, cua `run_script`.

### Fixed
- **`dispatch_gemini_cli` blocked Google OAuth users**: it refused to start without `GEMINI_API_KEY` and force-injected a key over OAuth logins. New `geminiCliAuthMode` (`auto` | `oauth` | `api_key`) auto-detects `~/.gemini/oauth_creds.json` / `oauth-personal`.
- **Gemini CLI global installs ran through `cmd.exe`** (quote/newline mangling): the hub now resolves the `.cmd` shim to `node bundle/gemini.js` (or the real `.exe`) for any install location; set `geminiCliDefaultModel` to avoid 404s from retired defaults.
- **Agent executable resolution**: `where.exe` results now prefer `.exe/.cmd/.bat`, skip extensionless/`.ps1` shims, and fall back to the fresh registry PATH when the daemon's PATH is stale. DSH's Electron launcher is unwrapped to `DeepSeek Harness.exe --expose-internals cli.js` so multi-line prompts survive.
- **PowerShell `#< CLIXML` progress noise**: `run_shell` / `run_checks` set `$ProgressPreference = 'SilentlyContinue'`.
- **Silent head truncation of long sync output**: `run_shell` / `run_script` now keep head + tail and spill the full output to `tmp_captures/spills/*.log` with the path in the result.
- **`local_memory(read)` dumped the whole memory file** (40KB+): reads are now bounded (default 12,000 chars, newest tail, `maxChars` / `tailLines` options) and include `MEMORY.gemini.md`.

### Added / Improved
- `edit_file` / `batch_edit` save a pre-edit backup (`backupPath`); undo with `fs_manage(action='restore_backup')` (restricted to the hub backup directory; 7-day auto-prune).
- `grep_search` uses ripgrep automatically when available (`rgPath` or PATH), falling back to the pure-Node engine (always used when `contextLines > 0`).
- `dispatch_agent(action='list_skills' | 'read_skill')` discovers local `SKILL.md` skills (`~/.agents`, `~/.claude`, `~/.codex`, `~/.gemini` plugin skills, plus `skillDirs`).
- Per-agent `env` overrides (e.g. a dedicated proxy for Gemini CLI) also apply to the built-in `agy` / `gemini` runners.
- `cocos_build` optional `cocosBuildArgMode: "inline"` passes primitive build options as semicolon-joined args (avoids hangs seen with `configPath` + `bundleConfigs`); configs with nested keys (`packages`, `bundleConfigs`) automatically stay on `configPath` so the WeChat appid and subpackages are never dropped. Platforms now include `web-desktop` and `bytedance-mini-game`.
- Daemon child processes start with `windowsHide: true` (no console flashes).

### Fixed during pre-release cross-review (Gemini live test over the public tunnel)
- `dispatch_agent(list_skills)` skipped Windows junction/symlink skill folders (e.g. `~/.claude/skills`, `~/.codex/skills`); now resolved via `stat`, de-duplicated by real path, and `~/.dsh/skills` is scanned too (34 → 57 skills on the test machine).
- `list_tasks(prefix="dsh")` missed tasks created by `dispatch_agent` (IDs `ag_<agent>_…`); prefix now matches them.
- ripgrep fast path capped at 50 hits per file and could report `truncated: false` on cut results; it now fetches `maxResults + 1` and reports truncation honestly. `batch_search` grep queries use ripgrep too.
- Codex detection now also finds the Windows desktop client (`%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`) in both the hub and `setup.ps1`.
- `tools/list` drops the per-tool `$schema` boilerplate and shorter descriptions for the new tools: 46.9 KB → 43.7 KB despite the extra tool.

---

## [1.5.0] - 2026-12-05

### Highlights
- **47 Tools Total** (46 general tools + 1 optional engine tool): adds native shell-free **`run_script`** for Node.js & Python execution.
- **Bridge & Protocol Fidelity**: `cua-bridge` and `devtools-bridge` preserve MCP `structuredContent`; `desktop_clipboard` now returns real clipboard text and supports `image_path` / `file_path` writes; `browser_devtools` auto-attaches to local Chrome debugging ports with isolated fallback profiles.
- **Reliability, Fair Quotas & Security Hardening**: 20+ real-world bug fixes covering task ordering, multi-task waiting, water-filling batch budgets, Windows case-insensitive atomic edits, symlink escape guards, header-only API key transport, and managed engine builds.

### Added
- **`run_script` (Tool #47)**: Execute Node.js (CJS/ESM) or Python scripts directly via temporary script files without shell wrapping — eliminates Windows PowerShell 5.1 double-quote stripping when passing inline code. Supports `args`, `cwd`, `asyncMode`, and `timeoutSec` with process-tree cleanup.
- **Multi-Task `wait_task`**: Supports waiting on multiple async tasks in a single round-trip via `taskIds[]` and `waitMode: "any" | "all"`, while remaining 100% backward compatible with single `taskId`.
- **`desktop_clipboard` Full Support**:
  - `action="read"` now passes `include_text: true` by default (configurable) and surfaces structured clipboard text & available formats.
  - `action="write"` now supports `text`, `image_path`, or `file_path` (mutually exclusive validation + `resolvePathSafe` & file existence checks).
- **DevTools Bridge Smart Attach & Profile Isolation (`hub/devtools-bridge.mjs`)**:
  - Auto-probes `http://127.0.0.1:9222` when `chromeDevtoolsBrowserUrl: "auto"`, or attaches to explicit `chromeDevtoolsBrowserUrl` / `chromeDevtoolsWsEndpoint` / `chromeDevtoolsAutoConnect`.
  - Uses a dedicated user data directory (`~/.cache/gemini-hub-chrome-profile`, configurable via `chromeDevtoolsUserDataDir` / `chromeDevtoolsIsolated`) when launching Chrome so it does not collide with another MCP server's Chrome profile.
  - Automatically resets and retries once with `--isolated` if a Chrome profile lock error is detected.
  - Supports runtime `reconnect: true` and `browserUrl` overrides on `browser_devtools`.
- **Dedicated Config Keys**: Added optional `geminiCliApiKey`, `geminiCliDefaultModel`, `visionGeminiApiKey`, `pythonPath`, `tunnelProtocol`, `chromeDevtoolsBrowserUrl`, `chromeDevtoolsWsEndpoint`, `chromeDevtoolsAutoConnect`, `chromeDevtoolsChannel`, `chromeDevtoolsUserDataDir`, and `chromeDevtoolsIsolated` in `hub/config.example.json` and `scripts/setup.ps1`.

### Improved
- **Water-Filling Fair Quotas (`batch_read`, `batch_outline`, `batch_search`)**: Replaced greedy first-come truncation with max-min water-filling allocation so large early files/queries no longer starve later entries; `batch_outline` and `batch_search` trim structured arrays/lines cleanly instead of slicing serialized JSON mid-string.
- **UTF-16LE `-EncodedCommand` & Oversized Script Fallback (`run_shell`, `run_checks`)**: Encodes PowerShell commands as UTF-16LE Base64 (automatically falling back to temporary UTF-8 BOM `.ps1` files above 28 KB) and uses managed process-tree termination on timeout (`taskkill /T /F`).
- **Task Queue Visibility & Auditing (`list_tasks`, `get_task_status`)**:
  - `list_tasks` sorts newest-first by `startedAt` / `mtimeMs` instead of alphabetical filename order (fixing non-shell tasks being hidden behind `sh_*`), and adds `status`, `prefix`, and `limit` filters.
  - Added audit logging to both `list_tasks` and `get_task_status`, plus dead-PID reconciliation on read.
- **Multi-Agent Dispatch Hardening (`dispatch_antigravity`, `dispatch_gemini_cli`)**:
  - `dispatch_antigravity` omits conflicting `--effort` flags when the selected model already embeds an effort suffix (e.g. `-medium`), automatically switches `--mode auto` to `accept-edits` on Windows builds `< 26100` without sandbox support, injects detected local proxy env vars (`HTTP_PROXY`/`HTTPS_PROXY`), and enforces configurable `timeoutSec`.
  - `dispatch_gemini_cli` supports isolated API keys (`geminiCliApiKey`), configurable default model, and a timeout circuit breaker (default 180s).
- **Managed Engine Build Lifecycle (`cocos_build`)**:
  - Rebuilt with per-project mutex locking, proxy & `ELECTRON_RUN_AS_NODE` env sanitization, post-`Finished in` hung-process tree reaping, idle-pipe handling for GUI launchers, disk-settle wait (`waitForDirSettle`), pre/post output snapshot **false-success guard** (fails if process exits `0` silently without logging `Finished in` and without creating/updating output files), and strictly serial `postbuild_wechat.py` execution whose exit code determines final task status.
- **Memory & Streaming Guards**:
  - `read_file` streams files larger than 10 MB instead of reading the whole file into memory.
  - `read_conversation_transcript` reads a bounded 512 KB tail window instead of loading entire JSONL logs.
  - Periodic 6-hour `pruneHubStorage()` background cleanup and tuned HTTP server `keepAliveTimeout` / `headersTimeout` / `requestTimeout`.

### Fixed & Hardened
- **`cua-bridge` & `devtools-bridge` `structuredContent` Passthrough**: Prevented silent loss of structured tool results (`clipboard_read`, `clipboard_write`, `launch_app`, `bring_to_front`, `set_window_frame`, `kill_app`, `browser_prepare`, etc.); switched bridge `stderr` to `"pipe"` with a 2 KB ring buffer appended to error diagnostics and reset client state on timeouts.
- **Windows Case-Normalized Atomic `batch_edit` + Rollback**: Normalized file path keys case-insensitively on Windows so mixed-case paths targeting the same file merge cleanly, and rolled back already-written files if a later write fails.
- **Crash-Safe `fs_manage(move, overwrite=true)`**: Moves existing destination to a temporary backup path before moving the source, restoring the backup if the move fails.
- **`grep_search` Edge Cases**: Matches path-containing `fileGlob` patterns against both basename and relative path, rejects empty queries, and enforces scan/time bounds.
- **Symlink / Junction Path Escape Guard (`resolvePathSafe`)**: Verifies canonical `fs.realpathSync` against `allowedRoots` when `allowAllPaths` is `false`.
- **Auth Rate-Limit & Spoof Resistance**: Ignores untrusted `X-Forwarded-For` headers, only trusts `CF-Connecting-IP` from loopback tunnel proxies, and keeps rate limiting per-IP to avoid self-DoS against authenticated callers.
- **API Key Privacy in `vision_inspect`**: Passes `x-goog-api-key` via a temporary `curl -K` config file (zero process-list / CLI argument exposure), surfaces safety `blockReason` / `finishReason`, and wraps `.NET Bitmap` in `try/finally` disposal.
- **`git_action` Hardening**: Sets `GIT_TERMINAL_PROMPT=0` to prevent interactive hangs, enforces per-action `extraArgs` allowlists, and fixes `stash` subcommand + path dispatch.
- **`manage_process` Fixes**: Wraps `list_ports` in `@(...)` so 0/1/N ports always return a JSON array; runs `start_detached` via safe PowerShell invocation and flags non-zero WMI return codes as errors; blocks `stop_pid` on the hub's own PID/PPID and terminates full process trees.
- **PowerShell Vision Scripts (`winrt-ocr.ps1`, `template-match.ps1`)**: Guaranteed JSON array output for 0/1/N OCR lines, explicit null engine checks & `Dispose()` cleanup in `try/finally`, and filtered invalid/empty `scales` entries (`0.05..5.0`).
- **BOM & Date Hygiene**: `code_outline` strips UTF-8 BOM before `JSON.parse`; `local_memory` stamps entries using local calendar date instead of UTC; `run-all.mjs` adds `uncaughtException`/`unhandledRejection` guards and a 4 KB sliding buffer for Quick Tunnel URL parsing.

---

## [1.4.1] - 2026-12-03
- Added native `--stdio` MCP transport (`npx gemini-local-master-hub --stdio`), `GEMINI_HUB_DATA_DIR` data isolation, `Dockerfile`, `server.json`, `glama.json`, and `smithery.yaml` registry metadata.
- Hardened auth rate limiting, bridge lifecycle resets, proxy parsing, filesystem guards, and daemon exponential backoff (`5s → 60s`).

## [1.4.0] - 2026-12-02
- Expanded to 46 tools with dual-stack browser control (`browser_cua`, `browser_devtools`), batch efficiency pack (`batch_search`, `run_checks`, `project_bootstrap`, `batch_outline`, `wait_task`, `fs_manage`, `git_action`, `project_diagnostics`, `desktop_window_control`), UTF-8 PowerShell, `vision_inspect` regional `crop`, orphan task cleanup, and automatic GitHub Release update checks.

## [1.3.1] - 2026-12-01
- Fixed BOM-free `config.json` generation in PowerShell 5.1, hardened `read_conversation_transcript` / `cancel_task`, added 10 MB POST body cap, and `taskkill /T` cleanup on daemon exit.

## [1.3.0] - 2026-11-30
- Added `code_outline`, `batch_read`, `batch_edit`, `local_memory` (with 100-line sidecar overflow), and zero-API local log compaction in `get_task_status`.

## [1.2.0] - 2026-11-29
- Added configurable Antigravity models (`model` override + `agyStandardModel`/`agyHeavyModel`), `cancel_task`, and auto-reconnecting `run-all.mjs` daemon.

## [1.1.0 - 1.1.2] - 2026-11-28
- Added `edit_file`, `find_files`, `grep_search`, `git_inspect`, `manage_process`, `vision_inspect` (0–1000 normalized coordinate mapping & click), and direct `bundle/gemini.js` invocation for `dispatch_gemini_cli`.
