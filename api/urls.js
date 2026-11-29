// api/urls.js
// POST /api/urls — metrics for a list of URLs. The browser reads the uploaded
// CSV / Excel file and sends only the URLs. One source per call, so each gets
// its own time budget and the browser runs them side by side:
//
//   { source: "gsc",   urls, siteUrl: "auto" | <property>, startDate, endDate, country? }
//   { source: "ga4",   urls, propertyId, startDate, endDate, mode: "landing" | "page", organicOnly? }
//   { source: "index", urls (max 50), siteUrl }        -> URL Inspection (index status)
//
// Every call uses the signed-in user's own Google token: a property they can't
// access simply errors, so nobody can read data they don't already have.

import { requireUser } from "../lib/session.js";
import { badRequest, deadline, isIsoDay, json, pool, readJson, sameOrigin } from "../lib/http.js";
import {
  indexMetricsByNormalizedUrl,
  listSites,
  normalizeCountry,
  normalizeForMatch,
  queryManyPageMetrics,
  resolveSiteForRequest,
} from "../lib/gsc.js";
import { pageTotalsAnyForm } from "../lib/gsc-export.js";
import { hostKey, isPropertyId, organicFilter, runReport } from "../lib/ga4.js";
import { inspectMany } from "../lib/url-inspection.js";

const MAX_URLS = 5000;
const MAX_INSPECT = 50;
const PER_URL_UP_TO = 60; // up to this many URLs: one exact query each; above: one property-wide pull
const MAX_FALLBACK = 150; // per-URL retries for URLs the property-wide pull didn't contain
const GA4_METRICS = [
  "sessions",
  "activeUsers",
  "newUsers",
  "engagedSessions",
  "screenPageViews",
  "userEngagementDuration",
  "keyEvents",
  "eventCount",
];

export async function POST(request) {
  if (!sameOrigin(request)) return json({ error: "Origin not allowed." }, 403);
  const g = await requireUser(request);
  if (!g.ok) return g.response;
  const reply = (obj, status = 200) => json(obj, status, { "Set-Cookie": g.cookies });

  const b = await readJson(request, 2_000_000);
  if (!b.ok) return b.response;
  const q = b.body;

  const urls = [
    ...new Set(
      (Array.isArray(q.urls) ? q.urls : [])
        .map((u) => String(u || "").trim())
        .filter((u) => /^https?:\/\/\S+$/i.test(u))
    ),
  ];
  const cap = q.source === "index" ? MAX_INSPECT : MAX_URLS;
  if (!urls.length) return reply({ error: "No valid http(s) URLs were sent." }, 400);
  if (urls.length > cap) return reply({ error: `Too many URLs in one request (max ${cap}).` }, 400);

  try {
    if (q.source === "gsc") return reply(await gscStats(g.accessToken, urls, q));
    if (q.source === "ga4") return reply(await ga4Stats(g.accessToken, urls, q));
    if (q.source === "index") return reply(await indexStats(g.accessToken, urls, q));
    return reply({ error: 'source must be "gsc", "ga4" or "index".' }, 400);
  } catch (e) {
    const status = [400, 403, 404, 429].includes(e.status) ? e.status : 502;
    return reply({ error: String(e.message || e) }, status);
  }
}

/* ======================= Search Console ======================= */

async function gscStats(token, urls, q) {
  if (!isIsoDay(q.startDate) || !isIsoDay(q.endDate)) throw badRequest("Dates must be YYYY-MM-DD.");
  const country = q.country ? normalizeCountry(q.country) : null;
  if (q.country && !country) throw badRequest(`Unrecognized country "${q.country}". Use a code like usa, ind or gbr.`);
  const t = deadline(50_000);

  // Which property: the one chosen, or the one that covers most of these URLs.
  const sites = await listSites(token);
  const requested = q.siteUrl && q.siteUrl !== "auto" ? String(q.siteUrl) : null;
  const picked = resolveSiteForRequest({ requested, envSite: null, sites, urls, autoDetect: true });
  if (!picked.siteUrl) {
    throw badRequest(
      picked.reason === "no-access"
        ? `Your Google account can't read "${requested}" in Search Console.`
        : "None of your Search Console properties covers these URLs. Choose a property instead of auto-detect."
    );
  }
  const siteUrl = picked.siteUrl;
  const found = new Map();
  const errors = [];

  const lookup = (list) =>
    pool(list, 8, async (u) => {
      if (t.left() < 4000) return;
      try {
        const m = await pageTotalsAnyForm(token, siteUrl, u, {
          startDate: q.startDate,
          endDate: q.endDate,
          type: "web",
          country: country || undefined,
        });
        if (m) found.set(u, m);
      } catch (e) {
        if (errors.length < 5) errors.push(`${u}: ${e.message}`);
      }
    });

  let mode;
  if (urls.length <= PER_URL_UP_TO) {
    mode = "one query per URL";
    await lookup(urls);
  } else {
    mode = "property-wide pull";
    const folder = sharedFirstFolder(urls); // e.g. "/report/" narrows the pull when every URL shares it
    const all = await queryManyPageMetrics(token, siteUrl, {
      startDate: q.startDate,
      endDate: q.endDate,
      searchType: "web",
      country: country || undefined,
      ...(folder ? { pageContains: folder } : {}),
    });
    const norm = indexMetricsByNormalizedUrl(all);
    for (const u of urls) {
      const hit = all.get(u) || norm.get(normalizeForMatch(u));
      if (hit) found.set(u, hit);
    }
    const misses = urls.filter((u) => !found.has(u)).slice(0, MAX_FALLBACK);
    if (misses.length && t.left() > 15_000) await lookup(misses);
  }

  return {
    source: "gsc",
    siteUrl,
    siteReason: picked.reason,
    mode,
    matched: found.size,
    total: urls.length,
    partial: t.left() < 4000,
    errors,
    results: urls.map((url) => {
      const m = found.get(url);
      return m
        ? { url, found: true, clicks: m.clicks, impressions: m.impressions, ctr: m.ctr, position: m.position }
        : { url, found: false };
    }),
  };
}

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
  const all = [...values];
  const chunks = [];
  for (let i = 0; i < all.length; i += 400) chunks.push(all.slice(i, i + 400));

  const byHostPath = new Map();
  const byPath = new Map();
  const hostsSeen = new Set();
  const warnings = new Set();
  let skipped = 0;

  await pool(chunks, 3, async (vals) => {
    if (t.left() < 6000) {
      skipped += vals.length;
      return;
    }
    const filters = [{ filter: { fieldName: dim, inListFilter: { values: vals, caseSensitive: true } } }];
    if (q.organicOnly) filters.push(organicFilter());
    const data = await runReport(token, q.propertyId, {
      dateRanges: [{ startDate: q.startDate, endDate: q.endDate }],
      dimensions: [{ name: "hostName" }, { name: dim }],
      metrics: GA4_METRICS.map((name) => ({ name })),
      dimensionFilter: filters.length === 1 ? filters[0] : { andGroup: { expressions: filters } },
      limit: 100000,
    });
    const md = data.metadata || {};
    if (md.subjectToThresholding) warnings.add("GA4 hid some low-volume rows (thresholding), so a few URLs may show no data.");
    if (md.dataLossFromOtherRow) warnings.add('GA4 grouped some rows into "(other)" because the property has very many pages.');
    for (const r of data.rows || []) {
      const host = hostKey(r.dimensionValues[0].value);
      const path = normPath(r.dimensionValues[1].value);
      const m = r.metricValues.map((v) => Number(v.value) || 0);
      if (host) hostsSeen.add(host);
      addTo(byHostPath, `${host}|${path}`, m);
      addTo(byPath, path, m);
    }
  });
  if (skipped) warnings.add("Ran out of time before every URL was checked. Split the list into smaller files.");

  let matched = 0;
  const results = wanted.map((w) => {
    const m =
      w.path &&
      (byHostPath.get(`${w.host}|${w.path}`) ||
        (hostsSeen.size === 0 ? byPath.get(w.path) : null)); // property without hostName data: match on path
    if (!m) return { url: w.url, found: false };
    matched++;
    const [sessions, activeUsers, newUsers, engagedSessions, views, engagementSec, keyEvents, eventCount] = m;
    return {
      url: w.url,
      found: true,
      sessions,
      activeUsers,
      newUsers,
      engagedSessions,
      engagementRate: sessions ? +((engagedSessions / sessions) * 100).toFixed(2) : 0,
      avgEngagementSec: sessions ? +(engagementSec / sessions).toFixed(1) : 0,
      views,
      keyEvents: +keyEvents.toFixed(2),
      eventCount,
    };
  });

  return {
    source: "ga4",
    propertyId: q.propertyId,
    mode: dim,
    organicOnly: !!q.organicOnly,
    matched,
    total: urls.length,
    warnings: [...warnings],
    results,
  };
}

/* ======================= Index status ======================= */

async function indexStats(token, urls, q) {
  const siteUrl = String(q.siteUrl || "").trim();
  if (!siteUrl || siteUrl === "auto") throw badRequest("Index status needs a Search Console property.");
  const r = await inspectMany(token, siteUrl, urls, { maxInspections: MAX_INSPECT, concurrency: 5 });
  return {
    source: "index",
    siteUrl,
    checked: r.checked,
    rateLimited: r.rateLimited,
    results: urls.map((url) => {
      const x = r.results.get(url);
      if (!x) return { url, checked: false };
      return {
        url,
        checked: true,
        indexed: x.indexed,
        coverageState: x.coverageState || x.error || "",
        lastCrawlTime: x.lastCrawlTime || "",
      };
    }),
  };
}
