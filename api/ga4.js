// api/ga4.js
// POST /api/ga4 — one page (up to 10,000 rows) of a GA4 report for a property
// the signed-in user can read. The browser pages through with nextOffset.
//
// Body: { propertyId, startDate, endDate,
//         preset?: "landing"|"pages"|"channels"|"sourceMedium"|"countries"|"devices"|"daily"|"custom",
//         dimensions?: "a,b" | [], metrics?: "x,y" | [],   (custom only; max 9 / 10)
//         organicOnly?: bool, pathContains?: "/report/", offset?, limit? }
// Returns: { columns, rows, rowCount, nextOffset, warnings, quota }

import { requireUser } from "../lib/session.js";
import { isIsoDay, json, readJson, sameOrigin } from "../lib/http.js";
import { GA4_PRESETS, buildFilter, isPropertyId, runReport, shapeRows } from "../lib/ga4.js";

const PAGE_MAX = 10000;
const FIELD = /^[A-Za-z][A-Za-z0-9_:]*$/;
const PATH_FIELDS = /^(landingPage|landingPagePlusQueryString|pagePath|pagePathPlusQueryString)$/;

const list = (v) =>
  (Array.isArray(v) ? v : String(v || "").split(","))
    .map((s) => String(s).trim())
    .filter(Boolean);

export async function POST(request) {
  if (!sameOrigin(request)) return json({ error: "Origin not allowed." }, 403);
  const g = await requireUser(request);
  if (!g.ok) return g.response;
  const reply = (obj, status = 200) => json(obj, status, { "Set-Cookie": g.cookies });

  const b = await readJson(request);
  if (!b.ok) return b.response;
  const q = b.body;

  if (!isPropertyId(q.propertyId)) return reply({ error: "Choose a GA4 property." }, 400);
  if (!isIsoDay(q.startDate) || !isIsoDay(q.endDate)) return reply({ error: "Dates must be YYYY-MM-DD." }, 400);

  let dimensions;
  let metrics;
  if (q.preset && q.preset !== "custom") {
    const p = GA4_PRESETS[q.preset];
    if (!p) return reply({ error: `Unknown report "${q.preset}".` }, 400);
    ({ dimensions, metrics } = p);
  } else {
    dimensions = list(q.dimensions);
    metrics = list(q.metrics);
    if (!metrics.length) return reply({ error: "Add at least one metric." }, 400);
    if (dimensions.length > 9 || metrics.length > 10) {
      return reply({ error: "GA4 allows up to 9 dimensions and 10 metrics per report." }, 400);
    }
    const bad = [...dimensions, ...metrics].filter((n) => !FIELD.test(n));
    if (bad.length) return reply({ error: `Invalid field name(s): ${bad.join(", ")}` }, 400);
  }

  const offset = Math.max(0, Math.floor(Number(q.offset) || 0));
  const limit = Math.min(PAGE_MAX, Math.max(1, Math.floor(Number(q.limit) || PAGE_MAX)));
  const filter = buildFilter({
    organicOnly: q.organicOnly === true,
    pathField: dimensions.find((d) => PATH_FIELDS.test(d)),
    pathContains: String(q.pathContains || "").trim(),
  });

  const body = {
    dateRanges: [{ startDate: q.startDate, endDate: q.endDate }],
    dimensions: dimensions.map((name) => ({ name })),
    metrics: metrics.map((name) => ({ name })),
    orderBys: dimensions.includes("date")
      ? [{ dimension: { dimensionName: "date" }, desc: false }]
      : [{ metric: { metricName: metrics[0] }, desc: true }],
    limit,
    offset,
    returnPropertyQuota: true,
  };
  if (filter) body.dimensionFilter = filter;

  let data;
  try {
    data = await runReport(g.accessToken, q.propertyId, body);
  } catch (e) {
    return reply({ error: e.message }, [400, 403, 429].includes(e.status) ? e.status : 502);
  }

  const { columns, rows } = shapeRows(data);
  const rowCount = Number(data.rowCount) || 0;
  const next = offset + rows.length;

  const md = data.metadata || {};
  const warnings = [];
  if (md.subjectToThresholding) warnings.push("GA4 hid some low-volume rows (thresholding from Google signals).");
  if (md.dataLossFromOtherRow) warnings.push('GA4 grouped some rows into "(other)" because this report has too many distinct values.');
  if (Array.isArray(md.samplingMetadatas) && md.samplingMetadatas.length) warnings.push("GA4 sampled this report.");

  const pq = data.propertyQuota || {};
  return reply({
    columns,
    rows,
    rowCount,
    nextOffset: rows.length && next < rowCount ? next : null,
    warnings,
    quota: pq.tokensPerDay ? { tokensPerDayRemaining: pq.tokensPerDay.remaining } : null,
  });
}
