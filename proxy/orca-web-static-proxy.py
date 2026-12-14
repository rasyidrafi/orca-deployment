#!/usr/bin/env python3
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit

UPSTREAM = 'http://100.113.177.81:6768'
# Versioned imports bypass immutable JS caches. Unknown builds use stock Orca.
LAUNCH_GATE = b'children:[d?(0,$.jsxs)($.Fragment,{children:[(0,$.jsx)(xi,{...T.default,id:T.default.targetSectionId'
PATCHES = {
    '/assets/settings-interface-secondary-section-renderers-DPKaQPKv.js': [
        (LAUNCH_GATE, LAUNCH_GATE.replace(b'[d?', b'[1?')),
    ],
    '/assets/launch-ai-vault-session-and-reveal-DMIYTAdL.js': [
        # Browser history has no desktop-local host. Keep runtime and SSH hosts.
        (b'r({id:Qe,label:l(Qe)}),i?.kind===`ssh`', b'i?.kind===`ssh`'),
        (b'defaultExecutionHostScope:r??(t!==null&&e===null?`all`:`local`)',
         b'defaultExecutionHostScope:r??`all`'),
    ],
}
IMPORTS = {path: path + '?orca-web=2' for path in PATCHES}
IMPORT_MAP = ('<script type="importmap">' + json.dumps({'imports': IMPORTS}) + '</script>').encode()
PWA = Path(__file__).resolve().parent / 'pwa'
FILES = {
    '/pwa/manifest.webmanifest': 'application/manifest+json',
    '/pwa/overlay.css': 'text/css',
    '/pwa/icon-192.png': 'image/png',
    '/pwa/icon-512.png': 'image/png',
}
HEAD = b'''<link rel="manifest" href="/pwa/manifest.webmanifest">
    <meta name="theme-color" media="(prefers-color-scheme: light)" content="#f5f5f5">
    <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#2a2a2a">
    <link rel="apple-touch-icon" href="/pwa/icon-192.png">
    <link rel="stylesheet" href="/pwa/overlay.css?v=4">
  </head>'''

class Handler(BaseHTTPRequestHandler):
    def send_bytes(self, data, mime, csp=None):
        self.send_response(200)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if csp:
            self.send_header('Content-Security-Policy', csp)
        self.end_headers()
        if self.command == 'GET':
            self.wfile.write(data)

    def do_HEAD(self):
        self.serve_static()

    def do_GET(self):
        self.serve_static()

    def serve_static(self):
        if self.headers.get('X-Forwarded-Proto', '').lower() == 'http':
            self.send_response(301)
            self.send_header('Location', 'https://orca.nerrix.dpdns.org' + self.path)
            self.end_headers()
            return
        path = urlsplit(self.path).path
        page = path in ('/', '/web', '/web/', '/web-index.html')
        if self.headers.get('Upgrade'):
            self.send_error(404)
            return
        if path in FILES:
            self.send_bytes((PWA / Path(path).name).read_bytes(), FILES[path])
            return
        if not page and not path.startswith(('/assets/', '/cmaps/', '/standard_fonts/', '/wasm/')):
            self.send_error(404)
            return
        try:
            patch = self.path == IMPORTS.get(path)
            method = 'GET' if page or patch else self.command
            with urlopen(Request(UPSTREAM + self.path, method=method), timeout=10) as response:
                if patch:
                    data = response.read()
                    edits = PATCHES[path]
                    if all(data.count(old) == 1 for old, _ in edits):
                        for old, new in edits:
                            data = data.replace(old, new)
                    else:
                        self.log_error('Skipping unmatched Orca patch for %s', path)
                    self.send_bytes(data, 'text/javascript; charset=utf-8')
                    return
                if page and response.headers.get_content_type() == 'text/html':
                    html = response.read().replace(b'</head>', HEAD, 1)
                    html = html.replace(b'<head>', b'<head>' + IMPORT_MAP, 1)
                    self.send_bytes(html, response.headers['Content-Type'],
                                    response.headers.get('Content-Security-Policy'))
                    return
                self.send_response(response.status)
                for name in ('Content-Type', 'Content-Length', 'Cache-Control', 'ETag', 'Last-Modified', 'Content-Security-Policy', 'X-Content-Type-Options'):
                    if value := response.headers.get(name):
                        self.send_header(name, value)
                self.end_headers()
                if self.command == 'GET':
                    while chunk := response.read(65536):
                        self.wfile.write(chunk)
        except (HTTPError, URLError, TimeoutError):
            self.send_error(502)

ThreadingHTTPServer(('127.0.0.1', 6768), Handler).serve_forever()
