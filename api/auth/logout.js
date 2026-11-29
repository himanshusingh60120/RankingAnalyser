// api/auth/logout.js
// POST /api/auth/logout — revokes the user's Google grant and clears the session.
// GET  /api/auth/logout — clears the session cookie and returns to the app.

import { SESSION_COOKIE, clearCookie, readSession } from "../../lib/session.js";
import { revokeToken } from "../../lib/google-auth.js";
import { json, sameOrigin } from "../../lib/http.js";

export async function POST(request) {
  if (!sameOrigin(request)) return json({ error: "Origin not allowed." }, 403);
  const s = readSession(request);
  if (s) await revokeToken(s.rt);
  return json({ ok: true }, 200, { "Set-Cookie": clearCookie(SESSION_COOKIE) });
}

export function GET() {
  const headers = new Headers({ Location: "/", "Cache-Control": "no-store" });
  headers.append("Set-Cookie", clearCookie(SESSION_COOKIE));
  return new Response(null, { status: 302, headers });
}
