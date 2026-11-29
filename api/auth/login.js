// api/auth/login.js
// GET /api/auth/login -> Google's account chooser + consent screen.
// A random `state` is stored in a short-lived HttpOnly cookie and checked on
// the way back, so a sign-in can't be started or finished from another site.

import crypto from "node:crypto";
import { buildAuthUrl, redirectUri, missingConfig } from "../../lib/google-auth.js";
import { STATE_COOKIE, setCookie, workspaceOnly } from "../../lib/session.js";

export function GET(request) {
  const missing = missingConfig();
  if (missing.length) {
    return new Response(null, { status: 302, headers: { Location: "/?error=config", "Cache-Control": "no-store" } });
  }
  const state = crypto.randomBytes(24).toString("base64url");
  const headers = new Headers({
    Location: buildAuthUrl({ state, redirect: redirectUri(request), workspaceOnly: workspaceOnly() }),
    "Cache-Control": "no-store",
  });
  headers.append("Set-Cookie", setCookie(STATE_COOKIE, state, 600));
  return new Response(null, { status: 302, headers });
}
