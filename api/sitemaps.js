// api/sitemaps.js
// GET  /api/sitemaps?site=<property>  -> sitemaps submitted in Search Console for that property
// POST /api/sitemaps { url }          -> read one sitemap:
//        an index  -> { kind: "index",  sitemaps: [{ loc, lastmod }] }
//        a URL set -> { kind: "urlset", count, truncated, urls: [[loc, lastmod], ...] }
// Only sitemaps on sites the user has a Search Console property for can be read.

import { requireUser } from "../lib/session.js";
import { json, readJson, sameOrigin } from "../lib/http.js";
import { listSites, siteCoversUrl } from "../lib/gsc.js";
import { listSubmittedSitemaps } from "../lib/gsc-export.js";
import { fetchSitemap } from "../lib/sitemap.js";

const MAX_URLS_RETURNED = 20000; // keeps the response under Vercel's 4.5 MB limit

export async function GET(request) {
  const g = await requireUser(request);
  if (!g.ok) return g.response;
  const reply = (obj, status = 200) => json(obj, status, { "Set-Cookie": g.cookies });

  const site = new URL(request.url).searchParams.get("site") || "";
  if (!site) return reply({ error: "Choose a Search Console property." }, 400);
  try {
    return reply({ site, sitemaps: await listSubmittedSitemaps(g.accessToken, site) });
  } catch (e) {
    return reply({ error: e.message }, [400, 403, 404].includes(e.status) ? e.status : 502);
  }
}

export async function POST(request) {
  if (!sameOrigin(request)) return json({ error: "Origin not allowed." }, 403);
  const g = await requireUser(request);
  if (!g.ok) return g.response;
  const reply = (obj, status = 200) => json(obj, status, { "Set-Cookie": g.cookies });

  const b = await readJson(request, 20_000);
  if (!b.ok) return b.response;
  const url = String(b.body.url || "").trim();
  if (!/^https?:\/\/\S+$/i.test(url)) return reply({ error: "Enter a full sitemap URL starting with https://." }, 400);

  try {
    const sites = (await listSites(g.accessToken)).filter((s) => s.canQuery);
    const isAllowed = (u) => sites.some((s) => siteCoversUrl(s, u));
    const sm = await fetchSitemap(url, isAllowed);

    if (sm.kind === "index") {
      return reply({ url: sm.url, kind: "index", sitemaps: sm.entries.slice(0, 5000) });
    }
    return reply({
      url: sm.url,
      kind: "urlset",
      count: sm.entries.length,
      truncated: sm.entries.length > MAX_URLS_RETURNED,
      urls: sm.entries.slice(0, MAX_URLS_RETURNED).map((e) => [e.loc, e.lastmod]),
    });
  } catch (e) {
    return reply({ error: e.message }, [400, 403, 413, 422].includes(e.status) ? e.status : 502);
  }
}
