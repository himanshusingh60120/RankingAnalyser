// lib/http.js
// Helpers shared by every endpoint: JSON responses, size-capped body reading,
// a same-origin check for POSTs, a time budget, a bounded worker pool and
// readable Google API error messages.

export function json(obj, status = 200, headers = {}) {
  const h = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  for (const [k, v] of Object.entries(headers)) {
    if (v == null) continue;
    for (const one of Array.isArray(v) ? v : [v]) h.append(k, one);
  }
  return new Response(JSON.stringify(obj), { status, headers: h });
}

/** Read a JSON body with a size cap. Returns { ok:true, body } or { ok:false, response }. */
export async function readJson(request, maxBytes = 3_000_000) {
  let text;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: json({ error: "Could not read the request body." }, 400) };
  }
  if (text.length > maxBytes) return { ok: false, response: json({ error: "Request is too large." }, 413) };
  try {
    return { ok: true, body: text ? JSON.parse(text) : {} };
  } catch {
    return { ok: false, response: json({ error: "Invalid JSON body." }, 400) };
  }
}

/** Browser POSTs must come from this app's own pages (defence in depth on top of SameSite cookies). */
export function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return true; // non-browser client; the session cookie is still required
  try {
    const self = (request.headers.get("x-forwarded-host") || request.headers.get("host") || "").toLowerCase();
    return new URL(origin).host.toLowerCase() === self;
  } catch {
    return false;
  }
}

/** A run budget, so long jobs stop cleanly before Vercel's function time limit. */
export function deadline(ms) {
  const end = Date.now() + ms;
  return { left: () => end - Date.now() };
}

/** Run an async fn over items with bounded concurrency. */
export async function pool(items, size, fn) {
  const queue = items.slice();
  const workers = Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  });
  await Promise.all(workers);
}

export const isIsoDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));

/** Pull Google's own message out of an API or OAuth error body. */
export function googleMessage(text, status) {
  try {
    const j = JSON.parse(text);
    if (j.error && typeof j.error === "object" && j.error.message) return j.error.message;
    if (j.error_description) return j.error_description;
    if (typeof j.error === "string") return j.error;
  } catch {
    /* not JSON */
  }
  return `Google API error (HTTP ${status}).`;
}

export function badRequest(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}
