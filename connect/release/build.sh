#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
version=1.1.0
orca=1.4.310
tunnel=2026.12.0
out="$PWD/../../dist/connect-release"
mkdir -p "$out"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fetch() {
  local name=$1 url=$2 hash=$3
  if [[ -f ${CACHE_DIR:-$work}/$name ]]; then
    cp "${CACHE_DIR:-$work}/$name" "$work/$name"
  else
    curl -fLsS --retry 3 "$url" -o "$work/$name"
  fi
  echo "$hash  $work/$name" | sha256sum -c -
}
fetch cloudflared-LICENSE "https://raw.githubusercontent.com/cloudflare/cloudflared/$tunnel/LICENSE" 58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd
for arch in amd64 arm64; do
  case $arch in
    amd64)
      target=x64
      serverHash=3625836afe41d7b28acff6ef5610261963e7de4613a8aeec3dba2ed6f87668ff
      tunnelHash=55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef ;;
    arm64)
      target=arm64
      serverHash=3c4db457d32681cdebe6f675fc7b1e1f1e85ae5b5604d817b212c9fab49fac48
      tunnelHash=113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373 ;;
  esac
  server=orca-server-linux-$target.tar.gz
  cloud=cloudflared-linux-$arch
  fetch "$server" "https://github.com/stablyai/orca/releases/download/v$orca/$server" "$serverHash"
  fetch "$cloud" "https://github.com/cloudflare/cloudflared/releases/download/$tunnel/$cloud" "$tunnelHash"
  dir="$work/$arch"
  mkdir -p "$dir/server"
  tar xzf "$work/$server" --strip-components=1 -C "$dir/server"
  (cd "$dir" && ln -s server/runtimes/*/bin/node node && test -x node)
  install -m755 "$work/$cloud" "$dir/cloudflared"
  cp "$work/cloudflared-LICENSE" ../agent/{cli,server,peers,registry}.mjs ../agent/pair-input.cjs "$dir/"
  install -m755 orca-connect "$dir/orca-connect"
  echo "$version" > "$dir/VERSION"
  tar --sort=name --owner=0 --group=0 --mtime=@0 -C "$dir" -cf - . | gzip -1n > "$out/orca-connect-linux-$arch.tar.gz"
done
cd "$out"
sha256sum orca-connect-linux-{amd64,arm64}.tar.gz > SHA256SUMS
sed -e "s/@VERSION@/$version/g" -e "s/@AMD64@/$(awk 'NR==1 {print $1}' SHA256SUMS)/" \
  -e "s/@ARM64@/$(awk 'NR==2 {print $1}' SHA256SUMS)/" ../../connect/release/install.sh > install.sh
sha256sum install.sh >> SHA256SUMS
