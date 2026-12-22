import fs from "node:fs";
import path from "node:path";

export function levenshteinDistance(a, b) {
  const s = String(a || "").toLowerCase();
  const t = String(b || "").toLowerCase();
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let cur = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

export function suggestClosestTools(unknownName, validNames = [], limit = 3) {
  const target = String(unknownName || "").trim().toLowerCase();
  if (!target || target.length > 128 || !Array.isArray(validNames) || !validNames.length) return [];
  const scored = validNames.map((name) => {
    const low = name.toLowerCase();
    const dist = levenshteinDistance(target, low);
    const subBonus = low.includes(target) || target.includes(low) ? -2 : 0;
    return { name, score: dist + subBonus, dist };
  });
  const maxDist = Math.max(4, Math.ceil(target.length * 0.55));
  return scored
    .filter((x) => x.dist <= maxDist || x.score <= 2)
    .sort((a, b) => a.score - b.score || a.dist - b.dist)
    .slice(0, limit)
    .map((x) => x.name);
}

export function computeToolMetrics({ dataDir, maxEntries = 2000 } = {}) {
  const cap = Number(maxEntries);
  if (!Number.isFinite(cap) || cap <= 0) {
    return { totalEvents: 0, tools: [] };
  }
  const jsonlPath = path.join(dataDir, "audit.jsonl");
  if (!fs.existsSync(jsonlPath)) {
    return { totalEvents: 0, tools: [] };
  }
  let raw = "";
  try {
    const st = fs.statSync(jsonlPath);
    const readBytes = Math.min(st.size, 2 * 1024 * 1024);
    const fd = fs.openSync(jsonlPath, "r");
    try {
      const buf = Buffer.alloc(readBytes);
      const bytesRead = fs.readSync(fd, buf, 0, readBytes, st.size - readBytes);
      raw = buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { totalEvents: 0, tools: [] };
  }

  const lines = raw.split(/\r?\n/).filter(Boolean).slice(-Math.floor(cap));
  const byTool = new Map();
  let totalEvents = 0;

  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec?.tool) continue;
    totalEvents++;
    const name = String(rec.tool);
    if (!byTool.has(name)) {
      byTool.set(name, {
        tool: name,
        calls: 0,
        okCount: 0,
        errorCount: 0,
        blockedCount: 0,
        durations: [],
        lastCalledAt: null
      });
    }
    const stat = byTool.get(name);
    stat.calls++;
    if (rec.blockedBy) stat.blockedCount++;
    else if (rec.ok === false) stat.errorCount++;
    else stat.okCount++;
    if (typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) && rec.durationMs >= 0) {
      stat.durations.push(rec.durationMs);
    }
    if (rec.ts && (!stat.lastCalledAt || rec.ts > stat.lastCalledAt)) {
      stat.lastCalledAt = rec.ts;
    }
  }

  const tools = [...byTool.values()].map((s) => {
    const sorted = [...s.durations].sort((a, b) => a - b);
    const avgMs = sorted.length ? Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length) : 0;
    const p95Idx = sorted.length ? Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95)) : 0;
    const p95Ms = sorted.length ? sorted[p95Idx] : 0;
    const maxMs = sorted.length ? sorted[sorted.length - 1] : 0;
    const errorRate = s.calls > 0 ? Number((((s.errorCount + s.blockedCount) / s.calls) * 100).toFixed(1)) : 0;
    return {
      tool: s.tool,
      calls: s.calls,
      okCount: s.okCount,
      errorCount: s.errorCount,
      blockedCount: s.blockedCount,
      errorRate,
      avgMs,
      p95Ms,
      maxMs,
      lastCalledAt: s.lastCalledAt
    };
  }).sort((a, b) => b.calls - a.calls || b.p95Ms - a.p95Ms);

  return { totalEvents, tools };
}

const RESTART_REQUIRED_KEYS = new Set([
  "port",
  "adminPort",
  "host",
  "tunnelMode",
  "disableAdminConsole",
  "cuaSocketPath"
]);

const VALID_ORIGIN_RE = /^(?:https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d+)?|(?:chrome|moz)-extension:\/\/[a-z0-9-]+)$/i;
const VALID_AUTH_MODES = new Set(["legacy", "oauth2", "dual"]);
const VALID_TUNNEL_MODES = new Set(["", "none", "tailscale-funnel", "cloudflare-quick", "cloudflare-named", "ngrok"]);
const VALID_SECURITY_PROFILES = new Set(["power", "standard", "readonly"]);
const BOOLEAN_POLICY_KEYS = [
  "readOnlyMode",
  "disableShell",
  "pauseWrites",
  "secretShield",
  "sensitivePathGuard",
  "allowAllPaths",
  "strictBuiltInPaths",
  "allowBuiltInMcpScan",
  "requireBearerHeader",
  "disableUpdateCheck",
  "sharedMemorySync",
  "desktopNotifications"
];

function isValidCorsOriginString(raw) {
  const s = String(raw || "").trim();
  if (!s || s === "*" || !VALID_ORIGIN_RE.test(s)) return false;
  if (/^(?:chrome|moz)-extension:\/\//i.test(s)) return true;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (!u.hostname || u.hostname === "." || u.hostname.includes("..")) return false;
    return u.origin.toLowerCase() === s.toLowerCase();
  } catch {
    return false;
  }
}

export function validatePolicyPatch(patch = {}, currentConfig = {}) {
  const errors = [];
  const restartRequired = [];

  if (Object.prototype.hasOwnProperty.call(patch, "secretPath")) {
    const rawSp = patch.secretPath;
    const sp = typeof rawSp === "string" ? rawSp.trim() : "";
    if (
      typeof rawSp !== "string" ||
      !sp.startsWith("/") ||
      sp.length < 10 ||
      sp === "/mcp" ||
      sp === "/health" ||
      !/^\/[a-zA-Z0-9._~/-]+$/.test(sp) ||
      sp.includes("..") ||
      /^\/+$/.test(sp)
    ) {
      errors.push("Unsafe secretPath: must be a clean URL path starting with '/', at least 10 characters, and without whitespace, '..', '?', or '#'.");
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "authMode")) {
    const m = typeof patch.authMode === "string" ? patch.authMode.trim().toLowerCase() : "";
    if (!VALID_AUTH_MODES.has(m)) {
      errors.push(`Invalid authMode "${String(patch.authMode)}": must be one of legacy, oauth2, dual.`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "tunnelMode")) {
    const tm = typeof patch.tunnelMode === "string" ? patch.tunnelMode.trim().toLowerCase() : "__invalid__";
    if (!VALID_TUNNEL_MODES.has(tm)) {
      errors.push(`Invalid tunnelMode "${String(patch.tunnelMode)}": must be one of "", none, tailscale-funnel, cloudflare-quick, cloudflare-named, ngrok.`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "securityProfile")) {
    const sp = typeof patch.securityProfile === "string" ? patch.securityProfile.trim().toLowerCase() : "";
    if (!VALID_SECURITY_PROFILES.has(sp)) {
      errors.push(`Invalid securityProfile "${String(patch.securityProfile)}": must be one of power, standard, readonly.`);
    }
  }

  for (const bk of BOOLEAN_POLICY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, bk) && typeof patch[bk] !== "boolean") {
      errors.push(`${bk} must be a boolean.`);
    }
  }

  const nextAuthMode = Object.prototype.hasOwnProperty.call(patch, "authMode")
    ? String(patch.authMode || "").trim().toLowerCase()
    : String(currentConfig.authMode || "legacy").trim().toLowerCase();
  const nextSecretPath = Object.prototype.hasOwnProperty.call(patch, "secretPath")
    ? String(patch.secretPath || "").trim()
    : String(currentConfig.secretPath || "").trim();
  if (nextAuthMode !== "oauth2" && (!nextSecretPath || nextSecretPath === "/" || nextSecretPath.length < 8)) {
    errors.push("Refusing reload: legacy authMode requires a non-trivial secretPath (>= 8 chars) to prevent unauthenticated exposure.");
  }

  if (Object.prototype.hasOwnProperty.call(patch, "allowedRoots")) {
    if (!Array.isArray(patch.allowedRoots)) {
      errors.push("allowedRoots must be an array of non-empty directory path strings.");
    } else {
      for (const root of patch.allowedRoots) {
        if (typeof root !== "string" || !root.trim()) {
          errors.push("allowedRoots entries must be non-empty strings.");
          break;
        }
      }
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "externalMcpServers") && patch.externalMcpServers !== null) {
    if (typeof patch.externalMcpServers !== "object" || Array.isArray(patch.externalMcpServers)) {
      errors.push("externalMcpServers must be an object mapping server IDs to configurations.");
    } else {
      for (const [id, srv] of Object.entries(patch.externalMcpServers)) {
        if (!srv || typeof srv !== "object" || Array.isArray(srv) || typeof srv.command !== "string" || !srv.command.trim()) {
          errors.push(`externalMcpServers["${id}"] must be an object with a non-empty string "command".`);
          continue;
        }
        if (srv.args !== undefined && (!Array.isArray(srv.args) || srv.args.some((a) => typeof a !== "string"))) {
          errors.push(`externalMcpServers["${id}"].args must be an array of strings.`);
        }
        if (srv.env !== undefined && (!srv.env || typeof srv.env !== "object" || Array.isArray(srv.env))) {
          errors.push(`externalMcpServers["${id}"].env must be a plain key-value object.`);
        }
      }
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "allowedOrigins")) {
    if (!Array.isArray(patch.allowedOrigins)) {
      errors.push("allowedOrigins must be an array of explicit origin strings.");
    } else {
      for (const orig of patch.allowedOrigins) {
        const s = String(orig || "").trim();
        if (!isValidCorsOriginString(s)) {
          errors.push(`Invalid or wildcard CORS origin rejected: "${s}". Specify explicit http(s)/chrome-extension/moz-extension origins.`);
        }
      }
    }
  }

  for (const k of Object.keys(patch)) {
    if (RESTART_REQUIRED_KEYS.has(k) && patch[k] !== currentConfig[k]) {
      restartRequired.push(k);
    }
  }

  return { ok: errors.length === 0, errors, restartRequired };
}

export function matchAllowedCorsOrigin(originHeader, allowedOrigins = []) {
  if (!originHeader || !Array.isArray(allowedOrigins) || !allowedOrigins.length) return null;
  const reqOrigin = String(originHeader).trim();
  if (!isValidCorsOriginString(reqOrigin)) return null;
  for (const allowed of allowedOrigins) {
    if (String(allowed || "").trim().toLowerCase() === reqOrigin.toLowerCase()) {
      return reqOrigin;
    }
  }
  return null;
}

function appendVaryOrigin(res) {
  if (typeof res?.getHeader !== "function" || typeof res?.setHeader !== "function") return;
  const prev = res.getHeader("Vary");
  if (!prev) {
    res.setHeader("Vary", "Origin");
    return;
  }
  const parts = String(prev).split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === "origin")) {
    res.setHeader("Vary", [...parts, "Origin"].join(", "));
  }
}

export function applyCorsHeaders(req, res, allowedOrigins = []) {
  if (req?.headers?.origin) appendVaryOrigin(res);
  const matched = matchAllowedCorsOrigin(req.headers?.origin, allowedOrigins);
  if (!matched) return false;
  res.setHeader("Access-Control-Allow-Origin", matched);
  appendVaryOrigin(res);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
  res.setHeader("Access-Control-Max-Age", "600");
  return true;
}

export function buildOpenApiSpec({
  tools = [],
  serverUrl = "http://127.0.0.1:28790/mcp/rest",
  version = "2.11.6",
  title = "Gemini Local Master Hub (OpenAPI Bridge)",
  maxOps = 30,
  authMode = "legacy",
  requireBearerHeader = false
} = {}) {
  const totalTools = Array.isArray(tools) ? tools.length : 0;
  const effectiveCap = Math.max(1, Math.min(60, Number(maxOps) || 30));
  const capped = Array.isArray(tools) ? tools.slice(0, effectiveCap) : [];
  const truncated = totalTools > capped.length;
  const paths = {};
  for (const t of capped) {
    if (!t?.name) continue;
    const schema = (t.inputSchema && typeof t.inputSchema === "object")
      ? { ...t.inputSchema }
      : { type: "object", properties: {} };
    delete schema.$schema;
    const hasRequired = Array.isArray(schema.required) && schema.required.length > 0;
    const safePathSeg = /^[a-zA-Z0-9._-]+$/.test(t.name) ? t.name : encodeURIComponent(t.name);
    paths[`/${safePathSeg}`] = {
      post: {
        operationId: t.name,
        summary: String(t.description || t.name).slice(0, 180),
        description: String(t.description || t.name).slice(0, 600),
        requestBody: {
          required: hasRequired,
          content: {
            "application/json": {
              schema
            }
          }
        },
        responses: {
          "200": {
            description: "Tool execution result",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    tool: { type: "string" },
                    text: { type: "string" },
                    content: { type: "array", items: { type: "object" } }
                  }
                }
              }
            }
          },
          "400": { description: "Invalid arguments or policy blocked" },
          "403": { description: "Forbidden" }
        }
      }
    };
  }

  const spec = {
    openapi: "3.1.0",
    info: {
      title,
      version,
      description: "Auto-generated OpenAPI 3.1 facade over Gemini Local Master Hub MCP tools. Respects active Tool Groups, Security Policy, Resource Locks, Secret Shield, and Audit Logging."
    },
    servers: [{ url: serverUrl }],
    paths,
    "x-hub-tools-total": totalTools,
    "x-hub-tools-included": capped.length,
    "x-hub-tools-truncated": truncated
  };
  const modeNorm = String(authMode || "").toLowerCase();
  if (modeNorm === "oauth2" || modeNorm === "dual" || Boolean(requireBearerHeader)) {
    spec.components = {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: modeNorm === "legacy" ? "BearerToken" : "OAuth2"
        }
      }
    };
    spec.security = [{ bearerAuth: [] }];
  }
  return spec;
}
