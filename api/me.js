// api/me.js
// GET /api/me — who is signed in and which data they allowed at sign-in.
// When nobody is signed in it says which domains may sign in (for the login page).

import {
  SESSION_COOKIE,
  allowedDomains,
  clearCookie,
  readSession,
  requireUser,
  workspaceOnly,
} from "../lib/session.js";
import { SCOPE_GA4, SCOPE_GSC, missingConfig } from "../lib/google-auth.js";
import { json } from "../lib/http.js";

export async function GET(request) {
  const signedOut = (headers = {}) =>
    json(
      { signedIn: false, allowedDomains: allowedDomains(), workspaceOnly: workspaceOnly(), configMissing: missingConfig() },
      200,
      headers
    );

  if (!readSession(request)) return signedOut();
  const g = await requireUser(request);
  if (!g.ok) return signedOut({ "Set-Cookie": clearCookie(SESSION_COOKIE) });

  return json(
    {
      signedIn: true,
      user: { email: g.user.email, name: g.user.name, picture: g.user.picture },
      access: { gsc: g.user.scopes.includes(SCOPE_GSC), ga4: g.user.scopes.includes(SCOPE_GA4) },
    },
    200,
    { "Set-Cookie": g.cookies }
  );
}
