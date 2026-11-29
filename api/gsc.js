// api/gsc.js
// POST /api/gsc — one page (up to 10,000 rows) of a Search Console export for a
// property the signed-in user can read. The browser calls it again with the
// returned nextStartRow until done, so big exports never hit Vercel's time or
// 4.5 MB response limits.
//
// Body: { siteUrl, startDate, endDate, dimensions: ["query","page",...],
//         searchType?: "web", dataState?: "all" | "final",
//         filters?: [{ dimension, operator, expression }], startRow?, rowLimit? }
// Returns: { columns, rows, nextStartRow }

import { requireUser } from "../lib/session.js";
import { isIsoDay, json, readJson, sameOrigin } from "../lib/http.js";
import { GSC_DIMENSIONS, GSC_SEARCH_TYPES, buildFilters, searchAnalytics } from "../lib/gsc-export.js";

const PAGE_MAX = 10000;

export async function POST(request) {
  if (!sameOrigin(request)) return json({ error: "Origin not allowed." }, 403);
  const g = await requireUser(request);
  if (!g.ok) return g.response;
  const reply = (obj, status = 200) => json(obj, status, { "Set-Cookie": g.cookies });

  const b = await readJson(request);
  if (!b.ok) return b.response;
  const q = b.body;

  const siteUrl = String(q.siteUrl || "").trim();
  if (!siteUrl) return reply({ error: "Choose a Search Console property." }, 400);
  if (!isIsoDay(q.startDate) || !isIsoDay(q.endDate)) return reply({ error: "Dates must be YYYY-MM-DD." }, 400);

  const dimensions = [...new Set((Array.isArray(q.dimensions) ? q.dimensions : []).filter((d) => GSC_DIMENSIONS.includes(d)))];
  const startRow = Math.max(0, Math.floor(Number(q.startRow) || 0));
  const rowLimit = Math.min(PAGE_MAX, Math.max(1, Math.floor(Number(q.rowLimit) || PAGE_MAX)));

  const body = {
    startDate: q.startDate,
    endDate: q.endDate,
    type: GSC_SEARCH_TYPES.includes(q.searchType) ? q.searchType : "web",
    dataState: q.dataState === "final" ? "final" : "all",
    dimensions,
    rowLimit,
    startRow,
  };
  const groups = buildFilters(q.filters);
  if (groups) body.dimensionFilterGroups = groups;

  let data;
  try {
    data = await searchAnalytics(g.accessToken, siteUrl, body);
  } catch (e) {
    return reply({ error: e.message }, [400, 403, 429].includes(e.status) ? e.status : 502);
  }

  const rows = (data.rows || []).map((r) => [
    ...(r.keys || []),
    r.clicks || 0,
    r.impressions || 0,
    +((r.ctr || 0) * 100).toFixed(2),
    +(r.position || 0).toFixed(2),
  ]);

  return reply({
    columns: [...dimensions, "clicks", "impressions", "ctr (%)", "position"],
    rows,
    nextStartRow: rows.length === rowLimit ? startRow + rowLimit : null,
  });
}
