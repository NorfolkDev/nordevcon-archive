#!/usr/bin/env python3
"""Preview an archive locally the way Cloudflare Pages serves it.

    python3 serve.py 2026            # http://localhost:8026
"""
import functools
import http.server
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


class Handler(http.server.SimpleHTTPRequestHandler):
    def send_head(self):
        path = self.translate_path(self.path)
        if not os.path.exists(path) and os.path.exists(path + ".html"):
            self.path = self.path.split("?")[0].split("#")[0] + ".html"
        elif not os.path.exists(path) and os.path.exists(os.path.join(self.directory, "404.html")):
            self.path = "/404.html"
        return super().send_head()


def main():
    year = sys.argv[1] if len(sys.argv) > 1 else "2026"
    port = int(sys.argv[2]) if len(sys.argv) > 2 else 8000 + int(year) % 1000
    site = ROOT / "sites" / year
    if not site.is_dir():
        sys.exit(f"no archive at {site}; run: python3 archive.py {year}")
    handler = functools.partial(Handler, directory=str(site))
    print(f"Serving {site} at http://localhost:{port}")
    http.server.ThreadingHTTPServer(("127.0.0.1", port), handler).serve_forever()


if __name__ == "__main__":
    main()
