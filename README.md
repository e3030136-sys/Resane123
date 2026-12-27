# Resane123 — گروه جهادی رسانه تراز انقلاب اسلامی

وب‌سایت عمومی قرارگاه + درگاه «سامانه جشنواره‌ها».
Persian, RTL, mobile-first, dependency-free front end, with a small server for the request forms.

| | |
|---|---|
| **Front end** | Static HTML + one design-system stylesheet + ES modules (no framework, no CDN) |
| **Server** | `server/index.mjs` — Node built-ins only: static files, `POST /api/requests`, `GET /api/health` |
| **Festival platform** | Separate project (`e3030136-sys/Resane12`), linked through `FESTIVAL_BASE_URL` |
| **Deployment** | Any static host (Liara), or Docker/nginx on an Iranian VPS — see `docs/DEPLOY-IRANSERVER.md` |
| **Font** | Vazirmatn (OFL), self-hosted variable `woff2`, subset by `unicode-range` |

---

## Quick start

```bash
npm run build          # renders src/ → repository root (index.html, assets/…)
npm start              # http://localhost:8080  (static + request API)
npm test               # 38 automated checks: build, content/a11y, API, tariffs
npm run verify         # build + test
```

`npm run build` requires nothing but Node 22. `.env` is optional for development;
create it from `.env.example` when you want festival links or canonical URLs.

## Repository layout

```
src/
  pages/         page templates (<!--meta {…}--> front matter + shared partials)
  partials/      head, header/drawer, footer/bottom-nav, SVG icon sprite, scripts
  css/           01 tokens · 02 base · 03 layout · 04 components · 05 pages
  js/            app.js (shell) · forms.js (API forms) · festivals/workshops/gallery/request
  js/lib/        pure helpers (dates, digits, tariffs) — unit tested in Node
  data/          site.json · festivals.json · workshops.json · gallery.json
tools/           build.mjs (templating, hashing, sitemap) · render.mjs · screenshots.mjs (optional)
server/          index.mjs (HTTP) · runtime.mjs (env → static config) · entrypoint
test/            unit · build · content/accessibility · API
deploy/          Caddyfile · nginx.conf · systemd unit · backup/restore · entrypoint
docs/            audit, design, festival integration, deployment, QA
legacy/site-v1/  the original archive exactly as received (reference only, not served)
```

The built pages (`index.html`, `festivals.html`, …) live in the repository root so a
static host can publish the folder as-is. **Do not edit the root HTML by hand** — edit
`src/` and rebuild; `npm test` fails if the two drift apart in a meaningful way
(unresolved placeholders, missing targets, banned patterns).

## Configuration

All environment-specific values come from variables (see `.env.example`):

| Variable | Purpose | Required |
|---|---|---|
| `FESTIVAL_BASE_URL` | Absolute URL of the festival platform (Resane12) | for real festival links |
| `SITE_URL` | Public origin of this site (canonical, Open Graph, sitemap) | recommended |
| `ADMIN_TOKEN` | Bearer token for `GET /api/requests` (≥32 random chars) | for the listing endpoint |
| `DATA_DIR` | Where submitted forms are stored (NDJSON, mode 600) | default `./data` |
| `TRUST_PROXY_HOPS` | Trusted reverse proxies in front of the app | default `1` in Docker |
| `ALLOWED_ORIGINS` | Extra permitted origins for `POST /api/requests` | rarely needed |

`FESTIVAL_BASE_URL` is applied in three places so the artefact never contains a
temporary deployment URL:

1. **Build time** — `npm run build` writes absolute hrefs into the HTML.
2. **Runtime** — `server/runtime.mjs` rewrites `assets/js/runtime-config.js` and the
   static hrefs at container start, so one image serves staging and production.
3. **Browser** — `app.js` re-applies `data-festival-path` links from `runtime-config.js`
   as a final fallback.

When the variable is empty, the festival buttons point to `festivals.html` (an internal,
informative page) — never to a broken external host.

## Forms — what is real

Every public form posts JSON to `POST /api/requests` and the server validates it again:

| Form | Kind | Stored |
|---|---|---|
| درخواست رویداد میم‌رسانه | `mim-request` | yes, plus server-side cost estimate |
| ثبت‌نام کارگاه | `workshop-signup` | yes |
| عضویت هسته دختران فائرانه | `faeraneh-join` | yes |
| درخواست تهیه کتاب/فیلم | `library-order` | yes |
| باشگاه انسان‌رسانه (footer) | `newsletter` | yes |

Server behaviour: strict field whitelist, mobile normalisation, size limit (16 KB),
same-origin check, rate limiting (8 requests / 10 min / IP), Persian error messages,
reference code (`RS-…`) returned to the user and written to the store.
If the API is unreachable (e.g. static-only hosting), the UI says so explicitly and
offers a prefilled WhatsApp/telephone fallback — it never fakes a success message.

## Security posture

* No accounts, no passwords, no sessions on this site — identity lives in Resane12.
* Static-first CSP (`script-src 'self'`, no `unsafe-inline`), `frame-ancestors 'none'`,
  `nosniff`, HSTS, referrer and permissions policies.
* Path-traversal protection, `/data` and `/src` are unreachable over HTTP.
* Request store is append-only NDJSON with `600` permissions, outside the web root.
* Secrets only via environment variables; nothing is committed.
* The previous client-side “admin panel” (localStorage) and the mock Shaparak payment
  gateway were removed — see `docs/AUDIT.md`.

## Documentation

* [`docs/AUDIT.md`](docs/AUDIT.md) — what was inspected, every defect found, what was fixed, what remains.
* [`docs/DESIGN.md`](docs/DESIGN.md) — design system, mobile-first rules, RTL notes.
* [`docs/FESTIVAL-INTEGRATION.md`](docs/FESTIVAL-INTEGRATION.md) — the سامانه جشنوارهها section and its data file.
* [`docs/DEPLOY-IRANSERVER.md`](docs/DEPLOY-IRANSERVER.md) — staging plan for IranServer (nothing has been purchased or deployed).
* [`docs/QA-REPORT.md`](docs/QA-REPORT.md) — executed vs. not-executed checks, with commands and results.
* [`docs/MOBILE-QA.md`](docs/MOBILE-QA.md) — viewport checklist for manual sign-off.
* [`docs/RESANE12-AUDIT.md`](docs/RESANE12-AUDIT.md) — review of the festival platform (read-only from this repository).

## Browser support

Chromium/Edge, Firefox and Safari, current and previous major versions. The site degrades
gracefully without JavaScript (navigation, content, festival links and forms' labels remain
usable); `<dialog>`, `:has`-free CSS and logical properties are used, with fallbacks where
cheap.
