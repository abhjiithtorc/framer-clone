# Framer Exporter

Self-host any Framer site. This is the same approach the paid services
(letaiworkforme etc.) use under the hood — a real headless browser, not a
regex scraper — so you get **all pages and all assets, with animations intact**.

## How it works

1. **Route discovery** — reads `https://yoursite.com/sitemap.xml`, which Framer
   auto-generates, so every published page is found (even ones not linked in the
   nav, like CMS detail pages or `/loader-screen`).
2. **Real rendering** — opens each route in headless Chromium so Framer's
   JavaScript actually runs.
3. **Full asset capture** — intercepts *every* network response (JS chunks, CSS,
   fonts, images), which is the only reliable way to get the complete set.
4. **Local rewriting** — rewrites all references to local paths while preserving
   directory structure, so relative JS imports and CSS `url()`s still resolve.
5. **Deployable output** — a self-contained static folder you can host anywhere.

## Setup (one time)

Requires [Node.js](https://nodejs.org) 18+.

```bash
cd framer-exporter
npm install
npx playwright install chromium
```

## Usage

```bash
node export.js https://torcinfotech.com
# or choose an output folder:
node export.js https://torcinfotech.com ./torc-site
```

Output goes to `./export` by default.

## Preview locally

```bash
cd export
python3 -m http.server 8000
```

Open <http://localhost:8000>. Internal navigation and animations should work.

## Deploy (free)

The export includes a `vercel.json` (clean URLs) and a Netlify `_redirects`
file, so you can deploy as-is:

- **Vercel:** `npx vercel deploy --prod` from the `export` folder.
- **Netlify:** drag the `export` folder into the Netlify dashboard, or
  `npx netlify deploy --prod --dir=export`.
- **Any static host / GitHub Pages:** upload the folder contents.

## Notes & limits

- **Animations** replay because the full JS bundle is captured and served
  locally with its original structure intact.
- **Analytics** (PostHog, Sentry, GA, Framer events) are intentionally skipped.
- **Forms** that posted to Framer's backend won't submit anywhere — point them
  at your own form handler (Formspree, Basin, etc.) after export.
- **CMS content** is captured as static HTML at export time. Re-run the export
  to pick up content changes.
- If a page is heavy, increase the per-page settle time (`waitForTimeout`) in
  `export.js`.
