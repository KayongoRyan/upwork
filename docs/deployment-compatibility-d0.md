# Phase D0 — Deployment Compatibility Audit

Date: 2026-12-26  
Scope: Next.js frontend/BFF + Express backend + MongoDB self-hosting + Vercel frontend target.

## Summary

- **Custom server / port routing:** removed (no `server.js`, no `CPMIS_PORTS`/`x-cpmis-ports`/`x-cpmis-local-port`). Single Next app routes portals by pathname.
- **BFF pattern:** in place (`lib/server/cpmis-api.ts`, `lib/server/api-url.ts`); server-side proxy keeps API key/DB creds off browser.
- **Main remaining deployment blockers:** Vercel request-body limit vs 25MB uploads, production env/secret provisioning (HTTPS API URL, Mongo URI, OTP provider, CORS/origins), and HA Mongo/ops steps (tracked in Finding 3/4/5 docs).

## 1) Portal routing dependencies (5)

| # | Dependency | File(s) | Current state | Deployment blocker/change | Test |
|---|---|---|---|---|---|
| 1 | Pathname portal routing + request header injection (no ports) | `proxy.ts` | Routes `/admin|/pm|/se|/qs|/vertexa` by pathname; strips client `x-cpmis-portal`/`x-cpmis-q`; sets trusted headers; redirects `/` and unknown to `/admin`. Matcher excludes `_next/static`, `_next/image`, `favicon.ico`, `api`. | **No blocker.** Keep path-only routing; do not reintroduce port/custom server. | `tests/unit/portals.test.ts` (portalForPath/portalUrl); manual smoke: `/?q=...` 307 to `/admin?q=...`, portal logins render, `/unknown` redirects. |
| 2 | Portal registry / path-only URL builder | `lib/portals.ts` | Defines 5 portal ids/basePaths/homes; `requestPortalFromHeaders` defaults to `administrator`; `portalUrl()` returns path-only. | **No blocker.** Any new portal requires adding registry entry + UI route + auth mapping. | `tests/unit/portals.test.ts`. |
| 3 | Root layout portal scoping (server-side) | `app/layout.tsx` | Reads `x-cpmis-portal`/`x-cpmis-q` via `headers()`, resolves session via `getSessionUser(portal)`, scopes state/notifications per session. | **No blocker.** Depends on proxy header contract; `connection()` forces dynamic render (ok). | Integration smoke: authenticated portal loads only scoped state; unauth shows empty state. |
| 4 | Per-portal auth/session contract | `lib/server/auth.ts` (`SESSION_COOKIE`, `PORTAL_ROLE`, `PORTAL_HOME`, `getSessionUser`, `requirePortalSession`, CSRF helpers) | Separate cookie per portal, `HttpOnly`, `SameSite=Lax`, `Secure` in production, path `/`; CSRF token bound to session and validated for mutating requests. | **No blocker for same-origin BFF.** If frontend/backend become different browser origins later, rework cookies/CSRF/CORS (not current design). | `tests/integration/session-cookie.test.ts`, `tests/integration/signup-lifecycle.test.ts`; prod smoke: sign-in sets secure cookie, mutating API without CSRF fails 403. |
| 5 | Portal links/navigation use path URLs (no cross-origin port jumps) | `lib/portals.ts` (`portalUrl`), usage in portal components (e.g. `components/admin-portal.tsx`, `components/vertexa-site.tsx`) | Links are path-based/full-document `<a>` where needed; no port assumptions. | **No blocker.** Keep `portalUrl` path-only. | `tests/unit/portals.test.ts`; manual click-through Admin/PM/SE/QS/Vertexa links on one origin. |

## 2) Custom-server-only behavior

| File | Finding | Change | Test |
|---|---|---|---|
| `server.js` (absent) | Removed. No custom `http` server / host-port rewrite. | None. Do not restore. | `npm run dev` / `npm run build && npm run start` use standard Next scripts (`package.json`). |
| `package.json` | Scripts are standard Next (`next dev/build/start`). | None. | Build/start smoke. |
| `next.config.ts` | No custom server coupling; only turbopack rule. | None. | `npm run build`. |

## 3) Next.js route handlers / BFF requests

| File | Behavior | Blocker / change | Test |
|---|---|---|---|
| `lib/server/api-url.ts` | Resolves `CPMIS_API_URL`/`VERTEXA_API_URL`; requires explicit URL in production; HTTPS required unless `CPMIS_ALLOW_INSECURE_API_URL=true` for private network. | **Blocker (env):** production must set HTTPS API URL (real public cert). Private-network HTTP only with explicit opt-in. | `tests/integration/bff-forwarding.test.ts`. |
| `lib/server/cpmis-api.ts` | BFF proxy: forwards cookie/CSRF/origin/forwarded host/proto/IP, adds API key server-side, JSON + raw streaming proxy, no-store, redirect manual, timeout (15s JSON / 30s raw), returns 503 on upstream failure. | **OK for current design.** Note raw proxy uses `duplex: "half"` (Node runtime). Consider per-route timeout/maxDuration for long operations. | `tests/integration/bff-forwarding.test.ts`; live `/api/auth/session` 401, sign-in/upload/sign-out through BFF. |
| `app/api/cpmis/business/[...path]/route.ts` | Dynamic proxy to Express `/api/v1/cpmis/*` (GET/POST/PATCH/PUT/DELETE). | **No blocker.** | API smoke tests per portal. |
| `app/api/documents/route.ts`, `app/api/documents/revise/route.ts`, `app/api/documents/extract-invoice/route.ts`, `app/api/documents/file/route.ts` | Proxies to Express document endpoints (`runtime=nodejs`, `dynamic=force-dynamic`). | **Vercel body-limit blocker for large uploads** (see section 5). | Upload/download smoke via BFF. |
| `app/api/auth/*` | Sign-in/out/session/signup/password-reset/delete-account proxied to Express. | **No blocker.** Ensure BFF forwards cookies/CSRF (already). | `tests/integration/bff-forwarding.test.ts`, auth smoke. |
| `app/api/vertexa/*` | Public inquiry/notifications routes (rate limit/validation on Express side as applicable). | **No blocker.** Verify CORS/origin and rate-limit env in prod. | Public inquiry smoke test. |

## 4) Authentication cookies, redirects, CSRF

| File | Finding | Blocker / change | Test |
|---|---|---|---|
| `lib/server/auth.ts` | Session cookie per portal (`cpmis_session_*`), `HttpOnly`, `SameSite=Lax`, `Secure` in production, `Path=/`, 12h TTL. CSRF token stored in session, required on mutating requests via `x-csrf-token` (or body token) with timing-safe compare. | **No blocker.** Production must run with `NODE_ENV=production` so secure cookies are set. | `tests/integration/session-cookie.test.ts`. |
| `lib/server/cpmis-api.ts` | Forwards `cookie`, `x-csrf-token`, `origin`, `x-forwarded-host`, `x-forwarded-proto`, `x-forwarded-for`; copies `set-cookie` back. | **No blocker.** Required for BFF->Express same-origin CSRF/origin checks. | `tests/integration/bff-forwarding.test.ts`. |
| `proxy.ts` / redirects | `/` and unknown paths redirect to `/admin`; portal pages/layout handle auth redirects. | **No blocker.** | Manual redirect smoke. |
| `backend/src/lib/session.js` / auth bridge (Express) | Server-side session authority / rate limiting / CSRF enforcement. | **Operational blocker:** set strong `VERTEXA_API_KEY`/`INTERNAL_SERVICE_KEY`, production CORS origins (no localhost), trust proxy as needed. | Backend config/unit tests + auth smoke. |

## 5) Vercel function compatibility / upload constraints

| File | Finding | Blocker / change | Test |
|---|---|---|---|
| `app/api/documents/*` + `lib/server/cpmis-api.ts` | Uploads are proxied through Next route handlers to Express. Vercel serverless request body limit is ~4.5 MB (plan-dependent); Express multer allows 25 MB (`backend/src/routes/cpmis.ts`, 25MB). | **Blocker for large uploads on Vercel BFF:** files > Vercel limit fail before reaching Express. **Change:** keep Option 1 (VPS backend stores files on persistent volume) and either (a) upload directly to backend HTTPS endpoint with signed/auth flow, or (b) move to object storage presigned uploads before relying on Vercel for large file transfer. Document limit in UI/API. | Upload 1MB (pass) and >4.5MB (expect controlled failure) through deployed Vercel BFF; upload >4.5MB directly to backend/VPS path (pass). |
| `lib/server/storage.ts` | Local storage guard rejects durable local storage on Vercel by default. | **No blocker (protective).** | `tests/unit/storage-deployment.test.ts`. |
| `vercel.json` (absent) | No explicit function config. | **Optional:** add if specific maxDuration/body settings needed (cannot raise Vercel body cap beyond platform limit). | Vercel deploy check. |
| Next route handlers | `runtime="nodejs"` for document routes. | **No blocker.** | Build. |

## 6) Production config / env blockers (must be set)

| File | Blocker | Change | Test |
|---|---|---|---|
| `.env.example`, `backend/src/config.js` | `MONGODB_URI` must be explicit in prod and not localhost. | Set production Mongo URI (hardened RS/TLS/auth URI). | `tests/unit/production-config.test.ts`. |
| `.env.example`, `backend/src/config.js` | OTP provider must be real (SMTP or Supabase); demo rejected. | Choose SMTP or Supabase; set creds; `OTP_DEMO_FALLBACK=false`. | `tests/unit/production-config.test.ts`. |
| `lib/server/api-url.ts` / `.env.docker.example` | Prod BFF needs HTTPS API URL. | Set `CPMIS_API_URL`/`VERTEXA_API_URL=https://...` on Vercel. | `tests/integration/bff-forwarding.test.ts`. |
| `backend/src/config.js` | `CORS_ORIGINS` must be explicit HTTPS origins (no localhost). | Set deployed frontend origin(s). | Startup validation / unit test. |
| `docs/mongodb-production.md` | HA/ops external steps incomplete. | Deploy 3-member RS on separate machines, real CA/KMS, scheduled offsite backups, failover drill. | `npm run check:mongo:prod` + real drill evidence. |

## Acceptance checklist (D0)

- [x] All 5 portal routing dependencies identified with files and tests.
- [x] Custom-server-only behavior audited (none remains).
- [x] BFF/route handlers audited.
- [x] Auth cookies/redirects/CSRF audited.
- [x] Vercel function/upload constraints identified.
- [ ] Remaining blockers resolved: Vercel large-upload path, production secrets/HTTPS/CORS/OTP decision, real Mongo HA/ops deployment.
