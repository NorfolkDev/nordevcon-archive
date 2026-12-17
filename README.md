# nor(DEV):con archive

Static snapshots of past nor(DEV):con websites, served at `<year>.nordevcon.com`.

Each year is a folder of plain HTML in [`sites/`](sites). CSS and JS are inlined into every page. Images, fonts and linked files sit alongside the pages, including copies of anything that used to come from Sessionize, S3, Airtable or Google Fonts. Nothing needs a server, an API key or a build step.

| Year | Folder | Originally | Notes |
|------|--------|------------|-------|
| 2020 | [`sites/2020`](sites/2020) | Next.js 11 (`archive/2020`) | The live subdomain served the Feb 2021 edition. Snapshot taken with `--js strip`: the live JS chunks returned HTTP 500. `/workshops`, `/sponsorship` and `/code-of-conduct` were already returning 500 on the live site, so they're missing. |
| 2022 | [`sites/2022`](sites/2022) | Next.js 12 (`archive/2022`) | `--js strip`, same reason. `/code-of-conduct` was already returning 500 on the live site. |
| 2023 | [`sites/2023`](sites/2023) | Remix (code **not** in nordevcon-website) | 50 pages incl. `/session/<id>`. The Remix JS can't be inlined (ES modules importing each other), so it's dropped. The pages are server-rendered and work without it. |
| 2024 | [`sites/2024`](sites/2024) | Laravel (`archive/2024`) | Roboto restored from Google Fonts: the live font cache had gone. `/sponsorship` was already a 404 on the live site. |
| 2025 | [`sites/2025`](sites/2025) | Laravel (`archive/2025`) | Roboto restored from Google Fonts. |
| 2026 | [`sites/2026`](sites/2026) | Laravel (`archive/2026`) | Sponsor form replaced with a "form closed" note. The Mailchimp newsletter form still works. |

Each run writes a report to [`reports/<year>.json`](reports) listing pages, failed downloads, removed forms and scripts, and any broken local references.

## Archiving a new year

Do this **before** the live site moves on. Run it against the live site while it still shows the finished conference:

```bash
python3 archive.py 2027 --source nordevcon.com --banner
```

- `--source`: the host to crawl (default `<year>.nordevcon.com`).
- `--banner`: injects an "this is an archive" bar. Leave it off if the site already has one.
- `--js strip`: drops all JavaScript. Use it when the site's JS is broken or not worth keeping.

Then check the result:

```bash
python3 serve.py 2027
```

That serves on http://localhost:8027 with the same `/path` → `path.html` mapping Cloudflare Pages uses. Read `reports/2027.json` (anything under `failed_assets` or `missing_local_refs` deserves a look), commit, and point `2027.nordevcon.com` at it.

Re-running an existing year overwrites `sites/<year>` from whatever is live at that host. Once a year's old server is gone, **don't re-run it**: the committed folder is the archive.

### Filling gaps: `overrides/<year>/`

Anything in `overrides/<year>/` is copied over the snapshot after every run. Use it for files the live site had lost but git still has. Current overrides, recovered from the `nordevcon-website` repo:

- 2020: `static/images/dinner.jpg`, `static/images/hero-mobile.jpg` (from `archive/2020`)
- 2022: `static/images/hero-mobile.jpg`, `static/images/nordevcon-logo.png` (from `archive/2022`)
- 2023: `img/audience.jpg`, `img/kings-center_{2,3,4}.jpg` (from `KingFruitAndHisCrabs`)

### Requirements

Python 3.9+ with SSL support and nothing else to install. (A pyenv build without OpenSSL fails with `unknown url type: https`; Homebrew's `python3` works.)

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

## Hosting

### Cloudflare Pages (recommended)

Create one Pages project per year, connected to this repo:

- Build command: *(none)*
- Build output directory: `sites/<year>`
- Custom domain: `<year>.nordevcon.com`

Or deploy straight from a checkout:

```bash
npx wrangler pages deploy sites/2026 --project-name nordevcon-2026
```

Pages serves `/schedule` from `schedule.html` and uses `404.html` automatically.

### Any Docker host (e.g. Dokploy)

[`Dockerfile`](Dockerfile) builds one nginx image that serves every year, choosing the folder from the hostname. Point all the `<year>.nordevcon.com` domains at it.

```bash
docker build -t nordevcon-archive . && docker run -p 8080:80 nordevcon-archive
curl -H 'Host: 2026.nordevcon.com' localhost:8080/schedule
```
