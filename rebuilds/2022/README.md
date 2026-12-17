# Rebuilding the 2022 site

On the live `2022.nordevcon.com`, the JavaScript and `/code-of-conduct` returned HTTP 500 (by December 2026). So `sites/2022` is built from the final commit of the `archive/2022` branch rather than crawled from the live site. That restores the code of conduct page and the working schedule ("Read more" details, favourites).

**Source commit:** `5bcf3f0` ("Add archive banner", 9 Aug 2022), the tip of `archive/2022`. It shows the 16–17 June 2022 conference with the original archive banner. The commit before it, "Adds a holding page for 2023 tickets", only added a standalone `/tickets` page that nothing links to, so the snapshot doesn't include it (it has live Stripe links for 2023 tickets).

**Data:** the site fetched speakers, schedule and sponsors from Airtable using a legacy API key, which Airtable no longer accepts. [`airtable-2022.json`](airtable-2022.json) holds the same records: 38 speakers, 46 schedule items and 10 sponsors. They were recovered from the `__NEXT_DATA__` cache in the live 2022 page in December 2026. [`airtable.js`](airtable.js) replaces `api/airtable.js` so the build reads that file instead of calling Airtable.

The rebuilt JS bundle hashes match the ones the live site referenced (e.g. `main-e6ae0bb0202b40c3.js`), so this is the code that was deployed.

## Steps

From a checkout of nordevcon-website:

```bash
mkdir /tmp/build2022
git archive 5bcf3f0 | tar -x -C /tmp/build2022
cp rebuilds/2022/airtable-2022.json /tmp/build2022/            # from this repo
cp rebuilds/2022/airtable.js /tmp/build2022/api/airtable.js
cd /tmp/build2022
nvm use 20
npm ci --ignore-scripts
NODE_OPTIONS=--openssl-legacy-provider NEXT_TELEMETRY_DISABLED=1 npx next build   # Next 12.0
npx next start -p 8792      # pages use getStaticProps + revalidate, so serve with Next itself
```

Then, from this repo (the site already has its own archive banner, so no `--banner`):

```bash
npm run archive -- 2022 --source http://localhost:8792 --public-host 2022.nordevcon.com
```

## Known gaps

- The venue map was a Mapbox static image built with `MAPBOX_API_KEY`. That key isn't available, so the image is broken, as it was on the live site.
- Link bugs in the original code: `www.yakbit.co.uk` and `@IamJoshuaDavies` without `https://`, and two contact emails without `mailto:`.
