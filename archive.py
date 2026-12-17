#!/usr/bin/env python3
"""
Snapshot a live NorDevCon website into a static, self-contained archive.

    python3 archive.py 2026                                # crawl https://2026.nordevcon.com
    python3 archive.py 2027 --source nordevcon.com --banner  # archive the live site before replacing it

What it does, for every page reachable by internal links from "/":
  * inlines every stylesheet (incl. @import) and script into the HTML
  * downloads images, fonts, icons and linked files (PDFs etc.), including ones
    hosted elsewhere (Sessionize, S3, Airtable, Google Fonts) into /_ext/<host>/
  * rewrites absolute links to the site itself into root-relative ones
  * replaces forms that POST back to the site with a "this form is closed" note, drops captcha /
    analytics scripts, CSRF tokens and preload hints, decodes Cloudflare
    email obfuscation
  * writes /path as path.html (Cloudflare Pages and serve.py map /path -> path.html)

Output goes to sites/<year>/ (deploy that folder as-is), a report to reports/<year>.json.
Standard library only; Python 3.9+.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import hashlib
import html as htmlmod
import json
import mimetypes
import posixpath
import re
import shutil
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0 Safari/537.36 nordevcon-archiver/1.0"
)

# Scripts that only make sense on a live site.
BLOCKED_SCRIPT_HOSTS = {
    "challenges.cloudflare.com",  # Turnstile
    "static.cloudflareinsights.com",  # CF web analytics beacon (Pages can re-add it)
    "js.hsforms.net",
    "www.google.com",  # reCAPTCHA
    "www.gstatic.com",
}
ROOT_EXTRAS = [
    "/favicon.ico",
    "/favicon.svg",
    "/robots.txt",
    "/manifest.json",
    "/site.webmanifest",
    "/apple-touch-icon.png",
    "/browserconfig.xml",
]

# --- HTML tag matching (attribute values may legitimately contain ">", e.g. Alpine's "=>") ---
ATTR = r"""(?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)"""
ATTR_RE = re.compile(r"""([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?""")


def tag_re(names: str) -> re.Pattern:
    return re.compile(r"<(%s)\b(%s*)\s*/?>" % (names, ATTR), re.I)


LINK_TAG = tag_re("link")
A_TAG = tag_re("a|area")
META_TAG = tag_re("meta")
SRC_TAG = tag_re("img|source|video|audio|input|image|use|track")
BODY_OPEN = tag_re("body")
SCRIPT_EL = re.compile(r"<script\b(%s*)\s*>(.*?)</script\s*>" % ATTR, re.I | re.S)
STYLE_EL = re.compile(r"(<style\b%s*\s*>)(.*?)(</style\s*>)" % ATTR, re.I | re.S)
FORM_EL = re.compile(r"<form\b(%s*)\s*>.*?</form\s*>" % ATTR, re.I | re.S)
STYLE_ATTR = re.compile(r"""(\sstyle\s*=\s*)(?:"([^"]*)"|'([^']*)')""", re.I)

CSS_URL = re.compile(r"""url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)""", re.I)
FONT_FACE = re.compile(r"(?:/\*[^*]*\*/\s*)?@font-face\s*\{[^}]*\}", re.I)
CSS_IMPORT = re.compile(
    r"""@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?\s*([^;]*);""", re.I
)

ASSET_EXT = r"png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|pdf|mp4|webm|mp3|ics|zip"
ABS_ASSET = re.compile(
    r"https?://[A-Za-z0-9.-]+/[^\s\"'<>()\\,]*?\.(?:%s)(?:\?[^\s\"'<>()\\,]*)?(?![\w/.%%-])"
    % ASSET_EXT,
    re.I,
)
ROOT_ASSET = re.compile(
    r"(?<=[\"'(=\s])/(?!/)[^\s\"'<>()\\,]*?\.(?:%s)(?:\?[^\s\"'<>()\\,]*)?(?![\w/.%%-])"
    % ASSET_EXT,
    re.I,
)
PAGE_EXT = {"", ".html", ".htm", ".php"}
MODULE_IMPORTS = re.compile(
    r"""(?:^|[;\s})])(?:import\s*(?:["'{*]|[\w$]+\s*(?:,|from))|import\s*\(|export\s*(?:\*|\{[^}]*\})\s*from)"""
)

CLOSED_FORM = (
    '<div class="archive-form-closed" style="padding:1rem 1.25rem;border:2px dashed currentColor;'
    'border-radius:.5rem;margin:1rem 0;opacity:.85">This form is closed &mdash; you are viewing an '
    'archive of a past conference. See <a href="@@NORDEVCON_HOME@@" style="text-decoration:underline">'
    "nordevcon.com</a> for the current event.</div>"
)


def parse_attrs(s: str) -> list[tuple[str, str | None]]:
    out = []
    for m in ATTR_RE.finditer(s):
        val = next((g for g in m.group(2, 3, 4) if g is not None), None)
        out.append((m.group(1).lower(), htmlmod.unescape(val) if val is not None else None))
    return out


def attr(attrs, name, default=None):
    for k, v in attrs:
        if k == name:
            return v if v is not None else ""
    return default


def build_attrs(attrs) -> str:
    return "".join(
        f" {k}" if v is None else f' {k}="{htmlmod.escape(v, quote=True)}"' for k, v in attrs
    )


def split_srcset(v: str) -> list[str]:
    return [p.strip().split()[0] for p in v.split(",") if p.strip()]


def js_inline(code: str) -> str:
    return re.sub(r"</(script)", r"<\\/\1", code, flags=re.I)


def decode_cf_email(hexstr: str) -> str:
    key = int(hexstr[:2], 16)
    return "".join(chr(int(hexstr[i : i + 2], 16) ^ key) for i in range(2, len(hexstr), 2))


@dataclass
class Resp:
    status: int
    url: str
    ctype: str
    body: bytes

    @property
    def is_html(self) -> bool:
        if self.ctype:
            return "html" in self.ctype
        return self.body.lstrip()[:15].lower().startswith((b"<!doctype html", b"<html"))

    @property
    def text(self) -> str:
        m = re.search(r"charset=([\w-]+)", self.ctype)
        return self.body.decode(m.group(1) if m else "utf-8", errors="replace")


class Fetcher:
    def __init__(self, delay: float):
        self.cache: dict[str, Resp] = {}
        self.lock = threading.Lock()
        self.delay = delay

    def get(self, url: str) -> Resp:
        with self.lock:
            if url in self.cache:
                return self.cache[url]
        resp = self._get(url)
        with self.lock:
            self.cache[url] = resp
        return resp

    def _get(self, url: str) -> Resp:
        url = urllib.parse.quote(url, safe=":/?&=%#+@,;~!$'()*[]")
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
        last = None
        for attempt in range(4):
            try:
                time.sleep(self.delay)
                with urllib.request.urlopen(req, timeout=30) as r:
                    return Resp(r.status, r.geturl(), r.headers.get("Content-Type", ""), r.read())
            except urllib.error.HTTPError as e:
                if e.code in (429, 500, 502, 503, 504) and attempt < 3:
                    time.sleep(2 ** attempt * 2)
                    last = e
                    continue
                return Resp(e.code, url, e.headers.get("Content-Type", "") if e.headers else "", e.read() or b"")
            except Exception as e:  # noqa: BLE001 - network errors of all kinds
                last = e
                time.sleep(2 ** attempt)
        return Resp(0, url, "", str(last).encode())


class Archiver:
    def __init__(self, args):
        self.year = args.year
        self.source = args.source or f"{args.year}.nordevcon.com"
        self.public = args.public_host or f"{args.year}.nordevcon.com"
        self.hosts = {self.source.lower(), "www." + self.source.lower()}
        self.base = f"https://{self.source}"
        self.out = Path(args.out or ROOT / "sites" / str(args.year))
        self.js_mode = args.js
        self.banner = args.banner
        self.max_pages = args.max_pages
        self.fetch = Fetcher(args.delay)
        self.pool = cf.ThreadPoolExecutor(max_workers=args.workers)
        self.assets: dict[str, str | None] = {}  # absolute url -> local url path (None = failed)
        self.report = {
            "year": self.year,
            "source": self.base,
            "public_host": self.public,
            "archived_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "pages": [],
            "failed_assets": {},
            "broken_links": {},
            "query_links": [],
            "forms_removed": [],
            "scripts_removed": [],
            "modules_stripped_pages": [],
            "missing_local_refs": {},
        }

    # ---------- helpers ----------
    def is_self(self, url: str) -> bool:
        return (urllib.parse.urlsplit(url).hostname or "").lower() in self.hosts

    def page_file(self, path: str) -> Path:
        p = urllib.parse.unquote(path)
        if p == "/" or p.endswith("/"):
            p += "index.html"
        elif posixpath.splitext(p)[1].lower() not in (".html", ".htm"):
            p += ".html"
        return self.safe(p)

    def safe(self, p: str) -> Path:
        p = posixpath.normpath("/" + p.lstrip("/"))
        dest = (self.out / p.lstrip("/")).resolve()
        if not str(dest).startswith(str(self.out.resolve())):
            raise ValueError(f"unsafe path {p}")
        return dest

    def local_path(self, url: str, ctype: str) -> str:
        sp = urllib.parse.urlsplit(url)
        path = urllib.parse.unquote(sp.path) or "/"
        if not self.is_self(url):
            path = f"/_ext/{sp.hostname}{path}"
        if path.endswith("/"):
            path += "index"
        stem, ext = posixpath.splitext(path)
        if sp.query:
            stem += "-" + hashlib.sha1(sp.query.encode()).hexdigest()[:8]
        if not ext:
            ext = mimetypes.guess_extension((ctype or "").split(";")[0].strip()) or ""
        return posixpath.normpath(stem + ext)

    def save(self, local: str, data: bytes):
        dest = self.safe(local)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)

    def asset(self, url: str) -> str | None:
        """Download an asset once; return the root-relative URL to use for it."""
        url = urllib.parse.urldefrag(url)[0]
        if url in self.assets:
            return self.assets[url]
        r = self.fetch.get(url)
        if r.status != 200:
            self.assets[url] = None
            self.report["failed_assets"][url] = r.status
            return None
        local = self.local_path(url, r.ctype)
        body = r.body
        if local.endswith((".webmanifest", "manifest.json")):
            body = self.rewrite_manifest(r, url)
        self.save(local, body)
        self.assets[url] = urllib.parse.quote(local, safe="/-_.~@+")
        return self.assets[url]

    def prefetch(self, urls):
        todo = [urllib.parse.urldefrag(u)[0] for u in set(urls)]
        todo = [u for u in todo if u not in self.assets and u.startswith(("http://", "https://"))]
        list(self.pool.map(self.fetch.get, todo))
        for u in todo:
            self.asset(u)

    def rewrite_manifest(self, r: Resp, url: str) -> bytes:
        try:
            data = json.loads(r.body)
        except ValueError:
            return r.body
        for icon in data.get("icons", []) if isinstance(data, dict) else []:
            if isinstance(icon, dict) and icon.get("src"):
                local = self.asset(urllib.parse.urljoin(url, icon["src"]))
                if local:
                    icon["src"] = local
        return json.dumps(data, indent=2).encode()

    # ---------- crawl ----------
    def crawl(self):
        queue, seen, pages, linked_files = ["/"], set(), {}, set()
        while queue and len(pages) < self.max_pages:
            path = queue.pop(0)
            if path in seen:
                continue
            seen.add(path)
            r = self.fetch.get(self.base + path)
            if r.status != 200:
                self.report["broken_links"][path] = r.status
                continue
            if not self.is_self(r.url):
                self.report["broken_links"][path] = f"redirects off-site to {r.url}"
                continue
            if not r.is_html:
                linked_files.add(self.base + path)
                continue
            pages[path] = r
            print(f"  page {path}", file=sys.stderr)
            for m in A_TAG.finditer(r.text):
                href = attr(parse_attrs(m.group(2)), "href")
                if not href or href.startswith(("#", "mailto:", "tel:", "javascript:")):
                    continue
                absu = urllib.parse.urljoin(r.url, href)
                sp = urllib.parse.urlsplit(absu)
                if sp.scheme not in ("http", "https") or not self.is_self(absu):
                    continue
                p = sp.path or "/"
                if p.startswith("/cdn-cgi/"):
                    continue
                if sp.query:
                    self.report["query_links"].append(f"{path} -> {p}?{sp.query}")
                if posixpath.splitext(p)[1].lower() in PAGE_EXT:
                    if p not in seen:
                        queue.append(p)
                else:
                    linked_files.add(urllib.parse.urlunsplit((sp.scheme, sp.netloc, p, sp.query, "")))
        if queue:
            print(f"  ! stopped at --max-pages {self.max_pages}", file=sys.stderr)
        return pages, linked_files

    # ---------- page processing ----------
    def inline_css(self, css: str, base_url: str, depth: int = 0) -> str:
        def imp(m):
            if depth > 5:
                return m.group(0)
            u = urllib.parse.urljoin(base_url, m.group(1))
            r = self.fetch.get(u)
            if r.status != 200:
                self.report["failed_assets"][u] = r.status
                return m.group(0)
            body = self.inline_css(r.text, r.url, depth + 1)
            media = m.group(2).strip()
            return f"@media {media}{{{body}}}" if media else body

        css = CSS_IMPORT.sub(imp, css)
        found = []
        for m in CSS_URL.finditer(css):
            u = next(g for g in m.group(1, 2, 3) if g is not None).strip()
            if u and not u.startswith(("data:", "#", "about:")):
                found.append(urllib.parse.urljoin(base_url, u))
        self.prefetch(found)
        failed = set()

        def url(m):
            u = next(g for g in m.group(1, 2, 3) if g is not None).strip()
            if not u or u.startswith(("data:", "#", "about:")):
                return m.group(0)
            absu = urllib.parse.urljoin(base_url, u)
            local = self.asset(absu)
            if not local:
                failed.add(absu)
            return f'url("{local or absu}")'

        css = CSS_URL.sub(url, css)
        if failed and depth == 0:
            css = self.restore_fonts(css, failed)
        return css.replace("</style", "<\\/style")

    def restore_fonts(self, css: str, failed: set) -> str:
        """@font-face files that no longer exist (e.g. a Laravel font cache that was
        cleared) are re-fetched from Google Fonts by family/weight/style."""
        wanted: dict[str, set] = {}

        def drop(m):
            block = m.group(0)
            if not any(f'"{f}"' in block for f in failed):
                return block
            fam = re.search(r"font-family:\s*['\"]?([^;'\"]+)", block)
            if not fam:
                return block
            w = re.search(r"font-weight:\s*([\d\s]+)", block)
            weight = (w.group(1).strip() if w else "400").replace(" ", "..")
            ital = "1" if re.search(r"font-style:\s*italic", block) else "0"
            wanted.setdefault(fam.group(1).strip(), set()).add((ital, weight))
            return ""

        stripped = FONT_FACE.sub(drop, css)
        if not wanted:
            return css
        fams = "&".join(
            "family=" + urllib.parse.quote_plus(f) + ":ital,wght@" + ";".join(f"{i},{w}" for i, w in sorted(v))
            for f, v in sorted(wanted.items())
        )
        r = self.fetch.get(f"https://fonts.googleapis.com/css2?{fams}&display=swap")
        if r.status != 200:
            return css
        self.report.setdefault("fonts_restored_from_google", sorted(set(self.report.get("fonts_restored_from_google", [])) | set(wanted)))
        for f in failed:
            self.report["failed_assets"].pop(f, None)
        return stripped + "\n" + self.inline_css(r.text, r.url, depth=1)

    def process(self, path: str, r: Resp) -> str:
        page_url = r.url
        text = r.text
        stripped_modules = False

        # Cloudflare email obfuscation -> plain mailto
        text = re.sub(
            r'href="/cdn-cgi/l/email-protection#([0-9a-fA-F]+)"',
            lambda m: f'href="mailto:{htmlmod.escape(decode_cf_email(m.group(1)))}"',
            text,
        )
        text = re.sub(
            r'<(span|a)\b[^>]*class="__cf_email__"[^>]*data-cfemail="([0-9a-fA-F]+)"[^>]*>.*?</\1>',
            lambda m: htmlmod.escape(decode_cf_email(m.group(2))),
            text,
            flags=re.S,
        )

        # POST forms can't work on a static host
        def form(m):
            a = parse_attrs(m.group(1))
            action = urllib.parse.urljoin(page_url, attr(a, "action") or "")
            # Forms posting to a third party (e.g. Mailchimp) keep working; ones posting to us can't.
            if (attr(a, "method") or "get").lower() == "post" and self.is_self(action):
                self.report["forms_removed"].append(f"{path} -> {attr(a, 'action')}")
                return CLOSED_FORM
            return m.group(0)

        text = FORM_EL.sub(form, text)
        text = META_TAG.sub(
            lambda m: "" if attr(parse_attrs(m.group(2)), "name") == "csrf-token" else m.group(0), text
        )

        # Stylesheets -> <style>; resource hints dropped
        css_urls = []
        for m in LINK_TAG.finditer(text):
            a = parse_attrs(m.group(2))
            if "stylesheet" in (attr(a, "rel") or "").lower().split() and attr(a, "href"):
                css_urls.append(urllib.parse.urljoin(page_url, attr(a, "href")))
        list(self.pool.map(self.fetch.get, css_urls))

        def link(m):
            a = parse_attrs(m.group(2))
            rel = (attr(a, "rel") or "").lower().split()
            href = attr(a, "href")
            if {"preload", "modulepreload", "prefetch", "preconnect", "dns-prefetch"} & set(rel):
                if "preload" in rel and attr(a, "as") in ("image", "font"):
                    return m.group(0)
                return ""
            if "stylesheet" in rel and href:
                u = urllib.parse.urljoin(page_url, href)
                cr = self.fetch.get(u)
                if cr.status != 200:
                    self.report["failed_assets"][u] = cr.status
                    return m.group(0)
                media = attr(a, "media")
                media_attr = f' media="{htmlmod.escape(media)}"' if media and media != "all" else ""
                return f"<style{media_attr}>{self.inline_css(cr.text, cr.url)}</style>"
            return m.group(0)

        # Existing <style> blocks first, so stylesheets inlined below aren't processed twice.
        text = STYLE_EL.sub(lambda m: m.group(1) + self.inline_css(m.group(2), page_url) + m.group(3), text)
        text = LINK_TAG.sub(link, text)

        def style_attr(m):
            raw = m.group(2) if m.group(2) is not None else m.group(3)
            val = htmlmod.unescape(raw)
            if "url(" not in val:
                return m.group(0)
            return f'{m.group(1)}"{htmlmod.escape(self.inline_css(val, page_url), quote=True)}"'

        text = STYLE_ATTR.sub(style_attr, text)

        # Scripts -> inline. Deferred/async classic scripts move to the end of <body>
        # so they still run after the DOM (and __NEXT_DATA__) exists.
        script_urls = []
        for m in SCRIPT_EL.finditer(text):
            src = attr(parse_attrs(m.group(1)), "src")
            if src:
                script_urls.append(urllib.parse.urljoin(page_url, src))
        list(self.pool.map(self.fetch.get, script_urls))

        module_unsafe = self.js_mode == "strip"
        if not module_unsafe:
            for m in SCRIPT_EL.finditer(text):
                a = parse_attrs(m.group(1))
                if (attr(a, "type") or "").lower() != "module":
                    continue
                src = attr(a, "src")
                code = self.fetch.get(urllib.parse.urljoin(page_url, src)).text if src else m.group(2)
                if MODULE_IMPORTS.search(code):
                    module_unsafe = True
                    break

        deferred = []

        def script(m):
            nonlocal stripped_modules
            a = parse_attrs(m.group(1))
            src = attr(a, "src")
            typ = (attr(a, "type") or "").lower()
            is_module = typ == "module"
            if is_module and module_unsafe:
                stripped_modules = True
                return ""
            if self.js_mode == "strip" and typ in ("", "text/javascript", "application/javascript", "module"):
                if not (typ == "" and not src and attr(a, "id") == "__NEXT_DATA__"):
                    self.report["scripts_removed"].append(f"{path}: {src or 'inline'}")
                    return ""
            if not src:
                return m.group(0)
            u = urllib.parse.urljoin(page_url, src)
            host = (urllib.parse.urlsplit(u).hostname or "").lower()
            if host in BLOCKED_SCRIPT_HOSTS or "/cdn-cgi/" in u:
                self.report["scripts_removed"].append(f"{path}: {u}")
                return ""
            sr = self.fetch.get(u)
            if sr.status != 200:
                self.report["failed_assets"][u] = sr.status
                self.report["scripts_removed"].append(f"{path}: {u} (HTTP {sr.status})")
                return ""
            keep = [(k, v) for k, v in a if k in ("type", "nomodule", "id") or k.startswith("data-")]
            tag = f"<script{build_attrs(keep)}>{js_inline(sr.text)}</script>"
            if not is_module and (attr(a, "defer") is not None or attr(a, "async") is not None):
                deferred.append(tag)
                return ""
            return tag

        text = SCRIPT_EL.sub(script, text)
        if deferred:
            idx = text.lower().rfind("</body")
            idx = idx if idx != -1 else len(text)
            text = text[:idx] + "\n".join(deferred) + "\n" + text[idx:]
        if stripped_modules:
            self.report["modules_stripped_pages"].append(path)

        # Absolute links to this site -> root-relative
        for h in sorted(self.hosts, key=len, reverse=True):
            for scheme in ("https:", "http:", ""):
                pre = f"{scheme}//{h}"
                text = re.sub(re.escape(pre) + r"(?=[\"'<\s])", "/", text)
                text = text.replace(pre + "/", "/")
                jpre = pre.replace("/", "\\/")
                text = re.sub(re.escape(jpre) + r'(?=")', "\\/", text)
                text = text.replace(jpre + "\\/", "\\/")

        # Assets: attribute-based + anything that looks like an asset URL (incl. JSON blobs)
        found: dict[str, str] = {}  # raw string as written -> absolute url
        for m in SRC_TAG.finditer(text):
            for k, v in parse_attrs(m.group(2)):
                if not v:
                    continue
                if k in ("src", "poster", "data-src", "href", "xlink:href"):
                    found[v] = urllib.parse.urljoin(page_url, v)
                elif k in ("srcset", "data-srcset"):
                    for s in split_srcset(v):
                        found[s] = urllib.parse.urljoin(page_url, s)
        for m in LINK_TAG.finditer(text):
            a = parse_attrs(m.group(2))
            rel = set((attr(a, "rel") or "").lower().split())
            if rel & {"icon", "apple-touch-icon", "mask-icon", "manifest", "image_src", "preload", "shortcut"}:
                if attr(a, "href"):
                    found[attr(a, "href")] = urllib.parse.urljoin(page_url, attr(a, "href"))
        for m in META_TAG.finditer(text):
            a = parse_attrs(m.group(2))
            key = (attr(a, "property") or attr(a, "name") or "").lower()
            if key in ("og:image", "og:image:secure_url", "twitter:image", "msapplication-tileimage"):
                if attr(a, "content"):
                    found[attr(a, "content")] = urllib.parse.urljoin(page_url, attr(a, "content"))
        plain = text.replace("\\/", "/").replace("&amp;", "&")
        for u in ABS_ASSET.findall(plain):
            found[u] = u
        for u in ROOT_ASSET.findall(plain):
            found[u] = urllib.parse.urljoin(page_url, u)

        found = {
            raw: u
            for raw, u in found.items()
            if u.startswith(("http://", "https://")) and not raw.startswith(("data:", "#", "/_ext/"))
        }
        self.prefetch(found.values())

        replacements = {}
        for raw, u in found.items():
            local = self.assets.get(urllib.parse.urldefrag(u)[0])
            if not local:
                continue
            sp = urllib.parse.urlsplit(u)
            same = self.is_self(u) and not sp.query \
                and urllib.parse.unquote(sp.path) == urllib.parse.unquote(local)
            if same:
                continue
            for variant in {raw, raw.replace("&", "&amp;")}:
                replacements[variant] = local
                replacements[variant.replace("/", "\\/")] = local.replace("/", "\\/")
        for raw in sorted(replacements, key=len, reverse=True):
            if len(raw) > 6:
                text = text.replace(raw, replacements[raw])

        # Social/canonical metadata must stay absolute
        def meta_abs(m):
            a = parse_attrs(m.group(2))
            key = (attr(a, "property") or attr(a, "name") or "").lower()
            c = attr(a, "content")
            if key.startswith(("og:", "twitter:")) and c and c.startswith("/") and not c.startswith("//"):
                a = [(k, f"https://{self.public}{v}" if k == "content" else v) for k, v in a]
                return f"<meta{build_attrs(a)}>"
            return m.group(0)

        def canon(m):
            a = parse_attrs(m.group(2))
            h = attr(a, "href")
            if "canonical" in (attr(a, "rel") or "").lower().split() and h and h.startswith("/") and not h.startswith("//"):
                a = [(k, f"https://{self.public}{v}" if k == "href" else v) for k, v in a]
                return f"<link{build_attrs(a)}>"
            return m.group(0)

        text = META_TAG.sub(meta_abs, text)
        text = LINK_TAG.sub(canon, text)

        text = text.replace("@@NORDEVCON_HOME@@", "https://nordevcon.com")
        if self.banner:
            text = BODY_OPEN.sub(lambda m: m.group(0) + self.banner_html(), text, count=1)
        return text

    def banner_html(self) -> str:
        return (
            '<div class="archive-banner" style="position:sticky;top:0;z-index:2147483647;'
            "background:#111827;color:#fff;font:600 14px/1.4 system-ui,sans-serif;"
            'padding:10px 16px;text-align:center">'
            f"This is an archive of Nor(DEV):Con {self.year} &mdash; thanks for visiting! "
            'The current conference is at <a href="https://nordevcon.com" '
            'style="color:inherit;text-decoration:underline">nordevcon.com</a>.</div>'
        )

    # ---------- verification ----------
    def verify(self):
        missing = {}
        for f in self.out.rglob("*.html"):
            rel = "/" + str(f.relative_to(self.out))
            body = f.read_text(errors="replace")
            refs = set()
            for m in re.finditer(r"""\s(?:href|src|poster)\s*=\s*["'](/(?!/)[^"'#?]*)""", body):
                refs.add(m.group(1))
            for m in re.finditer(r"""\ssrcset\s*=\s*["']([^"']+)""", body):
                refs.update(s for s in split_srcset(htmlmod.unescape(m.group(1))) if s.startswith("/") and not s.startswith("//"))
            for ref in refs:
                p = urllib.parse.unquote(ref.split("?")[0])
                cands = [p + "index.html"] if p.endswith("/") else [p, p + ".html", p + "/index.html"]
                if not any(self.safe(c).is_file() for c in cands):
                    missing.setdefault(ref, []).append(rel)
        self.report["missing_local_refs"] = {k: sorted(v)[:5] for k, v in sorted(missing.items())}

    # ---------- main ----------
    def run(self):
        print(f"Archiving {self.base} -> {self.out}", file=sys.stderr)
        if self.out.exists():
            shutil.rmtree(self.out)
        self.out.mkdir(parents=True)

        pages, linked_files = self.crawl()
        self.prefetch(linked_files)

        for extra in ROOT_EXTRAS:
            r = self.fetch.get(self.base + extra)
            if r.status == 200 and not r.is_html:
                self.asset(self.base + extra)

        for path, r in pages.items():
            html = self.process(path, r)
            dest = self.page_file(path)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(html, encoding="utf-8")
            self.report["pages"].append({"path": path, "file": str(dest.relative_to(self.out)), "bytes": len(html.encode())})

        r404 = self.fetch.get(f"{self.base}/__archive-404-probe-{int(time.time())}")
        if r404.status == 404 and r404.is_html and "/404" not in pages:
            (self.out / "404.html").write_text(self.process("/404", r404), encoding="utf-8")

        overrides = ROOT / "overrides" / str(self.year)
        if overrides.is_dir():
            shutil.copytree(overrides, self.out, dirs_exist_ok=True)
            print(f"  applied overrides from {overrides}", file=sys.stderr)

        self.verify()
        self.pool.shutdown()
        rep = ROOT / "reports" / f"{self.year}.json"
        rep.parent.mkdir(exist_ok=True)
        self.report["asset_count"] = sum(1 for v in self.assets.values() if v)
        self.report["total_bytes"] = sum(f.stat().st_size for f in self.out.rglob("*") if f.is_file())
        rep.write_text(json.dumps(self.report, indent=2) + "\n")

        r = self.report
        print(
            f"\nDone: {len(r['pages'])} pages, {r['asset_count']} assets, "
            f"{r['total_bytes'] / 1e6:.1f} MB -> {self.out}\n"
            f"  failed assets: {len(r['failed_assets'])}  broken links: {len(r['broken_links'])}  "
            f"forms removed: {len(r['forms_removed'])}  missing local refs: {len(r['missing_local_refs'])}\n"
            f"  report: {rep}",
            file=sys.stderr,
        )
        if r["modules_stripped_pages"]:
            print(
                f"  note: ES-module JS that imports other chunks was removed on "
                f"{len(r['modules_stripped_pages'])} page(s); pages are server-rendered and work without it.",
                file=sys.stderr,
            )


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("year", type=int, help="conference year; output goes to sites/<year>")
    ap.add_argument("--source", help="host to crawl (default <year>.nordevcon.com)")
    ap.add_argument("--public-host", help="host the archive will live at (default <year>.nordevcon.com)")
    ap.add_argument("--out", help="output directory (default sites/<year>)")
    ap.add_argument("--banner", action="store_true", help="inject an 'this is an archive' banner")
    ap.add_argument("--js", choices=["auto", "strip"], default="auto",
                    help="auto: inline all JS (drops ES-module JS that can't be inlined); strip: remove JS")
    ap.add_argument("--max-pages", type=int, default=1000)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--delay", type=float, default=0.05, help="seconds between requests per worker")
    Archiver(ap.parse_args()).run()


if __name__ == "__main__":
    main()
