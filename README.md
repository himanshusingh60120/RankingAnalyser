# Search Data Extractor — GSC + GA4

Internal tool. Sign in with a company Google account and pull Search Console and GA4
data for the properties **your own Google account** can access. Nobody can see a
property they don't already have access to in Search Console or GA4.

| Tab | What you get |
|---|---|
| **URL list stats** | Upload a CSV / Excel file of URLs (or paste them). Your columns are kept and, per URL, the tool adds Search Console clicks, impressions, CTR and average position; GA4 sessions, users, engagement and key events; and (optional) Google's index status. The Search Console property is auto-detected from the URLs; the GA4 property is pre-selected by matching the website. |
| **Search Console export** | Any property you can read; any mix of query / page / country / device / date / search appearance; page, query, country and device filters; fresh or final data. |
| **GA4 export** | Landing pages, pages, channels, source / medium, countries, devices, daily trend, or custom dimensions + metrics. Optional "Organic Search only" and "page path contains". |

Results preview in the page and download as CSV or Excel (built in the browser).

---

## Who can sign in

Only verified Google accounts on these domains (change with `ALLOWED_DOMAINS`):

`kingsresearch.com, datademand.com, ondot.com, kingsglobal.com, kgv.ae, kingstechmedia.com, mediaofmedia.com, underratedclub.com`

By default the account must also be a **Google Workspace** account
(`REQUIRE_WORKSPACE_ACCOUNT=true`). That refuses personal Google accounts that were created
with a work email address — Google isn't the authority for those, so the address may no
longer belong to the person. If one of the domains doesn't run its email on Google Workspace,
set it to `false`.

Refused sign-ins have their Google grant revoked straight away.

## How access works

- One Google consent screen asks for: identity (email), **Search Console read-only** and
  **Analytics read-only**.
- The user's refresh token is stored only inside an **encrypted, HttpOnly session cookie**
  (AES-256-GCM, key from `SESSION_SECRET`). It is never shown on screen, never sent to page
  JavaScript, never put in a URL, and not stored on the server.
- Every API call uses that user's own token, so Google itself enforces which properties
  they can read.
- Sign-out revokes the grant at Google.

---

## Setup

### 1. Google Cloud

1. Open (or create) a Google Cloud project.
2. **APIs & Services → Library** — enable all three:
   - Google Search Console API
   - Google Analytics Admin API
   - Google Analytics Data API
3. **OAuth consent screen** (Google Auth Platform → Branding / Audience / Data access):
   - **User type.** *Internal* only works if every sign-in domain belongs to the same Google
     Workspace organisation as this Cloud project (e.g. they are secondary domains of one
     Workspace). If they are separate Workspace organisations, choose *External*.
   - **External + Testing:** add each person as a test user (max 100). Google expires their
     access after 7 days, so they sign in again weekly.
   - **External + In production:** no 7-day expiry. Until Google verifies the app, users see an
     "unverified app" screen and new users are capped at 100. Apply for verification for the
     two read-only scopes to remove both.
   - **Data access / scopes:** `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile`,
     `.../auth/webmasters.readonly`, `.../auth/analytics.readonly`.
   - If a domain's Workspace admin restricts third-party apps, they need to allow this OAuth
     client in Admin console → Security → API controls.
4. **Credentials → Create credentials → OAuth client ID → Web application.**
   Authorized redirect URIs:
   - `https://<your-app>.vercel.app/api/auth/callback`
   - `http://localhost:3000/api/auth/callback` (for `vercel dev`)

### 2. Vercel

Deploy this as a **new Vercel project** (new repo, or a new branch of the old repo set as the
project's production branch). Keep `ranking-analyser.vercel.app` running separately — the
tracking Sheet's weekly rank check calls its `/api/brief`.

Environment variables (see `.env.example`):

| Variable | |
|---|---|
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | From step 1.4 |
| `GOOGLE_OAUTH_REDIRECT_URI` | `https://<your-app>.vercel.app/api/auth/callback` |
| `SESSION_SECRET` | 32+ random characters (`openssl rand -base64 48`) |
| `ALLOWED_DOMAINS` | Optional — defaults to the eight domains above |
| `REQUIRE_WORKSPACE_ACCOUNT` | Optional — default `true` |
| `SESSION_HOURS` | Optional — default `12` |

No build step and no npm dependencies.

### 3. Check

Open the app → **Sign in with Google**. The top line shows how many Search Console and GA4
properties your account can read. If one of them shows an API error, the matching API from
step 1.2 isn't enabled yet.

---

## API

All endpoints except the sign-in ones need the session cookie; POSTs must come from the app's
own pages.

| Endpoint | |
|---|---|
| `GET /api/auth/login` | Starts Google sign-in |
| `GET /api/auth/callback` | Google returns here; domain check; sets the session |
| `POST /api/auth/logout` | Revokes the grant, clears the session |
| `GET /api/me` | Who is signed in and which access they granted |
| `GET /api/properties` | Search Console sites + GA4 properties the user can read (`?streams=1`: GA4 only, with each property's website host) |
| `POST /api/gsc` | One page (≤10,000 rows) of a Search Console export — the page pages through `nextStartRow` |
| `POST /api/ga4` | One page (≤10,000 rows) of a GA4 report — the page pages through `nextOffset` |
| `POST /api/urls` | Per-URL stats: `source` = `gsc`, `ga4` or `index` |

## Files

```
index.html              the app: sign-in, three tabs, file reading and CSV/Excel export (SheetJS)
api/auth/login.js       start Google sign-in (state cookie)
api/auth/callback.js    finish sign-in: state check, token exchange, domain check, session cookie
api/auth/logout.js      revoke + clear session
api/me.js               current user
api/properties.js       properties the user can read
api/gsc.js              Search Console export (paged)
api/ga4.js              GA4 export (paged)
api/urls.js             URL list stats (gsc / ga4 / index)
lib/session.js          encrypted cookie session, domain allowlist, token refresh
lib/google-auth.js      OAuth: consent URL, code exchange, refresh, revoke, ID-token checks
lib/ga4.js              GA4 Admin + Data API, report presets
lib/gsc-export.js       raw Search Analytics queries, filters, per-URL lookup that tolerates URL variants
lib/gsc.js              (unchanged from the old repo) property list, auto-detect, property-wide page pull
lib/url-inspection.js   (unchanged from the old repo) URL Inspection API
lib/http.js             JSON responses, body limits, same-origin check, pool, deadlines
```

## Limits and things to know

- **5,000 unique URLs per run** on URL list stats. Up to 60 URLs: one exact Search Console query
  per URL. Above that: one property-wide page pull, matched on URL (www / trailing slash
  tolerant), plus per-URL retries for up to 150 misses.
- **Index status:** 50 URLs per call, 2,000 per property per day (Google's limit).
- **Search Console exports with the query dimension** leave out anonymized queries, so totals
  are lower than the GSC charts. Search Console also caps how many rows the API returns for
  very large properties.
- **GA4 URL matching** is on host + path (query strings ignored; www, trailing slash and
  encoded / decoded paths matched). "Landing page" counts sessions that started on the URL;
  "Any page view" counts sessions and views that included it. Active users are summed across
  URL variants, so they can slightly overcount.
- **GA4 quota:** each property has a daily token quota; the GA4 export shows what's left.
- **Dates:** presets end yesterday. Search Console dates are Pacific Time; GA4 uses the
  property's time zone.
- Each function call has a 60-second budget (`vercel.json`). Big exports are paged from the
  browser, so they never hit that limit or Vercel's 4.5 MB response limit.
