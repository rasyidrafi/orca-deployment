#!/usr/bin/env python3
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit

UPSTREAM = 'http://100.113.177.81:6768'
# Versioned imports bypass immutable JS caches. Unknown builds use stock Orca.
PATCHES = {
    # The web client's "local" execution host is the paired server, never
    # the browser OS. Keep the routing ID and explicit host names intact.
    '/assets/client-CbSR-CuJ.js': [
        (b'function yi(e=null){let t=e??vi();return t===`darwin`?`Local Mac`:t===`win32`?`Local Windows`:t===`linux`?`Local Linux`:`This computer`}',
         b'function yi(){return `Paired server`}'),
        # Shared picker rows only. Leave the registry and host lookup intact.
        (b'function aNt(e){return e.filter(e=>!iNt(e))}',
         b'function aNt(e){let paired=e.some(h=>h.id?.startsWith("runtime:")&&!iNt(h));'
         b'return e.filter(h=>!iNt(h)&&!(paired&&h.id==="local"))}'),
    ],
    '/assets/use-new-bot-generate-face-CBKDvjZa.js': [
        # New Bot uses the local ID for import. Give it the paired name
        # and show just the selected alias when both IDs are available.
        (b'hostId:F,label:A(t[0],e.t),platform:l()',
         b'hostId:F,label:r[0]?.label??A(t[0],e.t),platform:l()'),
        (b'kt(d,{readyAtOpen:g,otherAccountOf:n.otherAccountOf',
         b'kt(d.filter(h=>h.hostId===u.hostId||!(h.hostId===F||h.environmentId&&h.environmentId===w[0]?.id)),{readyAtOpen:g,otherAccountOf:n.otherAccountOf'),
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
