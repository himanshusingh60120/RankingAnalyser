// api/auth/callback.js
// GET /api/auth/callback?code=...&state=...
// 1. checks `state` against the cookie set by /api/auth/login
// 2. exchanges the code for tokens (server-side; the refresh token is never shown)
// 3. allows only verified accounts on ALLOWED_DOMAINS (and, by default, Workspace accounts)
// 4. stores the session in an encrypted HttpOnly cookie and returns to the app
// Refused accounts have their grant revoked immediately.

import crypto from "node:crypto";
import { exchangeCode, idTokenClaims, redirectUri, revokeToken } from "../../lib/google-auth.js";
import {
  STATE_COOKIE,
  checkIdentity,
  clearCookie,
  createSession,
  getCookie,
  sessionCookie,
} from "../../lib/session.js";

function backToApp(error, extra = {}, cookies = []) {
  const query = error ? `?${new URLSearchParams({ error, ...extra })}` : "";
  const headers = new Headers({ Location: `/${query}`, "Cache-Control": "no-store" });
  headers.append("Set-Cookie", clearCookie(STATE_COOKIE));
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers });
}

function sameString(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

export async function GET(request) {
  const u = new URL(request.url);
  if (u.searchParams.get("error")) return backToApp("denied"); // Cancel on Google's screen

  const code = u.searchParams.get("code");
  const state = u.searchParams.get("state") || "";
  const expected = getCookie(request, STATE_COOKIE) || "";
  if (!code || !expected || !sameString(state, expected)) return backToApp("state");

  let tokens;
  let claims;
  try {
    tokens = await exchangeCode(code, redirectUri(request));
    claims = idTokenClaims(tokens.id_token);
  } catch {
    return backToApp("token");
  }

  const who = checkIdentity(claims);
  if (!who.ok) {
    await revokeToken(tokens.refresh_token || tokens.access_token);
    return backToApp(who.reason, { email: who.email || "" });
  }
  if (!tokens.refresh_token) return backToApp("norefresh");

  const session = createSession({ email: who.email, name: claims.name, picture: claims.picture, tokens });
  return backToApp(null, {}, [sessionCookie(session)]);
}
