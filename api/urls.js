// api/urls.js
// POST /api/urls — metrics for a list of URLs over ONE date range. The browser
// reads the file / sitemap, sends the URLs, and calls this once per week or month
// for week-on-week and month-on-month reports.
//
//   { source: "gsc",   urls, siteUrl: "auto" | <property>, startDate, endDate, country? }
//   { source: "ga4",   urls, propertyId, startDate, endDate, mode: "landing" | "page", organicOnly? }
//   { source: "index", urls (max 50), siteUrl }
//
// Responses are compact so 25,000 URLs fit in one response: rows[i] belongs to
// urls[i] exactly as sent (null for an invalid URL).
//   gsc:   [-1]                                   no Search Console property for that site
//          [p, null]                              not checked (ran out of time)
//          [p, clicks, impressions, ctr, position|null]   p indexes `properties`
//   ga4:   null = no sessions | [sessions, activeUsers, newUsers, engagedSessions,
//                                views, engagementSeconds, keyEvents]
//   index: [indexed 1|0|-1, coverageState, lastCrawlTime]
//
// Every call uses the signed-in user's own Google token.

import { requireUser } from "../lib/session.js";
import { badRequest, deadline, isIsoDay, json, pool, readJson, sameOrigin } from "../lib/http.js";
import {
  indexMetricsByNormalizedUrl,
  listSites,
  normalizeCountry,
  normalizeForMatch,
  queryManyPageMetrics,
  resolveSiteForRequest,
  siteCoversUrl,
  siteHost,
} from "../lib/gsc.js";
import { pageTotalsAnyForm } from "../lib/gsc-export.js";
import { hostKey, isPropertyId, organicFilter, runReport } from "../lib/ga4.js";
import { inspectMany } from "../lib/url-inspection.js";

const MAX_URLS = 25000;
const MAX_INSPECT = 50;
const PER_URL_UP_TO = 60; // per property: up to this many URLs get one exact query each
const MAX_FALLBACK = 150; // per-URL retries for URLs a property-wide pull didn't contain
const GA4_INLIST_UP_TO = 4000; // path values; above this one property-wide pull is faster
const GA4_METRICS = [
  "sessions",
  "activeUsers",
  "newUsers",
  "engagedSessions",
  "screenPageViews",
  "userEngagementDuration",
  "keyEvents",
];
const isHttp = (u) => /^https?:\/\/\S+$/i.test(u);

export async function POST(request) {
  if (!sameOrigin(request)) return json({ error: "Origin not allowed." }, 403);
  const g = await requireUser(request);
  if (!g.ok) return g.response;
  const reply = (obj, status = 200) => json(obj, status, { "Set-Cookie": g.cookies });

  const b = await readJson(request, 4_000_000);
  if (!b.ok) return b.response;
  const q = b.body;

  const sent = (Array.isArray(q.urls) ? q.urls : []).map((u) => String(u || "").trim());
  const cap = q.source === "index" ? MAX_INSPECT : MAX_URLS;
  if (sent.length > cap) return reply({ error: `Too many URLs in one request (max ${cap.toLocaleString("en-US")}).` }, 400);
  const urls = [...new Set(sent.filter(isHttp))];
  if (!urls.length) return reply({ error: "No valid http(s) URLs were sent." }, 400);

  try {
    let out;
    if (q.source === "gsc") out = await gscStats(g.accessToken, urls, q);
    else if (q.source === "ga4") out = await ga4Stats(g.accessToken, urls, q);
    else if (q.source === "index") out = await indexStats(g.accessToken, urls, q);
    else return reply({ error: 'source must be "gsc", "ga4" or "index".' }, 400);
    const { byUrl, ...meta } = out;
    return reply({ ...meta, rows: sent.map((u) => (isHttp(u) ? byUrl.get(u) ?? null : null)) });
  } catch (e) {
    const status = [400, 403, 404, 429].includes(e.status) ? e.status : 502;
    return reply({ error: String(e.message || e) }, status);
  }
}

/* ======================= shared ======================= */

function sharedFirstFolder(urls) {
  let seg = null;
  for (const u of urls) {
    let parts;
    try {
      parts = new URL(u).pathname.split("/");
    } catch {
      return null;
    }
    if (parts.length < 3 || !parts[1]) return null;
    if (seg === null) seg = parts[1];
    else if (seg !== parts[1]) return null;
  }
  return seg ? `/${seg}/` : null;
}

/* ======================= Search Console ======================= */

// Every URL is read from its own site's property, so one list can mix sites.
function bestSiteFor(url, sites) {
  const lower = url.replace(/^https?:\/\/[^/]+/i, (m) => m.toLowerCase());
  let best = null;
  let bestScore = 0;
  for (const s of sites) {
    if (!siteCoversUrl(s, url)) continue;
    const score =
      s.type === "domain"
        ? 3000 // Domain property: covers www / non-www, http / https
        : lower.startsWith(s.siteUrl.toLowerCase())
          ? 2000 + s.siteUrl.length // exact scheme + host; the deepest prefix wins
          : 1000 - s.siteUrl.length; // same site, other scheme or www form
    if (score > bestScore) {
      best = s.siteUrl;
      bestScore = score;
    }
  }
  return best;
}

async function gscStats(token, urls, q) {
  if (!isIsoDay(q.startDate) || !isIsoDay(q.endDate)) throw badRequest("Dates must be YYYY-MM-DD.");
  const country = q.country ? normalizeCountry(q.country) : null;
  if (q.country && !country) throw badRequest(`Unrecognized country "${q.country}". Use a code like usa, ind or gbr.`);
  const t = deadline(50_000);

  const sites = await listSites(token);
  const readable = sites.filter((s) => s.canQuery);

  // A property picked in the form is used for the URLs it covers; otherwise each URL gets its own.
  const requested = q.siteUrl && q.siteUrl !== "auto" ? String(q.siteUrl) : null;
  let forced = null;
  if (requested) {
    forced = resolveSiteForRequest({ requested, envSite: null, sites, urls: [], autoDetect: false }).siteUrl;
    if (!forced) throw badRequest(`Your Google account can't read "${requested}" in Search Console.`);
  }

  const siteFor = new Map(); // url -> property
  for (const u of urls) {
    const s = forced ? (siteCoversUrl(forced, u) ? forced : null) : bestSiteFor(u, readable);
    if (s) siteFor.set(u, s);
  }
  const groups = new Map(); // property -> its URLs
  for (const [u, s] of siteFor) {
    if (!groups.has(s)) groups.set(s, []);
    groups.get(s).push(u);
  }
  const properties = [...groups.entries()]
    .map(([siteUrl, list]) => ({
      siteUrl,
      urls: list.length,
      mode: list.length <= PER_URL_UP_TO ? "one query per URL" : "property-wide pull",
    }))
    .sort((a, b) => b.urls - a.urls);

  const opts = { startDate: q.startDate, endDate: q.endDate, country: country || undefined };
  const found = new Map();
  const checked = new Set();
  const errors = [];

  const lookup = (siteUrl, list) =>
    pool(list, 6, async (u) => {
      if (t.left() < 4000) return;
      try {
        const m = await pageTotalsAnyForm(token, siteUrl, u, { ...opts, type: "web" });
        checked.add(u);
        if (m) found.set(u, m);
      } catch (e) {
        if (errors.length < 5) errors.push(`${u}: ${e.message}`);
      }
    });

  await pool(properties, 3, async (p) => {
    const list = groups.get(p.siteUrl);
    try {
      if (list.length <= PER_URL_UP_TO) return await lookup(p.siteUrl, list);
      if (t.left() < 15_000) return;
      const folder = sharedFirstFolder(list);
      const all = await queryManyPageMetrics(token, p.siteUrl, {
        ...opts,
        searchType: "web",
        ...(folder ? { pageContains: folder } : {}),
      });
      const norm = indexMetricsByNormalizedUrl(all);
      for (const u of list) {
        checked.add(u);
        const hit = all.get(u) || norm.get(normalizeForMatch(u));
        if (hit) found.set(u, hit);
      }
      const misses = list.filter((u) => !found.has(u)).slice(0, MAX_FALLBACK);
      if (misses.length && t.left() > 15_000) await lookup(p.siteUrl, misses);
    } catch (e) {
      errors.push(`${p.siteUrl}: ${e.message}`);
    }
  });

  const index = new Map(properties.map((p, i) => [p.siteUrl, i]));
  const byUrl = new Map();
  for (const u of urls) {
    const s = siteFor.get(u);
    if (!s) byUrl.set(u, [-1]);
    else if (!checked.has(u)) byUrl.set(u, [index.get(s), null]);
    else {
      const m = found.get(u);
      byUrl.set(u, m ? [index.get(s), m.clicks, m.impressions, m.ctr, m.position] : [index.get(s), 0, 0, 0, null]);
    }
  }

  return {
    source: "gsc",
    forced,
    properties,
    noAccess: [...new Set(urls.filter((u) => !siteFor.has(u)).map(siteHost))],
    matched: found.size,
    total: urls.length,
    partial: urls.some((u) => siteFor.has(u) && !checked.has(u)),
    errors,
    byUrl,
  };
}

/* ======================= GA4 ======================= */

function normPath(p) {
  let s = String(p || "");
  try {
    s = decodeURI(s);
  } catch {
    /* keep as-is */
  }
  return s.replace(/\/+$/, "") || "/";
}

function urlParts(u) {
  try {
    const x = new URL(u);
    return { host: hostKey(x.hostname), rawPath: x.pathname, path: normPath(x.pathname) };
  } catch {
    return { host: "", rawPath: "", path: "" };
  }
}

/** The forms GA4 may have stored a path in: encoded / decoded, with / without trailing slash. */
function pathForms(rawPath) {
  const out = new Set();
  const forms = [rawPath];
  try {
    forms.push(decodeURI(rawPath));
  } catch {
    /* ignore */
  }
  for (const f of forms) {
    if (!f) continue;
    const base = f.replace(/\/+$/, "") || "/";
    out.add(base);
    if (base !== "/") out.add(`${base}/`);
  }
  return out;
}

function addTo(map, key, m) {
  const cur = map.get(key);
  if (!cur) map.set(key, m.slice());
  else for (let i = 0; i < m.length; i++) cur[i] += m[i];
}

async function ga4Stats(token, urls, q) {
  if (!isPropertyId(q.propertyId)) throw badRequest("Choose a GA4 property.");
  if (!isIsoDay(q.startDate) || !isIsoDay(q.endDate)) throw badRequest("Dates must be YYYY-MM-DD.");
  const dim = q.mode === "page" ? "pagePath" : "landingPage";
  const t = deadline(50_000);

  const wanted = urls.map((url) => ({ url, ...urlParts(url) }));
  const values = new Set();
  for (const w of wanted) for (const v of pathForms(w.rawPath)) values.add(v);

  const byHostPath = new Map();
  const byPath = new Map();
  const hostsSeen = new Set();
  const warnings = new Set();
  let partial = false;

  const ingest = (data) => {
    const md = data.metadata || {};
    if (md.subjectToThresholding) warnings.add("GA4 hid some low-volume rows (thresholding), so a few URLs may show 0.");
    if (md.dataLossFromOtherRow) warnings.add('GA4 grouped some rows into "(other)" because the property has very many pages.');
    for (const r of data.rows || []) {
      const host = hostKey(r.dimensionValues[0].value);
      const path = normPath(r.dimensionValues[1].value);
      const m = r.metricValues.map((v) => Number(v.value) || 0);
      if (host) hostsSeen.add(host);
      addTo(byHostPath, `${host}|${path}`, m);
      addTo(byPath, path, m);
    }
  };

  const organic = q.organicOnly ? [organicFilter()] : [];
  const request = (filters, extra) =>
    runReport(token, q.propertyId, {
      dateRanges: [{ startDate: q.startDate, endDate: q.endDate }],
      dimensions: [{ name: "hostName" }, { name: dim }],
      metrics: GA4_METRICS.map((name) => ({ name })),
      ...(filters.length
        ? { dimensionFilter: filters.length === 1 ? filters[0] : { andGroup: { expressions: filters } } }
        : {}),
      ...extra,
    });

  let method;
  if (values.size <= GA4_INLIST_UP_TO) {
    method = "matched lists";
    const all = [...values];
    const chunks = [];
    for (let i = 0; i < all.length; i += 400) chunks.push(all.slice(i, i + 400));
    await pool(chunks, 3, async (vals) => {
      if (t.left() < 6000) {
        partial = true;
        return;
      }
      const inList = { filter: { fieldName: dim, inListFilter: { values: vals, caseSensitive: true } } };
      ingest(await request([inList, ...organic], { limit: 100000 }));
    });
  } else {
    method = "property-wide pull";
    const folder = sharedFirstFolder(urls);
    const filters = [...organic];
    if (folder) {
      filters.push({ filter: { fieldName: dim, stringFilter: { matchType: "CONTAINS", value: folder, caseSensitive: false } } });
    }
    let offset = 0;
    for (let i = 0; i < 20; i++) {
      if (t.left() < 8000) {
        partial = true;
        break;
      }
      const data = await request(filters, { limit: 100000, offset });
      ingest(data);
      const n = (data.rows || []).length;
      offset += n;
      if (!n || offset >= Number(data.rowCount || 0)) break;
    }
  }
  if (partial) warnings.add("Ran out of time before every URL was checked. Split the list into smaller files.");

  let matched = 0;
  const byUrl = new Map();
  for (const w of wanted) {
    // Match on host + path; a property with no hostName data is matched on path alone.
    const m = w.path && (byHostPath.get(`${w.host}|${w.path}`) || (hostsSeen.size === 0 ? byPath.get(w.path) : null));
    if (m) matched++;
    byUrl.set(w.url, m ? m.map((v, i) => (i === 6 ? +v.toFixed(2) : v)) : null);
  }

  return {
    source: "ga4",
    propertyId: q.propertyId,
    mode: dim,
    organicOnly: !!q.organicOnly,
    method,
    matched,
    total: urls.length,
    partial,
    warnings: [...warnings],
    byUrl,
  };
}

/* ======================= Index status ======================= */

async function indexStats(token, urls, q) {
  const siteUrl = String(q.siteUrl || "").trim();
  if (!siteUrl || siteUrl === "auto") throw badRequest("Index status needs a Search Console property.");
  const r = await inspectMany(token, siteUrl, urls, { maxInspections: MAX_INSPECT, concurrency: 5 });
  const byUrl = new Map();
  for (const u of urls) {
    const x = r.results.get(u);
    if (x) {
      byUrl.set(u, [x.indexed === true ? 1 : x.indexed === false ? 0 : -1, x.coverageState || x.error || "", x.lastCrawlTime || ""]);
    }
  }
  return { source: "index", siteUrl, checked: r.checked, rateLimited: r.rateLimited, byUrl };
}
