// lib/sitemap.js
// Download and read one XML sitemap: a sitemap index (list of sitemaps) or a
// URL set (list of pages). Plain XML or gzip. No dependencies.
//
// The caller passes isAllowed(url): only sitemaps on a site the signed-in user
// has a Search Console property for are fetched (checked again after every
// redirect), so the app can't be used to fetch arbitrary addresses.

import { gunzipSync } from "node:zlib";

const MAX_BYTES = 45 * 1024 * 1024; // sitemap protocol max is 50 MB uncompressed
const TIMEOUT_MS = 25_000;
const UA = "Mozilla/5.0 (compatible; SearchDataExtractor/2.0)";

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };

function unescapeXml(s) {
  return s
    .replace(/&(amp|lt|gt|quot|apos);/g, (m) => ENTITIES[m])
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function tagText(block, tag) {
  const plain = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i"));
  const m = plain || block.match(new RegExp(`<[\\w-]+:${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</[\\w-]+:${tag}>`, "i"));
  if (!m) return "";
  return unescapeXml(m[1].replace(/^\s*<!\[CDATA\[/, "").replace(/\]\]>\s*$/, "").trim());
}

/** Parse sitemap XML text -> { kind: "index" | "urlset" | "unknown", entries: [{ loc, lastmod }] } */
export function parseSitemapXml(xml) {
  const isIndex = /<(?:[\w-]+:)?sitemapindex[\s>]/i.test(xml);
  const blockRe = isIndex
    ? /<(?:[\w-]+:)?sitemap[\s>][\s\S]*?<\/(?:[\w-]+:)?sitemap>/gi
    : /<(?:[\w-]+:)?url[\s>][\s\S]*?<\/(?:[\w-]+:)?url>/gi;
  const entries = [];
  for (const m of xml.matchAll(blockRe)) {
    const loc = tagText(m[0], "loc");
    if (loc) entries.push({ loc, lastmod: tagText(m[0], "lastmod") });
  }
  return { kind: entries.length ? (isIndex ? "index" : "urlset") : "unknown", entries };
}

export async function fetchSitemap(url, isAllowed) {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    let u;
    try {
      u = new URL(current);
    } catch {
      throw httpError(400, "That isn't a valid URL.");
    }
    if (!/^https?:$/.test(u.protocol)) throw httpError(400, "Only http(s) sitemap URLs are supported.");
    if (!isAllowed(u.toString())) {
      throw httpError(403, `Your account has no Search Console property for ${u.hostname}, so its sitemap can't be read here.`);
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(u, {
        redirect: "manual",
        signal: ctrl.signal,
        headers: { "User-Agent": UA, Accept: "application/xml,text/xml;q=0.9,*/*;q=0.8" },
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get("location");
        if (!loc) throw httpError(502, "The sitemap URL redirects without saying where to.");
        current = new URL(loc, u).toString();
        continue;
      }
      if (!res.ok) throw httpError(502, `The site answered HTTP ${res.status} for this sitemap.`);

      let body = Buffer.from(await res.arrayBuffer());
      if (body[0] === 0x1f && body[1] === 0x8b) {
        try {
          body = gunzipSync(body, { maxOutputLength: MAX_BYTES });
        } catch {
          throw httpError(413, "The compressed sitemap is too large or damaged.");
        }
      }
      if (body.length > MAX_BYTES) throw httpError(413, "The sitemap is larger than 45 MB.");

      const parsed = parseSitemapXml(body.toString("utf8"));
      if (parsed.kind === "unknown") {
        throw httpError(422, "That address didn't return a sitemap (no <url> or <sitemap> entries).");
      }
      return { url: u.toString(), ...parsed };
    } catch (e) {
      if (e.status) throw e;
      throw httpError(502, e.name === "AbortError" ? "The sitemap took too long to download." : `Couldn't download the sitemap: ${e.message}`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw httpError(502, "The sitemap URL redirected too many times.");
}
