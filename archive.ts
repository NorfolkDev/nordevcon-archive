#!/usr/bin/env node
/**
 * Snapshot a live NorDevCon website into a static, self-contained archive.
 *
 *     node archive.ts 2026                                 # crawl https://2026.nordevcon.com
 *     node archive.ts 2027 --source nordevcon.com --banner # archive the live site before replacing it
 *
 * What it does, for every page reachable by internal links from "/":
 *   - inlines every stylesheet (incl. @import) and script into the HTML
 *   - downloads images, fonts, icons and linked files (PDFs etc.), including ones
 *     hosted elsewhere (Sessionize, S3, Airtable, Google Fonts) into /_ext/<host>/
 *   - re-fetches dead @font-face files from Google Fonts
 *   - rewrites absolute links to the site itself into root-relative ones
 *   - replaces forms that POST back to the site with a "this form is closed" note,
 *     drops captcha / analytics scripts, CSRF tokens and preload hints, decodes
 *     Cloudflare email obfuscation
 *   - writes /path as path.html (Cloudflare Pages maps /path -> path.html)
 *
 * Output goes to sites/<year>/ (deploy that folder as-is), a report to reports/<year>.json.
 * Node 24+ (runs the TypeScript directly), no dependencies.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const ROOT = import.meta.dirname;
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0 Safari/537.36 nordevcon-archiver/1.0";

// Scripts that only make sense on a live site.
const BLOCKED_SCRIPT_HOSTS = new Set([
  "challenges.cloudflare.com", // Turnstile
  "static.cloudflareinsights.com", // CF web analytics beacon (Pages can re-add it)
  "js.hsforms.net",
  "www.google.com", // reCAPTCHA
  "www.gstatic.com",
]);
const ROOT_EXTRAS = [
  "/favicon.ico",
  "/favicon.svg",
  "/robots.txt",
  "/manifest.json",
  "/site.webmanifest",
  "/apple-touch-icon.png",
  "/browserconfig.xml",
];

// --- HTML tag matching (attribute values may legitimately contain ">", e.g. Alpine's "=>") ---
const ATTR = String.raw`(?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)`;
const ATTR_RE = new RegExp(String.raw`([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?`, "g");
const tagRe = (names: string, flags = "gi") => new RegExp(String.raw`<(${names})\b(${ATTR}*)\s*/?>`, flags);

const LINK_TAG = tagRe("link");
const A_TAG = tagRe("a|area");
const META_TAG = tagRe("meta");
const SRC_TAG = tagRe("img|source|video|audio|input|image|use|track");
const SCRIPT_EL = new RegExp(String.raw`<script\b(${ATTR}*)\s*>([\s\S]*?)</script\s*>`, "gi");
const STYLE_EL = new RegExp(String.raw`(<style\b${ATTR}*\s*>)([\s\S]*?)(</style\s*>)`, "gi");
const FORM_EL = new RegExp(String.raw`<form\b(${ATTR}*)\s*>[\s\S]*?</form\s*>`, "gi");
const STYLE_ATTR = /(\sstyle\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi;

const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi;
const FONT_FACE = /(?:\/\*[^*]*\*\/\s*)?@font-face\s*\{[^}]*\}/gi;
const CSS_IMPORT = /@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?\s*([^;]*);/gi;

const ASSET_EXT = "png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|pdf|mp4|webm|mp3|ics|zip";
const ABS_ASSET = new RegExp(
  String.raw`https?://[A-Za-z0-9.-]+/[^\s"'<>()\\,]*?\.(?:${ASSET_EXT})(?:\?[^\s"'<>()\\,]*)?(?![\w/.%-])`,
  "gi",
);
const ROOT_ASSET = new RegExp(
  String.raw`(?<=["'(=\s])/(?!/)[^\s"'<>()\\,]*?\.(?:${ASSET_EXT})(?:\?[^\s"'<>()\\,]*)?(?![\w/.%-])`,
  "gi",
);
const PAGE_EXT = new Set(["", ".html", ".htm", ".php"]);
const MODULE_IMPORTS =
  /(?:^|[;\s})])(?:import\s*(?:["'{*]|[\w$]+\s*(?:,|from))|import\s*\(|export\s*(?:\*|\{[^}]*\})\s*from)/;

const MIME_EXT: Record<string, string> = {
  "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
  "image/avif": ".avif", "image/svg+xml": ".svg", "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico", "font/woff2": ".woff2", "font/woff": ".woff", "font/ttf": ".ttf",
  "application/pdf": ".pdf", "text/css": ".css", "text/javascript": ".js",
  "application/javascript": ".js", "application/json": ".json", "application/manifest+json": ".webmanifest",
  "text/plain": ".txt", "text/html": ".html", "text/calendar": ".ics", "video/mp4": ".mp4",
};

const CLOSED_FORM =
  '<div class="archive-form-closed" style="padding:1rem 1.25rem;border:2px dashed currentColor;' +
  'border-radius:.5rem;margin:1rem 0;opacity:.85">This form is closed &mdash; you are viewing an ' +
  'archive of a past conference. See <a href="@@NORDEVCON_HOME@@" style="text-decoration:underline">' +
  "nordevcon.com</a> for the current event.</div>";

// ---------- small helpers ----------
type Attrs = [name: string, value: string | null][];

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–",
};
const unescapeHtml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) =>
    e[0] === "#"
      ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
      : (NAMED_ENTITIES[e] ?? m),
  );
const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" })[c]!);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const unquote = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
// Percent-encode a local path, leaving / - _ . ~ @ + alone.
const quotePath = (s: string) =>
  s.replace(/[^A-Za-z0-9/\-_.~@+]/gu, (c) =>
    encodeURIComponent(c).replace(/[!'()*]/g, (x) => "%" + x.charCodeAt(0).toString(16).toUpperCase()),
  );
const defrag = (u: string) => u.split("#")[0];
const urljoin = (base: string, href: string) => {
  try {
    return new URL(href, base).href;
  } catch {
    return href;
  }
};
const parseUrl = (u: string): URL | null => {
  try {
    return new URL(u);
  } catch {
    return null;
  }
};
const isHttp = (u: string) => u.startsWith("http://") || u.startsWith("https://");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function parseAttrs(s: string): Attrs {
  return [...s.matchAll(ATTR_RE)].map((m) => {
    const v = m[2] ?? m[3] ?? m[4];
    return [m[1].toLowerCase(), v === undefined ? null : unescapeHtml(v)];
  });
}
/** Value of an attribute ("" when present without a value), or undefined when absent. */
function attr(attrs: Attrs, name: string): string | undefined {
  const hit = attrs.find(([k]) => k === name);
  return hit ? (hit[1] ?? "") : undefined;
}
const buildAttrs = (attrs: Attrs) =>
  attrs.map(([k, v]) => (v === null ? ` ${k}` : ` ${k}="${escapeHtml(v)}"`)).join("");
const splitSrcset = (v: string) =>
  v.split(",").map((p) => p.trim()).filter(Boolean).map((p) => p.split(/\s+/)[0]);
const jsInline = (code: string) => code.replace(/<\/(script)/gi, (_, s: string) => `<\\/${s}`);

function decodeCfEmail(hex: string): string {
  const key = parseInt(hex.slice(0, 2), 16);
  let out = "";
  for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
  return out;
}

/** String.replace with an async callback (callbacks run one at a time, in order). */
async function replaceAsync(s: string, re: RegExp, fn: (m: RegExpExecArray) => Promise<string>): Promise<string> {
  let out = "";
  let last = 0;
  for (const m of s.matchAll(re)) {
    out += s.slice(last, m.index) + (await fn(m as RegExpExecArray));
    last = m.index! + m[0].length;
  }
  return out + s.slice(last);
}

function* walk(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

// ---------- fetching ----------
class Resp {
  status: number;
  url: string;
  ctype: string;
  body: Buffer;

  constructor(status: number, url: string, ctype: string, body: Buffer) {
    this.status = status;
    this.url = url;
    this.ctype = ctype;
    this.body = body;
  }

  get isHtml(): boolean {
    if (this.ctype) return this.ctype.includes("html");
    const head = this.body.subarray(0, 64).toString("utf8").trimStart().slice(0, 15).toLowerCase();
    return head.startsWith("<!doctype html") || head.startsWith("<html");
  }

  get text(): string {
    const charset = /charset=([\w-]+)/.exec(this.ctype)?.[1] ?? "utf-8";
    try {
      return new TextDecoder(charset).decode(this.body);
    } catch {
      return new TextDecoder().decode(this.body);
    }
  }
}

class Fetcher {
  private cache = new Map<string, Promise<Resp>>();
  private active = 0;
  private waiting: (() => void)[] = [];
  private delay: number;
  private workers: number;

  constructor(delay: number, workers: number) {
    this.delay = delay;
    this.workers = workers;
  }

  get(url: string): Promise<Resp> {
    let p = this.cache.get(url);
    if (!p) {
      p = this.limited(() => this.fetchWithRetry(url));
      this.cache.set(url, p);
    }
    return p;
  }

  private async limited<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.workers) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  private async fetchWithRetry(url: string): Promise<Resp> {
    let last: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await sleep(this.delay * 1000);
        const r = await fetch(url, {
          headers: { "User-Agent": UA, Accept: "*/*" },
          redirect: "follow",
          signal: AbortSignal.timeout(30_000),
        });
        if ([429, 500, 502, 503, 504].includes(r.status) && attempt < 3) {
          await r.arrayBuffer().catch(() => undefined);
          await sleep(2 ** attempt * 2000);
          continue;
        }
        return new Resp(r.status, r.url || url, r.headers.get("content-type") ?? "", Buffer.from(await r.arrayBuffer()));
      } catch (e) {
        last = e;
        await sleep(2 ** attempt * 1000);
      }
    }
    return new Resp(0, url, "", Buffer.from(String(last)));
  }
}

// ---------- archiver ----------
interface Options {
  year: number;
  source?: string;
  publicHost?: string;
  out?: string;
  banner: boolean;
  js: "auto" | "strip";
  maxPages: number;
  workers: number;
  delay: number;
}

interface Report {
  year: number;
  source: string;
  public_host: string;
  archived_at: string;
  pages: { path: string; file: string; bytes: number }[];
  failed_assets: Record<string, number>;
  broken_links: Record<string, number | string>;
  query_links: string[];
  forms_removed: string[];
  scripts_removed: string[];
  modules_stripped_pages: string[];
  missing_local_refs: Record<string, string[]>;
  fonts_restored_from_google?: string[];
  asset_count?: number;
  total_bytes?: number;
}

class Archiver {
  year: number;
  source: string;
  publicHost: string;
  hosts: Set<string>;
  base: string;
  out: string;
  opts: Options;
  fetch: Fetcher;
  assets = new Map<string, string | null>(); // absolute url -> local url path (null = failed)
  report: Report;

  constructor(opts: Options) {
    this.opts = opts;
    this.year = opts.year;
    this.source = opts.source ?? `${opts.year}.nordevcon.com`;
    this.publicHost = opts.publicHost ?? `${opts.year}.nordevcon.com`;
    // --source is a host (crawled over https) or a full URL, e.g. a local build at http://localhost:8790
    this.base = (this.source.includes("://") ? this.source : `https://${this.source}`).replace(/\/+$/, "");
    const host = new URL(this.base).host.toLowerCase();
    this.hosts = new Set([host, "www." + host]);
    this.out = path.resolve(opts.out ?? path.join(ROOT, "sites", String(opts.year)));
    this.fetch = new Fetcher(opts.delay, opts.workers);
    this.report = {
      year: this.year,
      source: this.base,
      public_host: this.publicHost,
      archived_at: new Date().toISOString().replace(/\.\d+Z$/, "+00:00"),
      pages: [],
      failed_assets: {},
      broken_links: {},
      query_links: [],
      forms_removed: [],
      scripts_removed: [],
      modules_stripped_pages: [],
      missing_local_refs: {},
    };
  }

  // ---------- helpers ----------
  isSelf(url: string): boolean {
    return this.hosts.has(parseUrl(url)?.host.toLowerCase() ?? "");
  }

  pageFile(p: string): string {
    p = unquote(p);
    if (p === "/" || p.endsWith("/")) p += "index.html";
    else if (![".html", ".htm"].includes(path.posix.extname(p).toLowerCase())) p += ".html";
    return this.safe(p);
  }

  safe(p: string): string {
    const norm = path.posix.normalize("/" + p.replace(/^\/+/, ""));
    const dest = path.resolve(this.out, "." + norm);
    if (dest !== this.out && !dest.startsWith(this.out + path.sep)) throw new Error(`unsafe path ${p}`);
    return dest;
  }

  localPath(url: string, ctype: string): string {
    const sp = new URL(url);
    let p = unquote(sp.pathname) || "/";
    if (!this.isSelf(url)) p = `/_ext/${sp.hostname}${p}`;
    if (p.endsWith("/")) p += "index";
    let ext = path.posix.extname(p);
    let stem = p.slice(0, p.length - ext.length);
    const query = sp.search.slice(1);
    if (query) stem += "-" + createHash("sha1").update(query).digest("hex").slice(0, 8);
    if (!ext) ext = MIME_EXT[ctype.split(";")[0].trim()] ?? "";
    return path.posix.normalize(stem + ext);
  }

  save(local: string, data: Buffer | string) {
    const dest = this.safe(local);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, data);
  }

  /** Download an asset once; return the root-relative URL to use for it. */
  async asset(url: string): Promise<string | null> {
    url = defrag(url);
    if (this.assets.has(url)) return this.assets.get(url)!;
    const r = await this.fetch.get(url);
    if (this.assets.has(url)) return this.assets.get(url)!;
    if (r.status !== 200 || !parseUrl(url)) {
      this.assets.set(url, null);
      this.report.failed_assets[url] = r.status;
      return null;
    }
    const local = this.localPath(url, r.ctype);
    let body: Buffer | string = r.body;
    if (local.endsWith(".webmanifest") || local.endsWith("manifest.json")) body = await this.rewriteManifest(r, url);
    this.save(local, body);
    const localUrl = quotePath(local);
    this.assets.set(url, localUrl);
    return localUrl;
  }

  async ensureAssets(urls: Iterable<string>) {
    const todo = [...new Set([...urls].map(defrag))].filter((u) => isHttp(u) && !this.assets.has(u));
    await Promise.all(todo.map((u) => this.asset(u)));
  }

  localFor(url: string): string | null {
    return this.assets.get(defrag(url)) ?? null;
  }

  async rewriteManifest(r: Resp, url: string): Promise<Buffer | string> {
    let data: unknown;
    try {
      data = JSON.parse(r.text);
    } catch {
      return r.body;
    }
    const icons = (data as { icons?: unknown })?.icons;
    if (Array.isArray(icons)) {
      for (const icon of icons) {
        if (icon && typeof icon === "object" && typeof icon.src === "string" && icon.src) {
          const local = await this.asset(urljoin(url, icon.src));
          if (local) icon.src = local;
        }
      }
    }
    return JSON.stringify(data, null, 2);
  }

  // ---------- crawl ----------
  async crawl(): Promise<{ pages: Map<string, Resp>; linkedFiles: Set<string> }> {
    const queue = ["/"];
    const seen = new Set<string>();
    const pages = new Map<string, Resp>();
    const linkedFiles = new Set<string>();
    while (queue.length && pages.size < this.opts.maxPages) {
      const p = queue.shift()!;
      if (seen.has(p)) continue;
      seen.add(p);
      const r = await this.fetch.get(this.base + p);
      if (r.status !== 200) {
        this.report.broken_links[p] = r.status;
        continue;
      }
      if (!this.isSelf(r.url)) {
        this.report.broken_links[p] = `redirects off-site to ${r.url}`;
        continue;
      }
      if (!r.isHtml) {
        linkedFiles.add(this.base + p);
        continue;
      }
      pages.set(p, r);
      console.error(`  page ${p}`);
      for (const m of r.text.matchAll(A_TAG)) {
        const href = attr(parseAttrs(m[2]), "href");
        if (!href || /^(#|mailto:|tel:|javascript:)/.test(href)) continue;
        const sp = parseUrl(urljoin(r.url, href));
        if (!sp || !["http:", "https:"].includes(sp.protocol) || !this.isSelf(sp.href)) continue;
        const target = sp.pathname || "/";
        if (target.startsWith("/cdn-cgi/")) continue;
        if (sp.search) this.report.query_links.push(`${p} -> ${target}${sp.search}`);
        if (PAGE_EXT.has(path.posix.extname(target).toLowerCase())) {
          if (!seen.has(target)) queue.push(target);
        } else {
          linkedFiles.add(`${sp.protocol}//${sp.host}${target}${sp.search}`);
        }
      }
    }
    if (queue.length) console.error(`  ! stopped at --max-pages ${this.opts.maxPages}`);
    return { pages, linkedFiles };
  }

  // ---------- CSS ----------
  async inlineCss(css: string, baseUrl: string, depth = 0): Promise<string> {
    css = await replaceAsync(css, CSS_IMPORT, async (m) => {
      if (depth > 5) return m[0];
      const u = urljoin(baseUrl, m[1]);
      const r = await this.fetch.get(u);
      if (r.status !== 200) {
        this.report.failed_assets[u] = r.status;
        return m[0];
      }
      const body = await this.inlineCss(r.text, r.url, depth + 1);
      const media = m[2].trim();
      return media ? `@media ${media}{${body}}` : body;
    });

    const skip = (u: string) => !u || /^(data:|#|about:)/.test(u);
    const urlOf = (m: RegExpMatchArray) => (m[1] ?? m[2] ?? m[3]).trim();
    await this.ensureAssets(
      [...css.matchAll(CSS_URL)].map(urlOf).filter((u) => !skip(u)).map((u) => urljoin(baseUrl, u)),
    );

    const failed = new Set<string>();
    css = css.replace(CSS_URL, (...args) => {
      const m = args as unknown as RegExpMatchArray;
      const u = urlOf(m);
      if (skip(u)) return m[0];
      const abs = urljoin(baseUrl, u);
      const local = this.localFor(abs);
      if (!local) failed.add(abs);
      return `url("${local ?? abs}")`;
    });
    if (failed.size && depth === 0) css = await this.restoreFonts(css, failed);
    return css.replaceAll("</style", () => "<\\/style");
  }

  /** @font-face files that no longer exist (e.g. a Laravel font cache that was
   *  cleared) are re-fetched from Google Fonts by family/weight/style. */
  async restoreFonts(css: string, failed: Set<string>): Promise<string> {
    const wanted = new Map<string, Set<string>>();
    const stripped = css.replace(FONT_FACE, (block) => {
      if (![...failed].some((f) => block.includes(`"${f}"`))) return block;
      const fam = /font-family:\s*['"]?([^;'"]+)/.exec(block);
      if (!fam) return block;
      const w = /font-weight:\s*([\d\s]+)/.exec(block);
      const weight = (w ? w[1].trim() : "400").replace(/\s+/g, "..");
      const ital = /font-style:\s*italic/.test(block) ? "1" : "0";
      const name = fam[1].trim();
      if (!wanted.has(name)) wanted.set(name, new Set());
      wanted.get(name)!.add(`${ital},${weight}`);
      return "";
    });
    if (!wanted.size) return css;
    const fams = [...wanted.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([f, v]) => `family=${encodeURIComponent(f).replace(/%20/g, "+")}:ital,wght@${[...v].sort().join(";")}`)
      .join("&");
    const r = await this.fetch.get(`https://fonts.googleapis.com/css2?${fams}&display=swap`);
    if (r.status !== 200) return css;
    this.report.fonts_restored_from_google = [
      ...new Set([...(this.report.fonts_restored_from_google ?? []), ...wanted.keys()]),
    ].sort();
    for (const f of failed) delete this.report.failed_assets[f];
    return stripped + "\n" + (await this.inlineCss(r.text, r.url, 1));
  }

  // ---------- page processing ----------
  async process(pagePath: string, r: Resp): Promise<string> {
    const pageUrl = r.url;
    let text = r.text;
    let strippedModules = false;

    // Cloudflare email obfuscation -> plain mailto
    text = text.replace(
      /href="\/cdn-cgi\/l\/email-protection#([0-9a-fA-F]+)"/g,
      (_, hex: string) => `href="mailto:${escapeHtml(decodeCfEmail(hex))}"`,
    );
    text = text.replace(
      /<(span|a)\b[^>]*class="__cf_email__"[^>]*data-cfemail="([0-9a-fA-F]+)"[^>]*>[\s\S]*?<\/\1>/g,
      (_, _tag: string, hex: string) => escapeHtml(decodeCfEmail(hex)),
    );

    // Forms posting to a third party (e.g. Mailchimp) keep working; ones posting to us can't.
    text = text.replace(FORM_EL, (m0, a0: string) => {
      const a = parseAttrs(a0);
      const action = urljoin(pageUrl, attr(a, "action") ?? "");
      if ((attr(a, "method") ?? "get").toLowerCase() === "post" && this.isSelf(action)) {
        this.report.forms_removed.push(`${pagePath} -> ${attr(a, "action")}`);
        return CLOSED_FORM;
      }
      return m0;
    });
    text = text.replace(META_TAG, (m0, _t: string, a0: string) =>
      attr(parseAttrs(a0), "name") === "csrf-token" ? "" : m0,
    );

    // Existing <style> blocks first, so stylesheets inlined below aren't processed twice.
    text = await replaceAsync(text, STYLE_EL, async (m) => m[1] + (await this.inlineCss(m[2], pageUrl)) + m[3]);

    // Stylesheets -> <style>; resource hints dropped
    const cssUrls: string[] = [];
    for (const m of text.matchAll(LINK_TAG)) {
      const a = parseAttrs(m[2]);
      const href = attr(a, "href");
      if ((attr(a, "rel") ?? "").toLowerCase().split(/\s+/).includes("stylesheet") && href)
        cssUrls.push(urljoin(pageUrl, href));
    }
    await Promise.all(cssUrls.map((u) => this.fetch.get(u)));

    text = await replaceAsync(text, LINK_TAG, async (m) => {
      const a = parseAttrs(m[2]);
      const rel = new Set((attr(a, "rel") ?? "").toLowerCase().split(/\s+/));
      const href = attr(a, "href");
      if (["preload", "modulepreload", "prefetch", "preconnect", "dns-prefetch"].some((x) => rel.has(x))) {
        if (rel.has("preload") && ["image", "font"].includes(attr(a, "as") ?? "")) return m[0];
        return "";
      }
      if (rel.has("stylesheet") && href) {
        const u = urljoin(pageUrl, href);
        const cr = await this.fetch.get(u);
        if (cr.status !== 200) {
          this.report.failed_assets[u] = cr.status;
          return m[0];
        }
        const media = attr(a, "media");
        const mediaAttr = media && media !== "all" ? ` media="${escapeHtml(media)}"` : "";
        return `<style${mediaAttr}>${await this.inlineCss(cr.text, cr.url)}</style>`;
      }
      return m[0];
    });

    text = await replaceAsync(text, STYLE_ATTR, async (m) => {
      const val = unescapeHtml(m[2] ?? m[3]);
      if (!val.includes("url(")) return m[0];
      return `${m[1]}"${escapeHtml(await this.inlineCss(val, pageUrl))}"`;
    });

    // Scripts -> inline. Deferred/async classic scripts move to the end of <body>
    // so they still run after the DOM (and __NEXT_DATA__) exists.
    const scriptUrls = [...text.matchAll(SCRIPT_EL)]
      .map((m) => attr(parseAttrs(m[1]), "src"))
      .filter((s): s is string => !!s)
      .map((s) => urljoin(pageUrl, s));
    await Promise.all(scriptUrls.map((u) => this.fetch.get(u)));

    let moduleUnsafe = this.opts.js === "strip";
    if (!moduleUnsafe) {
      for (const m of text.matchAll(SCRIPT_EL)) {
        const a = parseAttrs(m[1]);
        if ((attr(a, "type") ?? "").toLowerCase() !== "module") continue;
        const src = attr(a, "src");
        const code = src ? (await this.fetch.get(urljoin(pageUrl, src))).text : m[2];
        if (MODULE_IMPORTS.test(code)) {
          moduleUnsafe = true;
          break;
        }
      }
    }

    const deferred: string[] = [];
    text = await replaceAsync(text, SCRIPT_EL, async (m) => {
      const a = parseAttrs(m[1]);
      const src = attr(a, "src");
      const typ = (attr(a, "type") ?? "").toLowerCase();
      const isModule = typ === "module";
      if (isModule && moduleUnsafe) {
        strippedModules = true;
        return "";
      }
      if (this.opts.js === "strip" && ["", "text/javascript", "application/javascript", "module"].includes(typ)) {
        this.report.scripts_removed.push(`${pagePath}: ${src || "inline"}`);
        return "";
      }
      if (!src) return m[0];
      const u = urljoin(pageUrl, src);
      const host = parseUrl(u)?.hostname.toLowerCase() ?? "";
      if (BLOCKED_SCRIPT_HOSTS.has(host) || u.includes("/cdn-cgi/")) {
        this.report.scripts_removed.push(`${pagePath}: ${u}`);
        return "";
      }
      const sr = await this.fetch.get(u);
      if (sr.status !== 200) {
        this.report.failed_assets[u] = sr.status;
        this.report.scripts_removed.push(`${pagePath}: ${u} (HTTP ${sr.status})`);
        return "";
      }
      const keep = a.filter(([k]) => ["type", "nomodule", "id"].includes(k) || k.startsWith("data-"));
      const tag = `<script${buildAttrs(keep)}>${jsInline(sr.text)}</script>`;
      if (!isModule && (attr(a, "defer") !== undefined || attr(a, "async") !== undefined)) {
        deferred.push(tag);
        return "";
      }
      return tag;
    });
    if (deferred.length) {
      let idx = text.toLowerCase().lastIndexOf("</body");
      if (idx === -1) idx = text.length;
      text = text.slice(0, idx) + deferred.join("\n") + "\n" + text.slice(idx);
    }
    if (strippedModules) this.report.modules_stripped_pages.push(pagePath);

    // Absolute links to this site -> root-relative (also inside JSON, where "/" is escaped as "\/")
    for (const h of [...this.hosts].sort((a, b) => b.length - a.length)) {
      for (const scheme of ["https:", "http:", ""]) {
        const pre = `${scheme}//${h}`;
        text = text.replace(new RegExp(escapeRe(pre) + `(?=["'<\\s])`, "g"), () => "/");
        text = text.replaceAll(pre + "/", () => "/");
        const jpre = pre.replaceAll("/", "\\/");
        text = text.replace(new RegExp(escapeRe(jpre) + '(?=")', "g"), () => "\\/");
        text = text.replaceAll(jpre + "\\/", () => "\\/");
      }
    }

    // Assets: attribute-based + anything that looks like an asset URL (incl. JSON blobs)
    const found = new Map<string, string>(); // raw string as written -> absolute url
    for (const m of text.matchAll(SRC_TAG)) {
      for (const [k, v] of parseAttrs(m[2])) {
        if (!v) continue;
        if (["src", "poster", "data-src", "href", "xlink:href"].includes(k)) found.set(v, urljoin(pageUrl, v));
        else if (["srcset", "data-srcset"].includes(k))
          for (const s of splitSrcset(v)) found.set(s, urljoin(pageUrl, s));
      }
    }
    for (const m of text.matchAll(LINK_TAG)) {
      const a = parseAttrs(m[2]);
      const rel = (attr(a, "rel") ?? "").toLowerCase().split(/\s+/);
      const href = attr(a, "href");
      if (href && rel.some((x) => ["icon", "apple-touch-icon", "mask-icon", "manifest", "image_src", "preload", "shortcut"].includes(x)))
        found.set(href, urljoin(pageUrl, href));
    }
    for (const m of text.matchAll(META_TAG)) {
      const a = parseAttrs(m[2]);
      const key = (attr(a, "property") || attr(a, "name") || "").toLowerCase();
      const content = attr(a, "content");
      if (content && ["og:image", "og:image:secure_url", "twitter:image", "msapplication-tileimage"].includes(key))
        found.set(content, urljoin(pageUrl, content));
    }
    const plain = text.replaceAll("\\/", "/").replaceAll("&amp;", "&");
    for (const m of plain.matchAll(ABS_ASSET)) found.set(m[0], m[0]);
    // Root-relative paths spotted in text/JS are guesses (often fragments joined onto a base
    // URL at runtime): download them if they exist, but don't report the misses.
    const guesses = new Set<string>();
    for (const m of plain.matchAll(ROOT_ASSET)) {
      if (found.has(m[0])) continue;
      found.set(m[0], urljoin(pageUrl, m[0]));
      guesses.add(defrag(urljoin(pageUrl, m[0])));
    }
    for (const [raw, u] of found)
      if (!isHttp(u) || /^(data:|#|\/_ext\/)/.test(raw)) found.delete(raw);
    const alreadyFailed = new Set(Object.keys(this.report.failed_assets));
    await this.ensureAssets(found.values());
    for (const u of guesses) if (!alreadyFailed.has(u)) delete this.report.failed_assets[u];

    const replacements = new Map<string, string>();
    for (const [raw, u] of found) {
      const local = this.localFor(u);
      if (!local) continue;
      const sp = parseUrl(u);
      if (sp && this.isSelf(u) && !sp.search && unquote(sp.pathname) === unquote(local)) continue;
      for (const variant of new Set([raw, raw.replaceAll("&", "&amp;")])) {
        replacements.set(variant, local);
        replacements.set(variant.replaceAll("/", "\\/"), local.replaceAll("/", "\\/"));
      }
    }
    for (const raw of [...replacements.keys()].sort((a, b) => b.length - a.length)) {
      if (raw.length > 6) text = text.replaceAll(raw, () => replacements.get(raw)!);
    }

    // Social/canonical metadata must stay absolute
    const absolutise = (v: string) => (v.startsWith("/") && !v.startsWith("//") ? `https://${this.publicHost}${v}` : v);
    text = text.replace(META_TAG, (m0, _t: string, a0: string) => {
      let a = parseAttrs(a0);
      const key = (attr(a, "property") || attr(a, "name") || "").toLowerCase();
      const c = attr(a, "content");
      if ((key.startsWith("og:") || key.startsWith("twitter:")) && c && absolutise(c) !== c) {
        a = a.map(([k, v]) => [k, k === "content" && v ? absolutise(v) : v]);
        return `<meta${buildAttrs(a)}>`;
      }
      return m0;
    });
    text = text.replace(LINK_TAG, (m0, _t: string, a0: string) => {
      let a = parseAttrs(a0);
      const h = attr(a, "href");
      if ((attr(a, "rel") ?? "").toLowerCase().split(/\s+/).includes("canonical") && h && absolutise(h) !== h) {
        a = a.map(([k, v]) => [k, k === "href" && v ? absolutise(v) : v]);
        return `<link${buildAttrs(a)}>`;
      }
      return m0;
    });

    text = text.replaceAll("@@NORDEVCON_HOME@@", () => "https://nordevcon.com");
    if (this.opts.banner) {
      // Pinned to the bottom so it never covers a site's own fixed header; the spacer
      // stops it hiding the end of the page.
      let idx = text.toLowerCase().lastIndexOf("</body");
      if (idx === -1) idx = text.length;
      text = text.slice(0, idx) + this.bannerHtml() + text.slice(idx);
    }
    return text;
  }

  bannerHtml(): string {
    return (
      '<div aria-hidden="true" style="height:48px"></div>' +
      '<div class="archive-banner" role="note" style="position:fixed;left:0;right:0;bottom:0;z-index:2147483647;' +
      "background:#111827;color:#fff;font:600 14px/1.4 system-ui,sans-serif;" +
      'padding:10px 16px;text-align:center">' +
      `This is an archive of Nor(DEV):Con ${this.year} &mdash; thanks for visiting! ` +
      'The current conference is at <a href="https://nordevcon.com" ' +
      'style="color:inherit;text-decoration:underline">nordevcon.com</a>.</div>'
    );
  }

  // ---------- verification ----------
  verify() {
    const missing = new Map<string, string[]>();
    for (const f of walk(this.out)) {
      if (!f.endsWith(".html")) continue;
      const rel = "/" + path.relative(this.out, f).split(path.sep).join("/");
      const body = readFileSync(f, "utf8");
      const refs = new Set<string>();
      for (const m of body.matchAll(/\s(?:href|src|poster)\s*=\s*["'](\/(?!\/)[^"'#?]*)/g)) refs.add(m[1]);
      for (const m of body.matchAll(/\ssrcset\s*=\s*["']([^"']+)/g))
        for (const s of splitSrcset(unescapeHtml(m[1]))) if (s.startsWith("/") && !s.startsWith("//")) refs.add(s);
      for (const ref of refs) {
        const p = unquote(ref.split("?")[0]);
        const cands = p.endsWith("/") ? [p + "index.html"] : [p, p + ".html", p + "/index.html"];
        if (!cands.some((c) => existsSync(this.safe(c)) && statSync(this.safe(c)).isFile())) {
          if (!missing.has(ref)) missing.set(ref, []);
          missing.get(ref)!.push(rel);
        }
      }
    }
    this.report.missing_local_refs = Object.fromEntries(
      [...missing.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v.sort().slice(0, 5)]),
    );
  }

  // ---------- main ----------
  async run() {
    console.error(`Archiving ${this.base} -> ${this.out}`);
    rmSync(this.out, { recursive: true, force: true });
    mkdirSync(this.out, { recursive: true });

    const { pages, linkedFiles } = await this.crawl();
    await this.ensureAssets(linkedFiles);

    for (const extra of ROOT_EXTRAS) {
      const r = await this.fetch.get(this.base + extra);
      if (r.status === 200 && !r.isHtml) await this.asset(this.base + extra);
    }

    for (const [p, r] of pages) {
      const html = await this.process(p, r);
      const dest = this.pageFile(p);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, html, "utf8");
      this.report.pages.push({ path: p, file: path.relative(this.out, dest), bytes: Buffer.byteLength(html) });
    }

    const r404 = await this.fetch.get(`${this.base}/__archive-404-probe-${Date.now()}`);
    if (r404.status === 404 && r404.isHtml && !pages.has("/404"))
      writeFileSync(path.join(this.out, "404.html"), await this.process("/404", r404), "utf8");

    const overrides = path.join(ROOT, "overrides", String(this.year));
    if (existsSync(overrides)) {
      cpSync(overrides, this.out, { recursive: true });
      console.error(`  applied overrides from ${overrides}`);
    }

    this.verify();
    const rep = path.join(ROOT, "reports", `${this.year}.json`);
    mkdirSync(path.dirname(rep), { recursive: true });
    this.report.asset_count = [...this.assets.values()].filter(Boolean).length;
    this.report.total_bytes = [...walk(this.out)].reduce((n, f) => n + statSync(f).size, 0);
    writeFileSync(rep, JSON.stringify(this.report, null, 2) + "\n");

    const r = this.report;
    console.error(
      `\nDone: ${r.pages.length} pages, ${r.asset_count} assets, ` +
        `${((r.total_bytes ?? 0) / 1e6).toFixed(1)} MB -> ${this.out}\n` +
        `  failed assets: ${Object.keys(r.failed_assets).length}  broken links: ${Object.keys(r.broken_links).length}  ` +
        `forms removed: ${r.forms_removed.length}  missing local refs: ${Object.keys(r.missing_local_refs).length}\n` +
        `  report: ${rep}`,
    );
    if (r.modules_stripped_pages.length)
      console.error(
        `  note: ES-module JS that imports other chunks was removed on ${r.modules_stripped_pages.length} ` +
          "page(s); pages are server-rendered and work without it.",
      );
  }
}

// ---------- CLI ----------
const USAGE = `usage: node archive.ts <year> [options]

  --source <host|url>   host to crawl over https, or a full URL such as http://localhost:8790
                        for a local build (default <year>.nordevcon.com)
  --public-host <host>  host the archive will live at (default <year>.nordevcon.com)
  --out <dir>           output directory (default sites/<year>)
  --banner              inject an "this is an archive" banner
  --js auto|strip       auto: inline all JS (drops ES-module JS that can't be inlined); strip: remove JS
  --max-pages <n>       default 1000
  --workers <n>         concurrent requests, default 6
  --delay <seconds>     pause before each request, default 0.05`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    source: { type: "string" },
    "public-host": { type: "string" },
    out: { type: "string" },
    banner: { type: "boolean", default: false },
    js: { type: "string", default: "auto" },
    "max-pages": { type: "string", default: "1000" },
    workers: { type: "string", default: "6" },
    delay: { type: "string", default: "0.05" },
    help: { type: "boolean", short: "h", default: false },
  },
});
const year = Number(positionals[0]);
if (values.help || !Number.isInteger(year) || positionals.length !== 1 || !["auto", "strip"].includes(values.js)) {
  console.error(USAGE);
  process.exit(values.help ? 0 : 2);
}

await new Archiver({
  year,
  source: values.source,
  publicHost: values["public-host"],
  out: values.out,
  banner: values.banner,
  js: values.js as "auto" | "strip",
  maxPages: Number(values["max-pages"]),
  workers: Number(values.workers),
  delay: Number(values.delay),
}).run();
