// lib/session.js
// The signed-in session is an encrypted, HttpOnly cookie (AES-256-GCM, key
// derived from SESSION_SECRET). It holds the user's email and their own Google
// refresh token. Page JavaScript can't read it and no token is ever shown on
// screen or put in a URL.
//
// Who may sign in:
//   ALLOWED_DOMAINS            comma-separated; defaults to the eight company domains below
//   REQUIRE_WORKSPACE_ACCOUNT  "true" (default) = only Google Workspace-managed accounts.
//                              Refuses personal Google accounts created with a work address.
//                              Set "false" only if one of the domains doesn't use Google Workspace.
//   SESSION_HOURS              hours before a fresh sign-in is required (default 12)

import crypto from "node:crypto";
import { refreshAccessToken } from "./google-auth.js";
import { json } from "./http.js";

export const SESSION_COOKIE = "__Host-gx_session";
export const STATE_COOKIE = "__Host-gx_state";

const DEFAULT_DOMAINS = [
  "kingsresearch.com",
  "datademand.com",
  "ondot.com",
  "kingsglobal.com",
  "kgv.ae",
  "kingstechmedia.com",
  "mediaofmedia.com",
  "underratedclub.com",
];

export function allowedDomains() {
  const fromEnv = String(process.env.ALLOWED_DOMAINS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
  return fromEnv.length ? fromEnv : DEFAULT_DOMAINS;
}

export function workspaceOnly() {
  return String(process.env.REQUIRE_WORKSPACE_ACCOUNT || "true").toLowerCase() !== "false";
}

function sessionHours() {
  const h = Number(process.env.SESSION_HOURS);
  return Number.isFinite(h) && h > 0 ? Math.min(h, 24 * 30) : 12;
}

/** Decide whether these Google ID-token claims may sign in. */
export function checkIdentity(c) {
  const email = String(c.email || "").trim().toLowerCase();
  const domain = email.includes("@") ? email.split("@").pop() : "";
  const verified = c.email_verified === true || c.email_verified === "true";
  if (!email || !verified) return { ok: false, reason: "unverified", email };
  if (!allowedDomains().includes(domain)) return { ok: false, reason: "domain", email };
  // `hd` is only present on Google Workspace accounts. Without it Google is not
  // the authority for the address (e.g. a personal account made with a work email).
  if (workspaceOnly() && !c.hd) return { ok: false, reason: "workspace", email };
  return { ok: true, email, domain };
}

/* ---------------- encryption ---------------- */

function key() {
  const s = process.env.SESSION_SECRET || "";
  if (s.length < 32) throw new Error("SESSION_SECRET is missing or shorter than 32 characters.");
  return crypto.createHash("sha256").update(s).digest();
}

export function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64url");
}

export function unseal(value) {
  try {
    const buf = Buffer.from(String(value || ""), "base64url");
    if (buf.length < 29) return null;
    const d = crypto.createDecipheriv("aes-256-gcm", key(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8"));
  } catch {
    return null; // tampered, wrong key, or no cookie
  }
}

/* ---------------- cookies ---------------- */

export function getCookie(request, name) {
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

export function setCookie(name, value, maxAgeSec) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`;
}

export const clearCookie = (name) => setCookie(name, "", 0);

/* ---------------- session ---------------- */

export function createSession({ email, name, picture, tokens }) {
  const now = Date.now();
  return {
    e: email,
    n: name || "",
    p: picture || "",
    rt: tokens.refresh_token,
    at: tokens.access_token,
    ax: now + (Number(tokens.expires_in) || 3600) * 1000,
    sc: String(tokens.scope || "").split(/\s+/).filter(Boolean),
    iat: now,
    exp: now + sessionHours() * 3600 * 1000,
  };
}

export function readSession(request) {
  const s = unseal(getCookie(request, SESSION_COOKIE));
  if (!s || !s.e || !s.rt || !s.exp || Date.now() > s.exp) return null;
  // Re-checked on every request: removing a domain from ALLOWED_DOMAINS signs its users out.
  if (!allowedDomains().includes(String(s.e).split("@").pop())) return null;
  return s;
}

export function sessionCookie(s) {
  return setCookie(SESSION_COOKIE, seal(s), (s.exp - Date.now()) / 1000);
}

/**
 * Gate for every data endpoint.
 *   { ok:true, user, accessToken, cookies }  — add `cookies` as Set-Cookie on the response
 *   { ok:false, response }                   — return as-is (401)
 */
export async function requireUser(request) {
  const signedOut = (error) => ({
    ok: false,
    response: json({ error, code: "auth" }, 401, { "Set-Cookie": clearCookie(SESSION_COOKIE) }),
  });

  const s = readSession(request);
  if (!s) return signedOut("Not signed in.");

  const cookies = [];
  if (!s.at || Date.now() > (s.ax || 0) - 60_000) {
    try {
      const t = await refreshAccessToken(s.rt);
      s.at = t.access_token;
      s.ax = Date.now() + (Number(t.expires_in) || 3600) * 1000;
      if (t.refresh_token) s.rt = t.refresh_token;
      cookies.push(sessionCookie(s));
    } catch {
      return signedOut("Your Google sign-in has expired or was revoked. Please sign in again.");
    }
  }
  return {
    ok: true,
    user: { email: s.e, name: s.n, picture: s.p, scopes: s.sc || [] },
    accessToken: s.at,
    cookies,
  };
}
