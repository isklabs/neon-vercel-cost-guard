---
name: neon-vercel-cost-guard
description: >-
  Prevent Neon or Supabase Postgres quota exhaustion (CU-hours, egress, MAU,
  auto-pause) and runaway Vercel billing (Build CPU, Function Storage, ISR
  Writes, Fast Origin Transfer, Fluid CPU/Memory, Observability Events) when
  designing or editing Next.js App Router apps on Vercel. Use before
  implementing middleware, caching/ISR, cron jobs, analytics beacons, media
  proxies, telemetry, or database queries.
license: MIT
metadata:
  author: ISKLabs
  version: "1.1.0"
  repository: https://github.com/isklabs/neon-vercel-cost-guard
---

# Neon + Vercel Cost Guard (Also Works for Supabase)

Apply these rules **before** writing code that touches serverless Postgres (Neon or Supabase), caching/ISR, middleware, crons, analytics, media proxies, telemetry, or Vercel deployment config.

## 1. Keep Neon Asleep (Scale-to-Zero) & Cut Egress

- **Health checks must be DB-free:** Expose `/api/health/ping` returning `{ ok: true }` with `Cache-Control: no-store` and zero DB imports. Exclude it from middleware `matcher` and return early in middleware before any blocklist/redirect DB call.
- **No cold-start DB queries in middleware on hot paths:**
  - Never call Neon inside middleware for static assets, images, health pings, `/api/*`, or root `/`.
  - Any DB-backed status/degraded-mode probe called by middleware or `proxy.ts` — **even if restricted to crawler User-Agents** (e.g., `/api/catalog-status`) — must use a healthy TTL `>= 10m` (`s-maxage=600` + matching in-memory `PROBE_CACHE_MS`), never `60s`. Neon scale-to-zero needs 5 minutes of idle time, so a 60s probe hit by bots keeps compute awake 24/7 with zero human traffic.
  - Use long in-memory TTLs (`>= 60m` active, `6h-12h` empty/redirect maps) and a 5-minute error backoff so HTTP `402` / `53000` quota errors fail open without hammering Neon.
  - Prefer Vercel Edge WAF / Bot Protection over running bot/hotlink checks in `runtime: "nodejs"` middleware.
- **Protect read paths with a shared quota circuit breaker:**
  - `unstable_cache` does **not** cache rejected promises: during a Neon quota lockout (`SQLSTATE 53000` / HTTP `402`), every hit to cached catalog, detail, blog, typeahead, or status routes re-hits Postgres. Use a shared per-instance circuit breaker (`>= 5m` cooldown) that short-circuits to memory/Blob snapshots or safe empty fallbacks.
  - Short-circuit `dbRetry` helpers immediately on quota errors (`53000`/`402`) — retrying after 50–150 ms only doubles failed DB hits and log noise.
  - Keep the DB liveness probe (`/api/health`) **outside** the quota circuit breaker so uptime monitors detect recovery immediately.
  - In fallback handlers, never let a bare `catch {}` around a primary query fire a second doomed DB query without checking `isNeonQuotaError(err)` first.
- **Consolidate Vercel Crons onto shared wake windows:** Avoid `*/15 * * * *`, `0 * * * *`, or staggered hourly jobs (`01:00`, `02:00`, `03:00`). Group recurring crons onto shared UTC windows (e.g., `0 */4 * * *` or daily `0 4 * * *`) so Neon wakes only a few times per day instead of 24–96×/day. On **pre-traffic / zero-order sites** on Neon free tier, keep **all** crons on a single daily window (`0 4 * * *`) rather than `0 */4 * * *` (6 wakes/day × 5m scale-to-zero tail = ~15 CU-hours/month idle overhead before a single customer arrives); raise transactional crons back to `*/4` only once ads or orders start.
- **Protect write beacons from bots and instant bounces:**
  - Client view/analytics beacons must skip `doNotTrack`, `globalPrivacyControl`, `navigator.webdriver === true`, and hidden tabs; wait for visible dwell (`>= 3s`) before sending.
  - Server handlers must ignore bots, empty UAs, and `sec-fetch-site: cross-site`, and fail silently with backoff on Neon quota/connection errors.
- **Minimize SQL egress, write locks, and idle pool sockets:**
  - Name explicit columns in every `.select({...})`; never select TOAST bodies (`content`, large JSONB) for lists, cards, feeds, or sitemaps.
  - For singleton config reads, query read-first (`findUnique`) and only `upsert` when the row is missing (`null`) — `upsert({ update: {} })` still acquires write overhead on every cold cache miss.
  - Filter in SQL, bound queries with `.limit()`, and paginate admin lists.
  - On Vercel Fluid Compute + Neon Scale-to-Zero, keep Prisma `pg` pools lean (e.g., `max: 5`, `idleTimeoutMillis: 10_000`) so idle sockets release promptly, and use `sslmode=verify-full` to avoid `pg-connection-string` v3 warnings.
  - Keep Vercel function `regions` aligned with the Neon project region (e.g., `sin1` ↔ `aws-ap-southeast-1`, `iad1` ↔ `aws-us-east-1`).
  - Delete stale Neon preview branches after PRs merge.
  - **Isolate or monitor shared free-plan orgs:** Multiple Neon projects inside one free-plan org share the same monthly CU-hour and transfer quota — one noisy sibling app keeping compute awake can lock out every other project in the org.

## 2. Cut Vercel ISR, Cache & Compute Bills

- **Use explicit `force-static` + realistic ISR TTLs:**
  - Static info pages & article detail pages: `revalidate = 86400` (24h).
  - Listings, categories, tags, feeds, storefront home: `revalidate = 3600` (1h).
  - Sitemaps / `llms.txt`: `revalidate = 21600` (6h).
  - Keep explicit `Cache-Control: s-maxage=...` headers aligned with `revalidate`, and align `unstable_cache` TTLs with the page ISR TTL.
  - Precompute derived values (e.g., `readingMinutes(content)`) **inside** `unstable_cache` and drop raw heavy bodies before returning so entries stay well under Vercel's ~2 MB Data Cache ceiling.
  - On quota lockouts (`53000`/`402`), return retryable `503` + `Retry-After` + `no-store` on XML feeds (Merchant/RSS) instead of raw `500`s. On public API routes with `Vercel-CDN-Cache-Control` overrides in `vercel.json`, explicitly set `Vercel-CDN-Cache-Control: no-store` on error or empty-fallback responses so the Edge never caches an outage response.
- **Never nuke broad caches on narrow writes:**
  - Do not call `revalidatePath("/[slug]", "page")` for single-item edits.
  - Decouple cache tags by domain (e.g., affiliate/settings writes must NOT purge product/article tags; narrow edits only bust the affected slug tag).
  - Exclude unrelated hubs (e.g., `/deals` vs `/guides`) from content revalidation targets.
  - Guard all public `revalidateTag`/`revalidatePath` calls so creating, editing, deleting, or generating media for **non-published** (`draft` / `pending_review` / `scheduled`) items never busts public caches; do not duplicate service-layer invalidation inside route handlers or Server Actions.
  - Match `trailingSlash` settings in every `revalidatePath(...)` call.
- **Parallelize independent layout & page reads:** Run independent cached reads with `Promise.all(...)` instead of sequential `await`s.
- **Protect CDN image cache hit rates (free on Pro via Edge WAF):**
  - If images are pre-optimized in Blob/CDN, set `images: { unoptimized: true }`. If pulling raw third-party supplier/external CDNs, keep Next image optimization tuned with a long `minimumCacheTTL` (e.g., 30d) and trimmed `deviceSizes`/`imageSizes` instead of disabling optimization blindly.
  - Add **Vercel WAF** (included free in Pro up to 40 custom rules/project):
    - Enable `Bot Protection: challenge` + `AI Bots: deny` (AI Crawlers & AI Assistants; skip BotID Deep Analysis unless needed).
    - Always pair `Bot Protection: challenge` with a `Bypass` custom rule for non-browser endpoints (e.g., `/api/health`, `/api/health/ping`, `/api/cron/`, `/api/webhooks/`, `/api/catalog-status`, `/api/unsubscribe`, import/extension endpoints, `/feed`, `/feed.xml`, `/rss.xml`, `/sitemap.xml`, `/robots.txt`, `/llms.txt`).
    - Enforce cross-site image hotlink blocking (`path` starts with `/media/` or `/uploads/` + `sec-fetch-site = cross-site` + non-allowlisted `referer` → `deny`) at Edge WAF **before** narrowing response `Vary` to `Sec-Fetch-Site` only (never vary on `Referer` or `User-Agent`).
    - If the Vercel API/MCP token lacks firewall permissions, use the `vercel firewall` CLI (explicit human approval required before `publish`).
- **Gate OpenTelemetry behind an env flag:** Wrap `registerOTel()` in `src/instrumentation.ts` with `if (process.env.ENABLE_OTEL !== "true") return;` to avoid idle Observability Events charges when Traces / Observability Plus is not used.
- **Build & storage hygiene:**
  - Use `standard` (`fixed`) build machine (not `elastic`), `elasticConcurrencyEnabled: false`, and `concurrentBuilds: 1` unless build queues truly block releases.
  - Configure `ignoreCommand` to skip deploys on docs/non-app commits **and** `dependabot/*` branches:
    `case "$VERCEL_GIT_COMMIT_REF" in dependabot/*) exit 0;; esac; ...`
  - Set tight **Deployment Retention** at Team level (e.g., `1 day` preview/prod/canceled/errored, keep `10`) to curb Function Storage costs across every project.

## 3. Adapting for Supabase Postgres

Roughly 80% of the rules above (Vercel ISR/CDN TTL floors, `Vercel-CDN-Cache-Control`, WAF, `ignoreCommand`, analytics beacon guards, explicit SQL projections, `Promise.all`, and Vitest static tests) apply identically to **Supabase + Vercel**. Adjust only these database-specific rules:

- **Free-tier limits & wake strategy:** Supabase limits **egress**, **MAU**, **DB size**, and applies a **7-day inactivity auto-pause** (not CU-hours). Still avoid `*/15` polling, but keep **1 lightweight scheduled ping** (well under once/day) if you want to prevent 7-day auto-pause.
- **Quota / overload signals:** Trigger the shared read-side circuit breaker on HTTP `429` / `544`, `57014` (`statement_timeout`), and pool exhaustion — not only `53000` / `402`.
- **Pooler connection:** Use the **Supavisor transaction pooler** on `:6543` (disable prepared statements if required by your ORM).
- **Middleware auth trap:** Do not call `supabase.auth.getUser()` or `getSession()` in middleware on static assets, health pings, or public routes that do not require auth.
- **Storage double egress:** Never proxy **Supabase Storage** files through Next.js API routes (causes double egress + Fluid CPU billing); serve signed or public CDN URLs directly.

## 4. Pre-Implementation Checklist

Before finishing any change to a Neon/Supabase + Vercel app, verify:
1. Does this add a DB call on a public page render, middleware hot path, or health ping?
2. Does this shorten an ISR/`unstable_cache` TTL or broaden a `revalidateTag`/`revalidatePath`?
3. Are draft/non-published mutations and unrelated hubs excluded from public cache invalidation, with trailing slashes matching `next.config`?
4. Does this add a new cron outside an existing wake window?
5. Does this add unguarded client-to-DB POST beacons or unthrottled polling?
6. Are all DB reads explicitly column-projected, read-first for singletons, bounded, and parallelized (`Promise.all`) when independent?
7. Do `unstable_cache` read paths and feeds use a shared `>= 5m` quota circuit breaker (excluding `/api/health`), short-circuit `dbRetry` on `53000`/`402`, avoid second-query `catch {}` fallbacks, and return `Vercel-CDN-Cache-Control: no-store` on outage responses?
8. Are Vercel WAF rules (`Bot Protection: challenge` + `Bypass` non-browser + `AI Bots: deny` + hotlink `deny`), `Vary: Sec-Fetch-Site`, `ENABLE_OTEL` opt-in, `dependabot/*` skip, `standard` build machine, 1-day Deployment Retention, and static architecture regression tests (`revalidate` floors, `DEFAULT_COOLDOWN_MS`, DB-free `/api/health/ping`) in place?
