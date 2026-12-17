# nor(DEV):con archive

Static snapshots of past nor(DEV):con websites, served at `<year>.nordevcon.com`.

Each year is a folder of plain HTML in [`sites/`](sites). CSS and JS are inlined into every page. Images, fonts and linked files sit alongside the pages, including copies of anything that used to come from Sessionize, S3, Airtable or Google Fonts. Nothing needs a server, an API key or a build step.

| Year | Folder | Originally | Notes |
|------|--------|------------|-------|
| 2020 | [`sites/2020`](sites/2020) | Next.js 9 (commit `5c65c0a`) | **Rebuilt, not crawled**: the live subdomain showed the postponed 2021 holding page. Built from the final 2020 commit using Airtable data recovered from the live page, then snapshotted. All four pages, JS working. See [`rebuilds/2020`](rebuilds/2020). |
| 2022 | [`sites/2022`](sites/2022) | Next.js 12 (`archive/2022` @ `5bcf3f0`) | **Rebuilt, not crawled**: the live site's JS and `/code-of-conduct` returned HTTP 500. Built from the branch tip using Airtable data recovered from the live page, then snapshotted. All pages, JS working. See [`rebuilds/2022`](rebuilds/2022). |
| 2023 | [`sites/2023`](sites/2023) | Remix (code **not** in nordevcon-website) | 50 pages incl. `/session/<id>`. The Remix JS can't be inlined (ES modules importing each other), so it's dropped. The pages are server-rendered and work without it. |
| 2024 | [`sites/2024`](sites/2024) | Laravel (`archive/2024`) | Roboto restored from Google Fonts: the live font cache had gone. `/sponsorship` was already a 404 on the live site. |
| 2025 | [`sites/2025`](sites/2025) | Laravel (`archive/2025`) | Roboto restored from Google Fonts. |
| 2026 | [`sites/2026`](sites/2026) | Laravel (`archive/2026`) | Sponsor form replaced with a "form closed" note. The Mailchimp newsletter form still works. |

Each run writes a report to [`reports/<year>.json`](reports) listing pages, failed downloads, removed forms and scripts, and any broken local references.

## Archiving a new year

Do this **before** the live site moves on. Run it against the live site while it still shows the finished conference:

```bash
nvm use && npm install   # once
npm run archive -- 2027 --source nordevcon.com --banner
```

- `--source`: the host to crawl (default `<year>.nordevcon.com`), or a full URL such as `http://localhost:8790` to snapshot a local build (see [`rebuilds/`](rebuilds)).
- `--banner`: adds a "this is an archive" bar pinned to the bottom of the screen. Leave it off if the site already has one.
- `--js strip`: drops all JavaScript. Use it when the site's JS is broken or not worth keeping.

Then check the result with Cloudflare's own Pages server:

```bash
npm run preview -- sites/2027
```

That serves on http://localhost:8788 exactly as Pages will. Read `reports/2027.json` (anything under `failed_assets` or `missing_local_refs` deserves a look), commit, and point `2027.nordevcon.com` at it.

Re-running an existing year overwrites `sites/<year>` from whatever is live at that host. Once a year's old server is gone, **don't re-run it**: the committed folder is the archive.

### Filling gaps: `overrides/<year>/`

Anything in `overrides/<year>/` is copied over the snapshot after every run. Use it for files the live site had lost but git still has. Current overrides, recovered from the `nordevcon-website` repo:

- 2023: `img/audience.jpg`, `img/kings-center_{2,3,4}.jpg` (from `KingFruitAndHisCrabs`)

### Requirements

Node 24 (`nvm use` picks it up from `.nvmrc`). [`archive.ts`](archive.ts) has no dependencies: Node runs the TypeScript directly (`node archive.ts 2027` works too). `npm install` only brings in wrangler and the type-checker (`npm run typecheck`).

## What the snapshot does

For each page reachable through internal links from `/`, the script:

- inlines every `<link rel=stylesheet>` (including `@import`) as `<style>` and every `<script src>` as an inline script. `defer`/`async` scripts move to the end of `<body>` so they still run after the DOM exists.
- downloads images, fonts, icons, the web manifest, and linked PDFs or other files. Same-host files keep their paths; other hosts go under `/_ext/<host>/…`. URLs are also rewritten inside inline JSON such as `__NEXT_DATA__` and Remix context.
- re-fetches dead `@font-face` files from Google Fonts by family and weight.
- turns absolute links to the site into root-relative ones. `og:*`, `twitter:*` and canonical URLs stay absolute, on the public host.
- replaces forms that POST back to the site with a "this form is closed" note. Forms posting to third parties (Mailchimp) keep working.
- removes the Turnstile/reCAPTCHA/HubSpot scripts, the Cloudflare analytics beacon, CSRF meta tags and preload hints.
- decodes Cloudflare email obfuscation back to `mailto:` links.
- saves the site's 404 page as `404.html`.

## Hosting: Cloudflare Pages

[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) deploys each `sites/<year>` to its own Pages project, `nordevcon-archive-<year>`, creating the project on first deploy. A push to `main` deploys only the years whose files changed. Run the workflow by hand to deploy specific years, or `all`.

One-off setup:

1. Add repo secrets `CLOUDFLARE_API_TOKEN` (a token with **Account → Cloudflare Pages → Edit**) and `CLOUDFLARE_ACCOUNT_ID`.
2. Run the workflow with `all`.
3. For each year, in the Pages project add the custom domain `<year>.nordevcon.com`. Cloudflare offers to update the existing DNS record. Accepting is the moment traffic leaves the old server.

Pages serves `/schedule` from `schedule.html` (and redirects `/schedule.html` to `/schedule`). It uses `404.html` for anything missing, so no config is needed.

### Previewing locally

```bash
nvm use && npm install
npm run preview -- sites/2026        # http://localhost:8788
```
