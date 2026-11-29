// lib/ga4.js
// Google Analytics 4 with the signed-in user's own token:
//   - list the properties they can read (Admin API accountSummaries)
//   - each property's website host (Admin API dataStreams) for auto-matching uploads
//   - run reports (Data API runReport)
// The Google Cloud project must have "Google Analytics Admin API" and
// "Google Analytics Data API" enabled.

import { googleMessage } from "./http.js";

const ADMIN = "https://analyticsadmin.googleapis.com/v1beta";
const DATA = "https://analyticsdata.googleapis.com/v1beta";

async function call(url, accessToken, body) {
  const r = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  if (!r.ok) {
    const err = new Error(googleMessage(text, r.status));
    err.status = r.status;
    throw err;
  }
  return text ? JSON.parse(text) : {};
}

export const isPropertyId = (v) => /^\d{3,20}$/.test(String(v || ""));

/** "https://www.Example.com/x" | "www.example.com" -> "example.com" */
export function hostKey(u) {
  const raw = String(u || "").trim();
  if (!raw) return "";
  try {
    return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Every GA4 property the user can read, with its account name. */
export async function listGa4Properties(accessToken) {
  const out = [];
  let pageToken = "";
  for (let i = 0; i < 25; i++) {
    const u = new URL(`${ADMIN}/accountSummaries`);
    u.searchParams.set("pageSize", "200");
    if (pageToken) u.searchParams.set("pageToken", pageToken);
    const data = await call(u, accessToken);
    for (const a of data.accountSummaries || []) {
      for (const p of a.propertySummaries || []) {
        out.push({
          propertyId: String(p.property || "").split("/")[1] || "",
          displayName: p.displayName || "",
          account: a.displayName || "",
          type: p.propertyType || "",
        });
      }
    }
    pageToken = data.nextPageToken || "";
    if (!pageToken) break;
  }
  return out
    .filter((p) => p.propertyId)
    .sort((a, b) => a.account.localeCompare(b.account) || a.displayName.localeCompare(b.displayName));
}

/** Hosts of a property's web data streams, e.g. ["kingsresearch.com"]. */
export async function listWebStreamHosts(accessToken, propertyId) {
  const data = await call(`${ADMIN}/properties/${propertyId}/dataStreams?pageSize=50`, accessToken);
  return (data.dataStreams || [])
    .map((s) => s.webStreamData && s.webStreamData.defaultUri)
    .filter(Boolean)
    .map(hostKey)
    .filter(Boolean);
}

export const runReport = (accessToken, propertyId, body) =>
  call(`${DATA}/properties/${propertyId}:runReport`, accessToken, body);

/* ---------------- report presets ---------------- */

const TRAFFIC = ["sessions", "activeUsers", "newUsers", "engagedSessions", "engagementRate", "keyEvents"];

export const GA4_PRESETS = {
  landing: {
    dimensions: ["landingPage"],
    metrics: ["sessions", "activeUsers", "newUsers", "engagedSessions", "engagementRate", "averageSessionDuration", "screenPageViews", "keyEvents"],
  },
  pages: {
    dimensions: ["pagePath", "pageTitle"],
    metrics: ["screenPageViews", "activeUsers", "userEngagementDuration", "eventCount", "keyEvents"],
  },
  channels: { dimensions: ["sessionDefaultChannelGroup"], metrics: TRAFFIC },
  sourceMedium: { dimensions: ["sessionSource", "sessionMedium"], metrics: TRAFFIC },
  countries: { dimensions: ["country"], metrics: TRAFFIC },
  devices: { dimensions: ["deviceCategory"], metrics: TRAFFIC },
  daily: { dimensions: ["date"], metrics: ["sessions", "activeUsers", "newUsers", "screenPageViews", "engagementRate", "keyEvents"] },
};

export const organicFilter = () => ({
  filter: {
    fieldName: "sessionDefaultChannelGroup",
    stringFilter: { matchType: "EXACT", value: "Organic Search" },
  },
});

/** Optional "Organic Search only" + "path contains" filters, AND-ed. */
export function buildFilter({ organicOnly, pathField, pathContains }) {
  const exprs = [];
  if (organicOnly) exprs.push(organicFilter());
  if (pathContains) {
    exprs.push({
      filter: {
        fieldName: pathField || "landingPage",
        stringFilter: { matchType: "CONTAINS", value: pathContains, caseSensitive: false },
      },
    });
  }
  if (!exprs.length) return null;
  return exprs.length === 1 ? exprs[0] : { andGroup: { expressions: exprs } };
}

/* ---------------- shaping ---------------- */

const isRate = (name) => /Rate$/.test(name);
const fmtDate = (s) => (/^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : s);

function num(value, name) {
  const x = Number(value);
  if (!Number.isFinite(x)) return value;
  if (isRate(name)) return +(x * 100).toFixed(2); // ratios -> %
  return Number.isInteger(x) ? x : +x.toFixed(2);
}

/** runReport response -> { columns, rows } with rows as arrays (compact for big exports). */
export function shapeRows(data) {
  const dims = (data.dimensionHeaders || []).map((h) => h.name);
  const mets = (data.metricHeaders || []).map((h) => h.name);
  const columns = [...dims, ...mets.map((m) => (isRate(m) ? `${m} (%)` : m))];
  const rows = (data.rows || []).map((r) => [
    ...(r.dimensionValues || []).map((v, i) => (dims[i] === "date" ? fmtDate(v.value) : v.value)),
    ...(r.metricValues || []).map((v, i) => num(v.value, mets[i])),
  ]);
  return { columns, rows };
}
