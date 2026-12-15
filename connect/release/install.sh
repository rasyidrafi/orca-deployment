#!/usr/bin/env bash
# Release template. build.sh pins the release tag and archive digests.
set -euo pipefail
(
umask 077
if (( $# > 1 )) || [[ $# == 1 && $1 != --auto-approve ]]; then
  echo 'Usage: install.sh [--auto-approve]' >&2
  exit 1
fi
version=@VERSION@
case "$(uname -sm)" in
  'Linux x86_64') arch=amd64; hash=@AMD64@ ;;
  'Linux aarch64'|'Linux arm64') arch=arm64; hash=@ARM64@ ;;
  *) echo 'Requires Linux x86_64 or ARM64 with glibc and systemd.' >&2; exit 1 ;;
esac
base="$HOME/.local/share/orca-connect"
bin="$HOME/.local/bin"
mkdir -p "$base/versions" "$bin"
if [[ -e $bin/orca-connect || -L $bin/orca-connect ]]; then
  [[ $(readlink "$bin/orca-connect" || true) == "$base/current/orca-connect" ]] || {
    echo "Existing $bin/orca-connect found. Leaving this installation unchanged." >&2; exit 1; }
fi
tmp=$(mktemp -d "$base/.install.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
asset=orca-connect-linux-$arch.tar.gz
url="https://github.com/rasyidrafi/orca-deployment/releases/download/v$version/$asset"
echo "Installing Orca Connect $version for Linux $arch"
if [[ -n ${ORCA_CONNECT_ARCHIVE:-} ]]; then
  cp "$ORCA_CONNECT_ARCHIVE" "$tmp/$asset"
else
  curl -fLsS --retry 3 "$url" -o "$tmp/$asset"
fi
echo "$hash  $tmp/$asset" | sha256sum -c -
mkdir "$tmp/app"
tar xzf "$tmp/$asset" -C "$tmp/app" --no-same-owner
"$tmp/app/node" -e "require('node:sqlite')"
"$tmp/app/server/bin/orca-ide" --help >/dev/null
"$tmp/app/cloudflared" --version
if [[ ! -d $base/versions/$version ]]; then
  mv -T "$tmp/app" "$base/versions/$version"
fi
ln -s "versions/$version" "$tmp/current"
mv -Tf "$tmp/current" "$base/current"
ln -sfn "$base/current/orca-connect" "$bin/orca-connect"
for name in orca-ide orca; do
  if [[ ! -e $bin/$name && ! -L $bin/$name ]] && ! command -v "$name" >/dev/null; then
    ln -s "$base/current/server/bin/orca-ide" "$bin/$name"
  fi
done
if [[ ${1:-} == --auto-approve ]]; then
  "$bin/orca-connect" --auto-approve
else
  echo 'Installed. Run ~/.local/bin/orca-connect to sign in and start the server.'
fi
case ":$PATH:" in *":$bin:"*) ;; *) echo 'For short commands add ~/.local/bin to PATH with export PATH="$HOME/.local/bin:$PATH"' ;; esac
)
