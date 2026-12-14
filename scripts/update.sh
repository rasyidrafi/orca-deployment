#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"
git submodule update --init --checkout --depth 1 -- orca
mkdir -p .build
stage=$(mktemp -d "$root/.build/source.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
git -C orca archive HEAD | tar -x -C "$stage"
# Don't let git apply discover the outer repo and silently skip every file.
for patch in "$root"/patches/*.patch; do
  GIT_CEILING_DIRECTORIES="$root/.build" git -C "$stage" apply --no-index -- "$patch"
done
# Reuse a local install when possible. Clean CI builds don't need rsync.
if [[ -d .build/orca ]] && command -v rsync >/dev/null; then
  rsync -a --delete --exclude=node_modules/ "$stage/" .build/orca/
else
  rm -rf .build/orca
  mv "$stage" .build/orca
fi
pnpm --dir .build/orca install --frozen-lockfile --ignore-scripts
