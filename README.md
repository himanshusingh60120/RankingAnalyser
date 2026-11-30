# Search data extractor — GSC + GA4

Internal tool. Sign in with a company Google account and pull Search Console and GA4
data for the properties **your own Google account** can access. Nobody can see a
property they don't already have access to in Search Console or GA4.

| Tool | What you get |
|---|---|
| **URL stats** | URLs from a CSV / Excel file, a pasted list, or a **sitemap** (pick one submitted in Search Console, or enter any sitemap URL on your sites; sitemap indexes let you choose which child sitemaps to read). Your columns are kept and, per URL, the tool adds Search Console clicks, impressions, CTR and position; GA4 sessions, users, engagement and key events; and optionally Google's index status. Each URL is read from **its own site's property**, so one list can mix sites. |
| **Search Console export** | Any property you can read; any mix of query / page / country / device / date / search appearance; page, query, country and device filters. |
| **GA4 export** | Landing pages, pages, channels, source / medium, countries, devices, daily trend, or custom dimensions + metrics. |

**Before every run the tool asks how to break the report down:** one total, **week on week**
(Monday to Sunday) or **month on month** (calendar months). Each week or month is queried
separately. Results show a chart of totals per period; select a period to drill into its rows,
with the change from the previous period. Tables sort by any column and can be filtered.

Downloads (built in the browser):
- **CSV** — one row per URL (or per data row), periods as column groups, plus change columns.
- **Excel** — the same, plus a long-format sheet (one row per URL per period, ready for
  pivot tables) and a totals-per-period sheet.
- **Summary** (URL stats, when Search Console is on) — the weekly *Search Performance by
  Language* report, saved as `Report - <date>.xlsx`:
  - **Summary sheet:** one row per sitemap, named by its language (`sitemap-ja.xml` → Japanese,
    `/de/sitemap.xml` → German, no code → English). It shows URLs in sitemap and indexed /
    unindexed URLs, then for each week: URLs with data, clicks, impressions, CTR and average
    position. GA4 sessions, engagement rate, views and key events are added when GA4 is on.
    A TOTAL row and a top-languages table for the latest week follow.
  - **One sheet per language:** every URL with its status and the same weekly figures, with
    the sitemap the URLs came from on row 2.
  - For a file or pasted list, URLs are grouped by a language folder in the path (`/ja/…`),
    and row 2 shows the file name.

---

## Who can sign in

Only verified Google accounts on these domains (change with `ALLOWED_DOMAINS`):

`kingsresearch.com, datademand.com, ondot.com, kingsglobal.com, kgv.ae, kingstechmedia.com, mediaofmedia.com, underratedclub.com`

By default the account must also be a **Google Workspace** account
(`REQUIRE_WORKSPACE_ACCOUNT=true`), which refuses personal Google accounts created with a
work address. If a domain doesn't run its email on Google Workspace, set it to `false`.
Refused sign-ins have their Google grant revoked straight away.

## How access works

- One Google consent screen asks for identity (email), **Search Console read-only** and
  **Analytics read-only**.
- The user's refresh token lives only inside an **encrypted, HttpOnly session cookie**
  (AES-256-GCM, key from `SESSION_SECRET`): never shown on screen, never sent to page
  JavaScript, never in a URL, not stored on the server.
- Every API call uses that user's own token, so Google itself enforces which properties
  they can read.
- Sitemaps can only be fetched from sites the user has a Search Console property for, so the
  server can't be used to fetch arbitrary addresses.
- Sign-out revokes the grant at Google.

---

## Setup

### 1. Google Cloud

1. **APIs & Services → Library** — enable: Google Search Console API, Google Analytics Admin
   API, Google Analytics Data API.
2. **OAuth consent screen**
   - *Internal* only works if every sign-in domain belongs to the same Google Workspace
     organisation as the Cloud project. Otherwise choose *External*.
   - *External + Testing*: each person must be added as a test user (max 100), and access
     expires after 7 days.
   - *External + In production*: no 7-day expiry; an "unverified app" screen shows until
     Google verifies the app.
   - Scopes: `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile`,
     `.../auth/webmasters.readonly`, `.../auth/analytics.readonly`.
3. **Credentials → OAuth client ID → Web application.** Authorized redirect URIs:
   `https://<your-app>.vercel.app/api/auth/callback` (and
   `http://localhost:3000/api/auth/callback` for `vercel dev`).

### 2. Vercel environment variables

| Variable | |
|---|---|
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | From the OAuth client |
| `GOOGLE_OAUTH_REDIRECT_URI` | `https://<your-app>.vercel.app/api/auth/callback` |
| `SESSION_SECRET` | 32+ random characters: `node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"` |
| `ALLOWED_DOMAINS` | Optional, defaults to the eight domains above |
| `REQUIRE_WORKSPACE_ACCOUNT` | Optional, default `true` |
| `SESSION_HOURS` | Optional, default `12` |

No build step and no npm dependencies.

---

## API

All endpoints except sign-in need the session cookie; POSTs must come from the app's own pages.

| Endpoint | |
|---|---|
| `GET /api/auth/login`, `GET /api/auth/callback`, `POST /api/auth/logout` | Sign-in, domain check, sign-out |
| `GET /api/me` | Who is signed in and which access they granted |
| `GET /api/properties` | Search Console sites + GA4 properties the user can read (`?streams=1`: GA4 only, with each property's website host) |
| `GET /api/sitemaps?site=` | Sitemaps submitted in Search Console for a property |
| `POST /api/sitemaps` | Read one sitemap: an index (child sitemaps) or a URL set (up to 20,000 URLs) |
| `POST /api/gsc` | One page (≤10,000 rows) of a Search Console export for one date range |
| `POST /api/ga4` | One page (≤10,000 rows) of a GA4 report for one date range |
| `POST /api/urls` | Per-URL stats for one date range: `source` = `gsc`, `ga4` or `index` (compact rows aligned to the URLs sent) |

Week-on-week and month-on-month reports are the browser calling these once per period.
The summary download is built in the browser from the same URL stats data; it needs no extra API calls.

## Files

```
index.html             the app: sign-in, three tools, breakdown dialog, drill-down results,
                       file reading, CSV / Excel export and the summary report (SheetJS)
api/auth/login.js      start Google sign-in (state cookie)
api/auth/callback.js   finish sign-in: state check, token exchange, domain check, session cookie
api/auth/logout.js     revoke + clear session
api/me.js              current user
api/properties.js      properties the user can read
api/sitemaps.js        submitted sitemaps; read a sitemap
api/gsc.js             Search Console export (paged)
api/ga4.js             GA4 export (paged)
api/urls.js            URL stats (gsc / ga4 / index), each URL from its own site's property
lib/session.js         encrypted cookie session, domain allowlist, token refresh
lib/google-auth.js     OAuth: consent URL, code exchange, refresh, revoke, ID-token checks
lib/ga4.js             GA4 Admin + Data API, report presets
lib/gsc-export.js      raw Search Analytics queries, filters, per-URL lookup, submitted sitemaps
lib/sitemap.js         download + parse sitemaps (index / URL set, gzip), redirect-safe
lib/gsc.js             (from the old repo) property list, URL-to-property matching, property-wide page pull
lib/url-inspection.js  (from the old repo) URL Inspection API
lib/http.js            JSON responses, body limits, same-origin check, pool, deadlines
```

## Limits and things to know

- **25,000 unique URLs per run.** Per property, up to 60 URLs get one exact query each;
  above that, one property-wide page pull matched on URL (www / trailing slash tolerant),
  plus per-URL retries for up to 150 misses.
- **Periods:** up to 26 weeks or 16 months per run. Each period is a separate query, so long
  week-on-week runs on big lists take a few minutes; the progress bar shows where it is.
- **Sitemaps:** up to 20,000 URLs per sitemap file are read; a sitemap index lists up to
  5,000 child sitemaps.
- **Index status:** 50 URLs per call, 2,000 per run (Google allows 2,000 per property per day).
- **Indexed, in the summary,** means the URL recorded impressions in at least one period of the
  report, the same definition as the old weekly report. It is not the URL Inspection verdict.
- **Search Console exports with the query dimension** leave out anonymized queries, so totals
  are lower than the Search Console charts.
- **GA4 URL matching** is on host + path (query strings ignored; www, trailing slash and
  encoded / decoded paths matched). "Auto" picks each URL's GA4 property by matching its host
  to the property's web stream.
- **Dates:** presets end yesterday; "full weeks" end on the most recent Sunday and "full months"
  on the last day of the previous month. Search Console uses Pacific Time; GA4 uses the
  property's time zone.
- Each function call has a 60-second budget (`vercel.json`) and Vercel caps responses at
  4.5 MB, which is why big jobs are paged and split from the browser.
