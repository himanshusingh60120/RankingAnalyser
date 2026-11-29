// lib/gsc-export.js
// Search Console queries the original lib/gsc.js didn't cover:
//   - searchAnalytics(): raw query, any mix of dimensions + filters (property exports)
//   - pageTotalsAnyForm(): one URL's totals, matching www / non-www, http / https and
//     trailing-slash variants in a single call (used for short URL lists)
//   - listSubmittedSitemaps(): sitemaps submitted for a property
// lib/gsc.js (copied unchanged from the old repo) still provides property discovery,
// URL-to-property matching and the property-wide page pull.

import { googleMessage } from "./http.js";
import { normalizeCountry } from "./gsc.js";

export const GSC_DIMENSIONS = ["query", "page", "country", "device", "date", "searchAppearance"];
export const GSC_SEARCH_TYPES = ["web", "image", "video", "news", "discover", "googleNews"];
const OPERATORS = ["contains", "notContains", "equals", "notEquals", "includingRegex", "excludingRegex"];
const FILTERABLE = ["query", "page", "country", "device", "searchAppearance"];
const API = "https://searchconsole.googleapis.com/webmasters/v3/sites/";

async function gscFetch(accessToken, siteUrl, path, body) {
  const r = await fetch(`${API}${encodeURIComponent(siteUrl)}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  if (!r.ok) {
    const err = new Error(
      r.status === 403
        ? `Your Google account has no Search Console access to "${siteUrl}". ${googleMessage(text, r.status)}`
        : googleMessage(text, r.status)
    );
    err.status = r.status;
    throw err;
  }
  return text ? JSON.parse(text) : {};
}

export const searchAnalytics = (accessToken, siteUrl, body) =>
  gscFetch(accessToken, siteUrl, "/searchAnalytics/query", body);

/** Form filters [{ dimension, operator, expression }] -> dimensionFilterGroups, or null. */
export function buildFilters(filters) {
  const out = [];
  for (const f of Array.isArray(filters) ? filters : []) {
    const dimension = String((f && f.dimension) || "");
    let expression = String((f && f.expression) || "").trim();
    if (!expression || !FILTERABLE.includes(dimension)) continue;
    if (dimension === "country") expression = normalizeCountry(expression) || expression.toLowerCase();
    if (dimension === "device") expression = expression.toUpperCase();
    const fallbackOp = dimension === "country" || dimension === "device" ? "equals" : "contains";
    const operator = OPERATORS.includes(f.operator) ? f.operator : fallbackOp;
    out.push({ dimension, operator, expression });
  }
  return out.length ? [{ groupType: "and", filters: out }] : null;
}

const escapeRe = (s) => String(s).replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");

/**
 * Totals for one page URL, tolerant of the usual form differences between an
 * uploaded URL and the form Search Console stored. Returns null when the
 * property recorded no impressions for it.
 */
export async function pageTotalsAnyForm(accessToken, siteUrl, pageUrl, { startDate, endDate, type = "web", country } = {}) {
  const x = new URL(pageUrl);
  const host = x.hostname.toLowerCase().replace(/^www\./, "");
  const encoded = x.pathname.replace(/\/+$/, "");
  let decoded = encoded;
  try {
    decoded = decodeURI(encoded);
  } catch {
    /* keep encoded */
  }
  const paths = [...new Set([encoded, decoded])].map(escapeRe).join("|");
  const expression = `^https?://(www\\.)?${escapeRe(host)}(${paths})/?${escapeRe(x.search)}$`;

  const filters = [{ dimension: "page", operator: "includingRegex", expression }];
  if (country) filters.push({ dimension: "country", operator: "equals", expression: country });

  const data = await searchAnalytics(accessToken, siteUrl, {
    startDate,
    endDate,
    type,
    dataState: "all", // include fresh data, like the GSC UI
    dimensions: [],
    dimensionFilterGroups: [{ groupType: "and", filters }],
    rowLimit: 1,
  });
  const r = (data.rows || [])[0];
  // Google answers a filter that matches nothing with an all-zero row: that is "no data".
  if (!r || !r.impressions) return null;
  return {
    clicks: r.clicks || 0,
    impressions: r.impressions || 0,
    ctr: +((r.ctr || 0) * 100).toFixed(2),
    position: +(r.position || 0).toFixed(1),
  };
}

/** Sitemaps submitted in Search Console for a property. */
export async function listSubmittedSitemaps(accessToken, siteUrl) {
  const data = await gscFetch(accessToken, siteUrl, "/sitemaps");
  return (data.sitemap || [])
    .map((s) => ({
      path: s.path,
      isIndex: !!s.isSitemapsIndex,
      lastDownloaded: s.lastDownloaded || "",
      errors: Number(s.errors) || 0,
      warnings: Number(s.warnings) || 0,
      submitted: (s.contents || []).reduce((n, c) => n + (Number(c.submitted) || 0), 0),
    }))
    .filter((s) => s.path)
    .sort((a, b) => a.path.localeCompare(b.path));
}
