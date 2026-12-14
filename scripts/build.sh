#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
"$root/scripts/update.sh"
# Upstream resolves its build identity with git rev-parse HEAD.
GIT_DIR=$(git -C "$root/orca" rev-parse --absolute-git-dir) GIT_WORK_TREE="$root/.build/orca" \
  pnpm --dir "$root/.build/orca" run build:web
stage=$(mktemp -d "$root/.dist.XXXXXX")
backup=""
cleanup() {
  if [[ -n "$backup" && -d "$backup" && ! -e "$root/dist" ]]; then mv -- "$backup" "$root/dist"; fi
  [[ -z "$stage" ]] || rm -rf -- "$stage"
}
trap cleanup EXIT
cp -a "$root/.build/orca/out/web/." "$stage/"
test -s "$stage/web-index.html"
cp -- "$root/.build/orca/LICENSE" "$stage/LICENSE.txt"
cp -- "$root/pages/"{404.html,_headers,_redirects} "$stage/"
mkdir -p "$stage/pwa"
cp -a "$root/proxy/pwa/." "$stage/pwa/"
cp -a "$root/web" "$stage/connect"
python3 - "$stage/web-index.html" <<'PY'
from pathlib import Path
import sys
from hashlib import sha256
import re
path = Path(sys.argv[1])
html = path.read_text()
pattern = r'<script type="module" crossorigin src="([^"]+)"></script>'
html, count = re.subn(pattern, r'<script defer src="/connect/connect.js" data-boot="\1"></script>', html)
if count != 1:
    raise SystemExit('Expected exactly one web entry script')
head = '''<link rel="stylesheet" href="/connect/connect.css">
    <link rel="manifest" href="/pwa/manifest.webmanifest">
    <meta name="theme-color" media="(prefers-color-scheme: light)" content="#f5f5f5">
    <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#2a2a2a">
    <link rel="apple-touch-icon" href="/pwa/icon-192.png">
    <link rel="stylesheet" href="/pwa/overlay.css?v=4">
  </head>'''
if html.count('</head>') != 1:
    raise SystemExit('Expected exactly one closing head tag')
html = html.replace('</head>', head)
for asset in ('connect.js', 'connect.css'):
    version = sha256((path.parent / 'connect' / asset).read_bytes()).hexdigest()[:12]
    html = html.replace('/connect/' + asset, '/connect/' + asset + '?v=' + version)
path.write_text(html)
PY
cp -- "$stage/web-index.html" "$stage/index.html"
for file in manifest.webmanifest overlay.css icon-192.png icon-512.png; do test -s "$stage/pwa/$file"; done
if [[ -e "$root/dist" ]]; then
  backup=$(mktemp -d "$root/.dist-backup.XXXXXX")
  rmdir -- "$backup"
  mv -- "$root/dist" "$backup"
fi
mv -- "$stage" "$root/dist"
stage=""
if [[ -n "$backup" ]]; then rm -rf -- "$backup"; backup=""; fi
printf 'Built %s\n' "$root/dist"
