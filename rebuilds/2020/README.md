# Rebuilding the 2020 site

`2020.nordevcon.com` had been replaced by the postponed Feb 2021 holding page. Some of its pages and JS were also returning HTTP 500. So `sites/2020` is built from the final 2020 commit of nordevcon-website rather than crawled from the live site.

**Source commit:** `5c65c0a` ("Switch build to static export", 2 March 2020). That's the last commit before the 2021 holding page (`feature/2021holding`) replaced the 2020 content.

**Data:** the site fetched speakers, schedule and sponsors from Airtable at build time with a legacy API key, which Airtable no longer accepts. [`airtable-2020.json`](airtable-2020.json) holds the same records: 41 speakers, 64 schedule items and 12 sponsors. They were recovered from the `__NEXT_DATA__` cache embedded in the live 2020 page in December 2026. [`airtable.js`](airtable.js) replaces `api/airtable.js` so the build reads that file instead of calling Airtable.

## Steps

From a checkout of nordevcon-website:

```bash
mkdir /tmp/build2020
git archive 5c65c0a | tar -x -C /tmp/build2020
cp rebuilds/2020/airtable-2020.json /tmp/build2020/            # from this repo
cp rebuilds/2020/airtable.js /tmp/build2020/api/airtable.js
cd /tmp/build2020
nvm use 20
npm ci --ignore-scripts
NODE_OPTIONS=--openssl-legacy-provider NEXT_TELEMETRY_DISABLED=1 npm run build   # Next 9.2 / webpack 4
npx wrangler pages dev out --port 8790
```

Then, from this repo:

```bash
npm run archive -- 2020 --source http://localhost:8790 --public-host 2020.nordevcon.com --banner
```

## Known gaps

- The venue map was a Mapbox static image built with `MAPBOX_API_KEY`. That key isn't available, so the image is broken, as it was on the live site.
- Two contact links in the original code are missing `mailto:` (`conference@norfolkdevelopers.com`, `contact@theharbourcentre.co.uk`).
