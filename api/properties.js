// api/properties.js
// GET /api/properties            -> the Search Console sites and GA4 properties that
//                                   the signed-in user's own Google account can read
// GET /api/properties?streams=1  -> GA4 only, plus each property's website host
//                                   (used to match an uploaded URL list to its property)

import { requireUser } from "../lib/session.js";
import { SCOPE_GA4, SCOPE_GSC } from "../lib/google-auth.js";
import { listSites } from "../lib/gsc.js";
import { listGa4Properties, listWebStreamHosts } from "../lib/ga4.js";
import { deadline, json, pool } from "../lib/http.js";

const message = (e) => String((e && e.message) || e);

export async function GET(request) {
  const g = await requireUser(request);
  if (!g.ok) return g.response;

  const streams = new URL(request.url).searchParams.get("streams") === "1";
  const hasGsc = g.user.scopes.includes(SCOPE_GSC);
  const hasGa4 = g.user.scopes.includes(SCOPE_GA4);

  const gscJob = streams
    ? Promise.resolve(null)
    : hasGsc
      ? listSites(g.accessToken).then((sites) => ({ sites }), (e) => ({ sites: [], error: message(e) }))
      : Promise.resolve({ sites: [], error: "Search Console access was not granted at sign-in." });

  const ga4Job = hasGa4
    ? listGa4Properties(g.accessToken).then((properties) => ({ properties }), (e) => ({ properties: [], error: message(e) }))
    : Promise.resolve({ properties: [], error: "Google Analytics access was not granted at sign-in." });

  const [gsc, ga4] = await Promise.all([gscJob, ga4Job]);

  if (streams && ga4.properties.length) {
    const t = deadline(25_000);
    await pool(ga4.properties, 8, async (p) => {
      if (t.left() < 1000) return;
      try {
        p.hosts = await listWebStreamHosts(g.accessToken, p.propertyId);
      } catch {
        p.hosts = null;
      }
    });
  }

  return json(
    {
      ...(gsc ? { gsc: { granted: hasGsc, ...gsc } } : {}),
      ga4: { granted: hasGa4, ...ga4 },
    },
    200,
    { "Set-Cookie": g.cookies }
  );
}
