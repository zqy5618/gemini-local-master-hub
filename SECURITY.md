# Security Policy

## Supported Versions

Security fixes are released on the latest `2.x` minor version:

| Version | Supported |
| :--- | :--- |
| `2.11.x` (latest) | :white_check_mark: |
| `< 2.11.7` | :x: Please upgrade to the latest release |

## Built-In Security Boundaries

Gemini Local Master Hub is designed strictly for **personal single-machine use** with defense-in-depth defaults:
- **Path isolation**: `allowAllPaths: false` by default, restricted to `allowedRoots` with `fs.realpathSync.native` symlink/junction/8.3 short-path checks, Windows `\\?\` / `\\.\` & NTFS `::$DATA` guards, and a hard **Sensitive Path Guard** (blocking `.ssh`, `.aws`, `.gnupg`, AI CLI credential stores, browser credential DBs, and hub secret files).
- **Binary HTTP Auth & 3-Tier Profiles**: High-entropy `SecretPath` (timing-safe comparison, global + per-IP 403 rate limiting, 1-click lock rotation) or strict **OAuth 2.1 + PKCE S256 + One-Time Local PIN** (hash-only disk storage `0600`), plus `power`/`standard`/`readonly` profiles and emergency `pauseWrites` (`423 Locked`).
- **Secret Shield**: Automatic redaction of keys, tokens, JWTs, PEM private keys, and `.env` secrets in MCP tool outputs and JSONL audit logs.
- **Loopback-Only Admin Console**: Bound strictly to `127.0.0.1:28791` with Host/proxy/CSRF checks so it can never be exposed through a tunnel.

## Reporting a Vulnerability

If you discover a security vulnerability (such as path traversal, auth bypass, secret leakage, or command injection):

1. **Do NOT open a public GitHub issue** with exploit details.
2. Please use **[GitHub Private Vulnerability Reporting](https://github.com/441777523/gemini-local-master-hub/security/advisories/new)** under the repository's **Security → Advisories → Report a vulnerability** tab (preferred), or contact the maintainer privately via [GitHub (`@441777523`)](https://github.com/441777523).
3. Include affected version, OS, reproduction steps, and potential impact. We aim to acknowledge reports within **72 hours** and release a fix promptly.
