#!/usr/bin/env node
/**
 * Framer Exporter — self-host any Framer site.
 *
 * Mirrors what the paid services do:
 *   1. Discover every route from /sitemap.xml (Framer auto-generates it).
 *   2. Render each route in real headless Chromium so the JS runs.
 *   3. Intercept EVERY network response (JS chunks, CSS, fonts, images) — this
 *      is how you get the complete asset set, not a regex guess.
 *   4. Rewrite all references to local paths, preserving directory structure so
 *      relative JS imports and CSS url()s keep resolving.
 *   5. Write a self-contained, deployable static folder.
 *
 * Usage:  node export.js https://yoursite.com [outputDir]
 */

import { chromium } from 'playwright';
import * as cheerio from 'cheerio';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const startUrl = process.argv[2];
const outDir = path.resolve(process.argv[3] || 'export');

if (!startUrl) {
  console.error('Usage: node export.js https://yoursite.com [outputDir]');
  process.exit(1);
}

// Analytics / telemetry we never want to bundle.
const TELEMETRY = [
  'posthog.com', 'sentry.io', 'google-analytics.com', 'googletagmanager.com',
  'doubleclick.net', 'facebook.net', 'hotjar.com', 'segment.com',
  'events.framer.com', 'api.framer.com', 'clarity.ms',
];

const isTelemetry = (url) => TELEMETRY.some((d) => url.includes(d));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function normalizeUrl(u) {
  try {
    const url = new URL(u);
    url.hash = '';
    if (url.pathname !== '/' && url.pathname.endsWith('/')) {
      url.pathname = url.pathname.replace(/\/+$/, '');
    }
    return url.href;
  } catch {
    return u;
  }
}

function hash8(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36).slice(0, 8);
}

// Local file path for a captured asset, preserving host + directory structure.
function assetLocalPath(urlStr, contentType = '') {
  const u = new URL(urlStr);
  let p = u.pathname;
  if (p === '' || p.endsWith('/')) p += 'index';
  // Fold any query string into the filename so variants don't collide.
  if (u.search) {
    const dot = p.lastIndexOf('.');
    const base = dot > 0 ? p.slice(0, dot) : p;
    const ext = dot > 0 ? p.slice(dot) : '';
    p = `${base}.q${hash8(u.search)}${ext}`;
  }
  let safe = `${u.host}${p}`.replace(/[<>:"|?*\\]/g, '_');
  // ES modules must be served with a .js/.mjs extension, or strict MIME checking
  // blocks them when self-hosted. Framer's icon/code modules (/m/, /modules/)
  // and versioned files like "Facebook.js@0.0.32" otherwise wouldn't execute.
  const isJs = /javascript|ecmascript/i.test(contentType) || /\/m\/|\/modules\//.test(u.pathname);
  if (isJs && !/\.(m?js)$/i.test(safe)) safe += '.js';
  return `assets/${safe}`;
}

// Output filename for an internal HTML route.
function routeToFile(routeUrl) {
  const u = new URL(routeUrl);
  let slug = u.pathname.replace(/^\/+|\/+$/g, '');
  if (slug === '') return 'index.html';
  slug = slug.replace(/\//g, '-');
  return `${slug}.html`;
}

async function writeFile(rel, data) {
  const full = path.join(outDir, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, data);
}

// ---------------------------------------------------------------------------
// 1. Route discovery via sitemap.xml
// ---------------------------------------------------------------------------
async function getRoutes(start) {
  const origin = new URL(start).origin;
  const routes = new Set([normalizeUrl(start)]);
  try {
    const res = await fetch(origin + '/sitemap.xml');
    if (res.ok) {
      const xml = await res.text();
      for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
        const u = m[1];
        if (/\.xml(\?|$)/i.test(u)) continue;
        try {
          if (new URL(u).origin === origin) routes.add(normalizeUrl(u));
        } catch {}
      }
    }
  } catch (e) {
    console.warn('  (no sitemap.xml — falling back to the start page only)');
  }
  return [...routes];
}

// ---------------------------------------------------------------------------
// 2 + 3. Render each route and capture every response
// ---------------------------------------------------------------------------
async function autoScroll(page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => {
      let y = 0;
      const step = 400;
      const timer = setInterval(() => {
        window.scrollBy(0, step);
        y += step;
        if (y >= document.body.scrollHeight) {
          clearInterval(timer);
          window.scrollTo(0, 0);
          resolve();
        }
      }, 100);
    });
  });
}

// Recursively fetch any Framer URLs still referenced in the captured HTML/JS/CSS
// (image variants, icon modules) until nothing external remains. Newly fetched
// modules can reference further modules, hence the rounds.
async function resolveRemaining(assets, pageHtml) {
  const FRAMER = /https?:\/\/(?:www\.)?(?:framer\.com|framerusercontent\.com|app\.framerstatic\.com)\/[^\s"'`)\\<>]+/gi;
  // Only chase real runtime assets. Skipping source maps and scanning only the
  // page HTML + first-party site bundles keeps us from walking Framer's entire
  // dependency tree (which cascades into thousands of unused files).
  const SKIP = /\.map(\?|$)|\/sourcemap/i;
  const MAX_ROUNDS = 2;
  const TOTAL_CAP = 900;
  const seen = new Set(assets.keys());
  let total = 0;

  for (let round = 0; round < MAX_ROUNDS && total < TOTAL_CAP; round++) {
    const texts = [...pageHtml.values()];
    for (const a of assets.values()) {
      if (/(text|javascript|json|css|xml|svg)/i.test(a.contentType)) {
        texts.push(a.buffer.toString('utf8'));
      }
    }

    const found = new Set();
    for (const t of texts) {
      const matches = t.match(FRAMER);
      if (!matches) continue;
      for (let u of matches) {
        u = u.replace(/[,.;:)'"`>\]]+$/, ''); // strip trailing punctuation
        if (isTelemetry(u) || seen.has(u) || SKIP.test(u)) continue;
        found.add(u);
      }
    }
    if (found.size === 0) break;

    process.stdout.write(`  resolve round ${round + 1}: fetching ${found.size} more references... `);
    let ok = 0;
    const list = [...found];
    const batch = 10;
    for (let i = 0; i < list.length && total < TOTAL_CAP; i += batch) {
      await Promise.all(list.slice(i, i + batch).map(async (u) => {
        seen.add(u);
        try {
          const res = await fetch(u);
          if (!res.ok) return;
          const buffer = Buffer.from(await res.arrayBuffer());
          assets.set(u, { buffer, contentType: res.headers.get('content-type') || '' });
          ok++; total++;
        } catch { /* ignore */ }
      }));
    }
    console.log(`got ${ok}`);
  }
  if (total) console.log(`  resolved ${total} extra file(s).`);
}

async function run() {
  console.log(`\nFramer Exporter`);
  console.log(`  Site:   ${startUrl}`);
  console.log(`  Output: ${outDir}\n`);

  const routes = await getRoutes(startUrl);
  console.log(`Found ${routes.length} route(s) via sitemap.\n`);

  const assets = new Map();   // url -> { buffer, contentType }
  const pageHtml = new Map(); // route -> original document HTML
  const routeSet = new Set(routes.map((r) => normalizeUrl(r)));

  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  });

  const pending = [];
  context.on('response', (resp) => {
    pending.push((async () => {
      try {
        const req = resp.request();
        const type = req.resourceType();
        if (type === 'document') return; // pages handled separately
        const url = resp.url();
        if (!/^https?:/i.test(url) || isTelemetry(url)) return;
        if (assets.has(url) || !resp.ok()) return;
        const buffer = await resp.body();
        assets.set(url, { buffer, contentType: resp.headers()['content-type'] || '' });
      } catch {
        /* some responses have no retrievable body — ignore */
      }
    })());
  });

  for (let i = 0; i < routes.length; i++) {
    const route = routes[i];
    process.stdout.write(`[${i + 1}/${routes.length}] ${route} ... `);
    const page = await context.newPage();
    try {
      // NB: don't wait for 'networkidle' — Framer's looping videos and analytics
      // beacons keep the network busy forever, so it never fires. Use 'load' plus
      // a scroll to trigger lazy assets, then a short settle.
      const resp = await page.goto(route, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForLoadState('load').catch(() => {});
      await autoScroll(page);
      try { await page.evaluate(() => document.fonts && document.fonts.ready); } catch {}
      await page.waitForTimeout(1500);
      await Promise.all(pending.splice(0));
      const html = resp ? await resp.text() : await page.content();
      pageHtml.set(normalizeUrl(route), html);
      console.log('ok');
    } catch (e) {
      console.log(`FAILED (${e.message})`);
    } finally {
      await page.close();
    }
  }
  await Promise.all(pending.splice(0));
  await browser.close();

  console.log(`\nCaptured ${assets.size} assets across ${pageHtml.size} pages.`);

  // Chase down any remaining Framer references — responsive image variants and
  // dynamically-imported icon/code modules the live render didn't request.
  await resolveRemaining(assets, pageHtml);

  console.log(`\nTotal ${assets.size} assets. Rewriting references to local paths...\n`);

  // Build the absolute-URL -> local-path map for every captured asset.
  const urlToLocal = new Map();
  for (const [url, asset] of assets) urlToLocal.set(url, '/' + assetLocalPath(url, asset.contentType));

  // ----- 4a. Rewrite each page's HTML -----
  for (const [route, html] of pageHtml) {
    const rewritten = rewriteHtml(html, route, urlToLocal, routeSet);
    await writeFile(routeToFile(route), rewritten);
  }

  // ----- 4b. Rewrite + write text assets; copy binaries -----
  const TEXT = /(text|javascript|json|css|xml|svg)/i;
  for (const [url, asset] of assets) {
    const local = assetLocalPath(url, asset.contentType);
    if (TEXT.test(asset.contentType) || /\.(css|js|mjs|json|svg|map)$/i.test(url.split('?')[0])) {
      let text = asset.buffer.toString('utf8');
      text = replaceAbsoluteUrls(text, urlToLocal);
      await writeFile(local, text);
    } else {
      await writeFile(local, asset.buffer);
    }
  }

  // ----- 5. Deploy helpers -----
  await writeFile('vercel.json', JSON.stringify({ cleanUrls: true, trailingSlash: false }, null, 2));
  await writeFile('_redirects', '/*    /:splat    200\n');
  // Service worker: intercepts runtime-built Framer URLs and serves local copies.
  await writeFile('sw.js', await fs.readFile(path.join(__dirname, 'sw.template.js')));

  // ----- 6. Image optimisation -----
  await optimizeImages(outDir);

  const { stdout: duOut } = await execAsync(`du -sm "${outDir}"`).catch(() => ({ stdout: '' }));
  const diskMB = duOut ? duOut.split('\t')[0] : '?';

  console.log('Done.');
  console.log(`  Pages:  ${pageHtml.size}`);
  console.log(`  Assets: ${assets.size}`);
  console.log(`  Size:   ~${diskMB} MB on disk`);
  console.log(`  Output: ${outDir}\n`);
  console.log('Preview locally:');
  console.log(`  cd ${path.relative(process.cwd(), outDir) || '.'} && python3 -m http.server 8000`);
  console.log('Then open http://localhost:8000\n');
}

// ---------------------------------------------------------------------------
// Image optimisation (baked in — keeps exports under Vercel's 100 MB limit)
// ---------------------------------------------------------------------------
async function optimizeImages(dir) {
  // Check sips is available (macOS built-in; skip silently on other platforms).
  try { await execAsync('which sips'); } catch { return; }

  const { stdout } = await execAsync(
    `find "${dir}/assets" -type f \\( -iname "*.jpg" -o -iname "*.jpeg" \\) 2>/dev/null`
  ).catch(() => ({ stdout: '' }));

  const jpgs = stdout.trim().split('\n').filter(Boolean);
  if (jpgs.length === 0) return;

  process.stdout.write(`\nOptimising ${jpgs.length} JPEG(s) with sips... `);
  let done = 0;
  // Process in batches of 8 so we don't spawn hundreds of processes at once.
  const BATCH = 8;
  for (let i = 0; i < jpgs.length; i += BATCH) {
    await Promise.all(jpgs.slice(i, i + BATCH).map(async (f) => {
      try {
        await execAsync(
          `sips -s format jpeg -s formatOptions 72 --resampleHeightWidthMax 1920 "${f}" --out "${f}"`
        );
        done++;
      } catch { /* skip unreadable files */ }
    }));
  }
  console.log(`done (${done} files).`);
}

// ---------------------------------------------------------------------------
// Rewriting
// ---------------------------------------------------------------------------
function replaceAbsoluteUrls(text, urlToLocal) {
  // Replace longest URLs first so shorter ones can't partial-match inside them.
  const urls = [...urlToLocal.keys()].sort((a, b) => b.length - a.length);
  for (const url of urls) {
    const local = urlToLocal.get(url);
    if (text.includes(url)) text = text.split(url).join(local);
    const protoRel = url.replace(/^https?:/i, '');
    if (text.includes(protoRel)) text = text.split(protoRel).join(local);
  }
  return text;
}

function rewriteHtml(html, pageUrl, urlToLocal, routeSet) {
  const $ = cheerio.load(html, { decodeEntities: false });

  const toLocalAsset = (val) => {
    const abs = tryResolve(val, pageUrl);
    return abs && urlToLocal.has(abs) ? urlToLocal.get(abs) : null;
  };

  // src / href / poster on any element
  $('[src],[href],[poster]').each((_, el) => {
    for (const attr of ['src', 'href', 'poster']) {
      const val = $(el).attr(attr);
      if (!val) continue;
      const local = toLocalAsset(val);
      if (local) { $(el).attr(attr, local); continue; }
      // internal page link?
      if (attr === 'href' && $(el).is('a')) {
        const abs = tryResolve(val.split('#')[0], pageUrl);
        if (abs && routeSet.has(normalizeUrl(abs))) {
          const hash = val.includes('#') ? '#' + val.split('#')[1] : '';
          $(el).attr('href', '/' + routeToFile(abs) + hash);
        }
      }
    }
  });

  // srcset (img / source)
  $('[srcset]').each((_, el) => {
    const val = $(el).attr('srcset');
    const rewritten = val.split(',').map((part) => {
      const bits = part.trim().split(/\s+/);
      const local = toLocalAsset(bits[0]);
      if (local) bits[0] = local;
      return bits.join(' ');
    }).join(', ');
    $(el).attr('srcset', rewritten);
  });

  // inline style="...url(...)..."
  $('[style]').each((_, el) => {
    const val = $(el).attr('style');
    if (/url\(/i.test(val)) $(el).attr('style', rewriteCssUrls(val, pageUrl, urlToLocal));
  });

  // <style> blocks
  $('style').each((_, el) => {
    const css = $(el).html();
    if (css && /url\(/i.test(css)) $(el).html(rewriteCssUrls(css, pageUrl, urlToLocal));
  });

  // Register the service worker that intercepts any runtime-built Framer URLs
  // (icon modules etc.) and serves the local copy instead.
  $('head').append(
    "<script>if('serviceWorker' in navigator){window.addEventListener('load'," +
    "function(){navigator.serviceWorker.register('/sw.js').catch(function(){})})}</script>"
  );

  // Catch absolute URLs left inside importmaps, inline scripts, JSON-LD, etc.
  let out = $.html();
  out = replaceAbsoluteUrls(out, urlToLocal);
  return out;
}

function rewriteCssUrls(css, baseUrl, urlToLocal) {
  return css.replace(/url\((['"]?)([^'")]+)\1\)/gi, (full, q, u) => {
    const abs = tryResolve(u, baseUrl);
    return abs && urlToLocal.has(abs) ? `url(${urlToLocal.get(abs)})` : full;
  });
}

function tryResolve(raw, baseUrl) {
  if (!raw || /^data:/i.test(raw)) return null;
  try {
    const u = new URL(raw, baseUrl);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

run().catch((e) => {
  console.error('\nExport failed:', e);
  process.exit(1);
});
