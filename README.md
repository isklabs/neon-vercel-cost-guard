# Neon + Vercel Cost Guard

> **Preventive AI agent skill & production engineering playbook** to stop Neon Postgres quota exhaustion (`SQLSTATE 53000` / `HTTP 402`), Supabase egress/overload spikes, and runaway Vercel billing (Fluid CPU, ISR Writes, Fast Origin Transfer, Build CPU, Function Storage, Observability Events) **before** code hits production. **Works for both Neon + Vercel and Supabase + Vercel** (see [Adapting for Supabase](#adapting-for-supabase)).

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Stack: Next.js + Neon / Supabase + Vercel](https://img.shields.io/badge/Stack-Next.js%20%7C%20Neon%20%2F%20Supabase%20%7C%20Vercel-000000.svg)](https://vercel.com)
[![Agent Skill: SKILL.md v1.1.0](https://img.shields.io/badge/Agent%20Skill-SKILL.md%20v1.1.0-blue.svg)](./skills/neon-vercel-cost-guard/SKILL.md)

---

## Why This Exists (Real Production Post-Mortem)

In a live Next.js App Router + Prisma + Neon + Vercel production storefront (~1,200 products), a combination of small, common defaults silently burned through the entire monthly free database quota and kept the site returning errors:

| Symptom Observed in Production | Root Cause | Fix Enforced by This Skill |
| --- | --- | --- |
| **110.30 CU-hours** / 438.9 active hours in 22 days | A single `*/15 * * * *` cron + staggered hourly crons prevented Neon scale-to-zero | Consolidated all 15 crons into 6 shared UTC wake windows (`0 */4 * * *` / `0 4,12,20 * * *` / `0 4 * * *`) — **96×/day → 6×/day (~93% less cron-induced active time)** |
| **4,700+ repeated `53000` errors** across PDPs, listings, blog, and feeds | Next.js `unstable_cache` **does not cache rejected promises** — every visitor/crawler re-hit Postgres during quota lockout | Shared per-instance **read-side quota circuit breaker** (5-min cooldown) + fallback to memory/Blob snapshots + `dbRetry` short-circuit on `53000`/`402` |
| **5.30 GB egress** nearing monthly ceiling | Unprojected blog list queries pulling full Markdown bodies + duplicate fallback queries inside bare `catch {}` blocks | Explicit `.select({...})` projections, precomputing `readingMinutes` **inside** `unstable_cache` then dropping raw `content`, and quota checks before fallback reads |
| Cold cache misses issuing unnecessary writes | `storeSettings.upsert({ update: {} })` executed write locks even when the row existed | Read-first singleton pattern: `findUnique` first, `upsert` only when missing (`null`) |
| Unnecessary Vercel Build CPU & preview bloat | `dependabot/*` branches triggered full preview builds | `ignoreCommand` script skipping `dependabot/*` and docs/test-only commits |
| Unprotected origin & image optimization spend | Missing Edge WAF rules (`configured: false`) | Free Vercel Pro WAF setup: `Bot Protection: challenge`, `AI Bots: deny`, non-browser `Bypass` rule, and cross-site hotlink `deny` |

---

## Architecture Overview

```mermaid
flowchart LR
    Client["Browser / Crawler / Monitor"] --> WAF["Vercel Edge WAF<br/>(Bot Challenge + AI Bots Deny<br/>+ Non-Browser Bypass + Hotlink Deny)"]
    WAF -->|"GET /api/health/ping"| Ping["DB-Free Ping<br/>(Cache-Control: no-store)"]
    WAF -->|"Public Pages / Feeds / API"| CDN["Vercel Edge CDN<br/>(ISR + s-maxage +<br/>Vercel-CDN-Cache-Control)"]
    CDN -->|"Cache Miss"| App["Next.js App Router<br/>(Fluid Compute)"]
    App --> Breaker{"Shared Quota Circuit Breaker<br/>(>= 5m cooldown on 53000 / 402)"}
    Breaker -->|"Open"| Fallback["Memory / Blob Snapshot<br/>or 503 + Retry-After"]
    Breaker -->|"Closed"| Pool["Lean pg Pool<br/>(max: 5, idle: 10s,<br/>sslmode=verify-full)"]
    Pool --> Neon["Neon Postgres<br/>(Scale-to-Zero,<br/>same region as Vercel)"]
    Crons["Consolidated Vercel Crons<br/>(6 shared UTC windows/day)"] --> App
```

---

## How It Complements Official Skills

| Skill | Role |
| --- | --- |
| [`vercel-labs/agent-skills` (`vercel-optimize`)](https://github.com/vercel-labs/agent-skills) | **Reactive audits** driven by live Vercel CLI metrics & billing data |
| [`neondatabase/agent-skills`](https://github.com/neondatabase/agent-skills) | General Neon Postgres operations (branching, pooling, SQL) |
| **`neon-vercel-cost-guard` (this repo)** | **Preventive guardrails before writing code** — stops `53000`/`402` lockouts, cron wake storms, `unstable_cache` retry amplification, Data Cache bloat, and unguarded beacons |

Use them together: **prevent** regressions with `neon-vercel-cost-guard`, then **audit** live traffic with `vercel-optimize`.

---

## Installation

### Option 1: Install as an Agent Skill (Claude Code, Antigravity, Cursor, Windsurf, etc.)

```bash
npx skills add isklabs/neon-vercel-cost-guard
```

### Option 2: Manual Copy

Copy [`skills/neon-vercel-cost-guard/SKILL.md`](./skills/neon-vercel-cost-guard/SKILL.md) into your global or project skill directory:

- Global (cross-project): `~/.agents/skills/neon-vercel-cost-guard/SKILL.md`
- Per-repo (shared with team & CI): `.agents/skills/neon-vercel-cost-guard/SKILL.md`

### Option 3: Enforce in CI (Recommended)

Drop the included templates straight into your Next.js repository:

- [`examples/db-quota.ts`](./examples/db-quota.ts) — strict TypeScript shared read/write quota circuit breaker (zero `any`, zero dependencies).
- [`examples/vercel-ignore-build.sh`](./examples/vercel-ignore-build.sh) — `vercel.json` `ignoreCommand` skipping `dependabot/*` + docs/test-only commits.
- [`examples/architecture.cost-guard.test.ts`](./examples/architecture.cost-guard.test.ts) — Vitest static guardrail suite locking in `revalidate` floors, cooldown TTLs, DB-free health pings, and build-skip rules.

---

## Full Guardrail Breakdown

### 1. Keep Neon Asleep (Scale-to-Zero) & Cut Egress

- **DB-free liveness probe**: expose `/api/health/ping` returning `{ ok: true }` with `Cache-Control: no-store` and zero DB imports. Keep `/api/health` DB-backed and **outside** the quota circuit breaker so recovery is detected immediately.
- **No middleware DB queries on hot paths**: exclude static assets, images, health pings, `/api/*`, and `/` from DB-hitting middleware.
- **Shared read-side quota circuit breaker**: short-circuit `unstable_cache` read paths, `dbRetry` helpers, and secondary `catch {}` fallbacks on `SQLSTATE 53000` / HTTP `402`.
- **Consolidated cron wake windows**: align recurring crons to shared UTC hours (e.g., `0 */4 * * *` and `0 4 * * *`) rather than `*/15` or staggered hourly jobs.
- **Guarded analytics beacons**:
  - Client: skip `navigator.webdriver`, `doNotTrack`, `globalPrivacyControl`, and hidden tabs; wait for `>= 3s` visible dwell.
  - Server: reject empty UAs, bot UAs, and `sec-fetch-site: cross-site`; fail silently on quota errors.
- **Explicit projections, read-first singletons, and lean pools**:
  - Always project `.select({...})` columns and bound reads with `.limit()`.
  - Prefer `findUnique` before `upsert` for singleton settings rows.
  - On Fluid Compute + Neon Scale-to-Zero, use lean pools (`max: 5`, `idleTimeoutMillis: 10_000`) and `sslmode=verify-full`.
  - Match Vercel `regions` to your Neon region (e.g., `iad1` ↔ `aws-us-east-1`, `sin1` ↔ `aws-ap-southeast-1`).

### 2. Cut Vercel ISR, Cache, Build & Compute Bills

- **Realistic ISR TTL floors** aligned with `Cache-Control` / `Vercel-CDN-Cache-Control` / `unstable_cache`:
  - Static info & article detail pages: `revalidate = 86400` (24h)
  - Listings, home, feeds: `revalidate = 3600` (1h)
  - Sitemaps / `llms.txt`: `revalidate = 21600` (6h)
- **Stay under Vercel's ~2 MB Data Cache ceiling**: precompute derived fields (e.g., reading time) **inside** `unstable_cache` and strip raw TOAST bodies before returning.
- **Outage-safe feed & edge headers**:
  - Return retryable `503` + `Retry-After` + `no-store` on XML feeds during quota lockouts.
  - Explicitly return `Vercel-CDN-Cache-Control: no-store` on API error/empty fallbacks when `vercel.json` sets a CDN override on the route.
- **Draft-safe, domain-scoped invalidation**: never purge public caches for draft/scheduled mutations, avoid wildcard `revalidatePath("/[slug]", "page")` on narrow edits, and decouple unrelated hubs.
- **Parallelize independent reads**: combine independent cached reads in layouts/pages with `Promise.all(...)`.
- **Edge WAF over Node middleware** (free on Vercel Pro up to 40 custom rules/project):
  - `Bot Protection: challenge` + `AI Bots: deny`
  - `Bypass` rule placed above challenge/deny for non-browser routes (`/api/health*`, `/api/cron/`, `/api/webhooks/`, `/api/catalog-status`, `/api/unsubscribe`, `/feed.xml`, `/sitemap.xml`, `/robots.txt`, `/llms.txt`, import/extension endpoints)
  - Hotlink `deny` for cross-site image requests with non-allowlisted `referer`
- **Build & observability hygiene**:
  - Gate `registerOTel()` behind `ENABLE_OTEL=true`.
  - Keep `buildMachineType: "standard"` (`fixed`), `elasticConcurrencyEnabled: false`.
  - Skip `dependabot/*` & docs/test-only deploys via `ignoreCommand`.
  - Set tight Team Deployment Retention (e.g., `1 day`, keep `10`).

---

## Pre-PR Checklist

- [ ] No new DB call on public page renders, middleware hot paths, or `/api/health/ping`
- [ ] No shortened ISR / `unstable_cache` TTL or broadened `revalidateTag` / `revalidatePath`
- [ ] Draft / non-published mutations and unrelated hubs excluded from public invalidation
- [ ] New crons share an existing UTC wake window
- [ ] Client beacons enforce dwell (`>= 3s`) + privacy/bot checks; server beacons reject empty/bot UAs and cross-site requests
- [ ] All reads are column-projected, read-first for singletons, bounded, and parallelized (`Promise.all`)
- [ ] `unstable_cache` read paths and XML feeds use a shared `>= 5m` quota circuit breaker (excluding `/api/health`) and avoid second-query `catch {}` fallbacks
- [ ] Static architecture test guards `revalidate` floors, `DEFAULT_COOLDOWN_MS`, `dependabot/*` skip, and DB-free `/api/health/ping`

---

## Adapting for Supabase

Roughly **80% of these guardrails apply directly to Supabase + Vercel** — everything covering Vercel Edge CDN/ISR TTL floors, `Vercel-CDN-Cache-Control`, WAF rules, `ignoreCommand`, analytics beacon guards, explicit SQL projections, `Promise.all` parallelization, and static Vitest architecture tests works identically.

Adjust only the database-specific edges:

| Area | Neon Postgres | Supabase Postgres |
| --- | --- | --- |
| **Primary Free-Tier Limit** | CU-hours & active time (scale-to-zero) + egress | **Egress**, **MAU**, **DB size**, and **7-day inactivity auto-pause** |
| **Wake / Cron Strategy** | Consolidate crons into few shared windows so compute sleeps | Keep **1 lightweight scheduled ping** (well under once/day) if you want to avoid 7-day auto-pause; still avoid `*/15` polling |
| **Quota / Overload Signals** | `SQLSTATE 53000`, HTTP `402` | HTTP `429` / `544`, `57014` (`statement_timeout`), connection/pool exhaustion |
| **Pooler Connection** | `-pooler` hostname on `:6543` (`sslmode=verify-full`) | **Supavisor transaction pooler** on `:6543` (disable prepared statements if required by your ORM) |
| **Middleware Trap** | Any Prisma/Drizzle query in middleware | Calling `supabase.auth.getUser()` or `getSession()` on static assets, health pings, and public routes that don't need auth |
| **Storage Egress** | External blob/CDN | Never proxy **Supabase Storage** files through Next.js API routes (causes double egress + Fluid CPU billing); serve signed/public CDN URLs directly |

Pair this playbook with Supabase's official Postgres best-practice skills when auditing RLS policies, indexes, and Supavisor tuning.

---

## Frequently Asked Questions

**Should I set `images: { unoptimized: true }`?**
Only if your images are already resized and compressed (e.g., WebP/AVIF in Vercel Blob or an image CDN). If you pull raw third-party URLs, keep Next image optimization enabled with a long `minimumCacheTTL` (e.g., 30 days) and trimmed `deviceSizes`/`imageSizes`.

**Why not put the quota circuit breaker on `/api/health`?**
Because `/api/health` is your DB liveness probe — it needs to keep checking `SELECT 1` so monitoring detects recovery immediately when quota resets or you upgrade. Point frequent external uptime polls to `/api/health/ping` (DB-free) instead.

**Does this work with Supabase, Drizzle, Prisma, or `@neondatabase/serverless`?**
Yes. All Vercel, caching, WAF, beacon, projection, and CI test rules apply directly to **Supabase + Vercel** — see [Adapting for Supabase](#adapting-for-supabase) above (and `SKILL.md` v1.1.0). The principles are ORM-agnostic; the circuit breaker in `examples/db-quota.ts` has zero dependencies and works with Prisma, Drizzle, Kysely, or raw `pg`.

---

## Contributing

PRs and production war stories are welcome! Open an issue if you have a real Neon/Vercel billing surprise or a framework-specific edge case worth adding to `SKILL.md` or `examples/`.

## License

[MIT](./LICENSE) — © 2026 [ISKLabs](https://github.com/isklabs)
