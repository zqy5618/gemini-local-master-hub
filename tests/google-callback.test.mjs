import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createOAuth2Manager } from "../hub/oauth2.mjs";

test("Google callback ends the form navigation and preserves PKCE and state", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-callback-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const oauth = createOAuth2Manager({ dataDir, getConfig: () => ({ authMode: "oauth2" }) });
  async function request(route, body) {
    const req = {
      method: body ? "POST" : "GET",
      headers: { host: "localhost", "content-type": "application/x-www-form-urlencoded" },
      async *[Symbol.asyncIterator]() { yield Buffer.from(new URLSearchParams(body).toString()); }
    };
    const res = {
      writeHead(status, headers) { Object.assign(this, { status, headers }); },
      end(value) { this.body = String(value ?? ""); }
    };
    await oauth.handleOAuthHttp(req, res, new URL(route, "http://localhost"));
    return res;
  }
  const verifier = crypto.randomBytes(32).toString("base64url");
  const params = {
    client_id: "callback-test", response_type: "code", state: 'a&b+"<>',
    redirect_uri: "https://oauth-redirect.googleusercontent.com/r/test?lang=en",
    code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256"
  };
  async function decide(decision) {
    const page = await request("/oauth/authorize?" + new URLSearchParams(params));
    assert.equal(page.status, 200);
    const csrf = page.body.match(/name="_csrf"\s+value="([^"]+)"/)[1];
    return request("/oauth/authorize", { ...params, decision, _csrf: csrf, pin: oauth.getPin() });
  }
  for (const decision of ["deny", "approve"]) {
    const res = await decide(decision);
    assert.equal(res.status, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.equal(res.headers["Referrer-Policy"], "no-referrer");
    assert.match(res.headers["Content-Security-Policy"], /form-action 'none'/);
    const target = res.body.match(/content="0;url=([^"]+)"/)[1];
    assert.equal(res.body.match(/href="([^"]+)"/)[1], target);
    const url = new URL(target.replaceAll("&amp;", "&"));
    assert.equal(url.origin, new URL(params.redirect_uri).origin);
    assert.equal(url.searchParams.get("state"), params.state);
    assert.equal(url.searchParams.get("lang"), "en");
    if (decision === "deny") {
      assert.equal(url.searchParams.get("error"), "access_denied");
      assert.equal(url.searchParams.has("code"), false);
      continue;
    }
    const grant = {
      grant_type: "authorization_code", code: url.searchParams.get("code"),
      code_verifier: verifier, redirect_uri: params.redirect_uri, client_id: params.client_id
    };
    assert.equal((await request("/oauth/token", grant)).status, 200);
    assert.equal((await request("/oauth/token", grant)).status, 400);
  }
  params.redirect_uri = "https://claude.ai/api/mcp/auth_callback";
  const other = await decide("deny");
  assert.equal(other.status, 302);
  assert.equal(new URL(other.headers.Location).origin, "https://claude.ai");
});
