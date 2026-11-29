// lib/google-auth.js
// Google sign-in (OpenID Connect) plus offline, read-only access to Search
// Console and GA4. One consent screen asks for: who you are (openid email
// profile), Search Console read-only and Analytics read-only.
//
// Each person signs in with their OWN Google account, so every API call runs
// with their token and they only ever see the properties that account can read.
//
// Env: GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET,
//      GOOGLE_OAUTH_REDIRECT_URI  e.g. https://<your-app>.vercel.app/api/auth/callback

import { googleMessage } from "./http.js";

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

export const SCOPE_GSC = "https://www.googleapis.com/auth/webmasters.readonly";
export const SCOPE_GA4 = "https://www.googleapis.com/auth/analytics.readonly";
const SCOPES = ["openid", "email", "profile", SCOPE_GSC, SCOPE_GA4];

/** Env vars that must exist before anyone can sign in (names only, never values). */
export function missingConfig() {
  const out = [];
  if (!process.env.GOOGLE_OAUTH_CLIENT_ID) out.push("GOOGLE_OAUTH_CLIENT_ID");
  if (!process.env.GOOGLE_OAUTH_CLIENT_SECRET) out.push("GOOGLE_OAUTH_CLIENT_SECRET");
  if (String(process.env.SESSION_SECRET || "").length < 32) out.push("SESSION_SECRET (32+ characters)");
  return out;
}

export function redirectUri(request) {
  return process.env.GOOGLE_OAUTH_REDIRECT_URI || new URL("/api/auth/callback", request.url).toString();
}

export function buildAuthUrl({ state, redirect, workspaceOnly }) {
  const p = new URLSearchParams({
    client_id: process.env.GOOGLE_OAUTH_CLIENT_ID,
    redirect_uri: redirect,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    include_granted_scopes: "true",
    prompt: "select_account consent", // always returns a refresh token; lets people pick their work account
    state,
  });
  // UI hint only: the account chooser shows Google Workspace accounts. The server still checks.
  if (workspaceOnly) p.set("hd", "*");
  return `${AUTH_ENDPOINT}?${p}`;
}

async function tokenCall(params) {
  const r = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_OAUTH_CLIENT_ID,
      client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
      ...params,
    }),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(googleMessage(text, r.status));
  return JSON.parse(text);
}

export const exchangeCode = (code, redirect) =>
  tokenCall({ code, redirect_uri: redirect, grant_type: "authorization_code" });

export const refreshAccessToken = (refreshToken) =>
  tokenCall({ refresh_token: refreshToken, grant_type: "refresh_token" });

/** Revoke a grant (sign-out, or a refused sign-in). Best effort. */
export async function revokeToken(token) {
  if (!token) return;
  try {
    await fetch(REVOKE_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
    });
  } catch {
    /* ignore */
  }
}

/**
 * Read the ID token's claims. The token arrives straight from Google's token
 * endpoint over HTTPS, authenticated with our client secret, which Google's
 * OpenID docs accept in place of a signature check. Issuer, audience and
 * expiry are still checked.
 */
export function idTokenClaims(idToken) {
  const part = String(idToken || "").split(".")[1];
  if (!part) throw new Error("Google did not return an ID token.");
  const c = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  if (!["https://accounts.google.com", "accounts.google.com"].includes(c.iss)) throw new Error("ID token issuer mismatch.");
  if (c.aud !== process.env.GOOGLE_OAUTH_CLIENT_ID) throw new Error("ID token audience mismatch.");
  if (!c.exp || c.exp * 1000 < Date.now() - 60_000) throw new Error("ID token expired.");
  return c;
}
