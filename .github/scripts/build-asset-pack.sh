#!/usr/bin/env bash
# Builds the optional voice and sticker pack that the npm package no longer carries:
# one tar.gz of public/audio and public/stickers (extract it into ~/.cuelo/asset-pack, see
# docs/asset-pack.md) and its sha256 file. Usage: build-asset-pack.sh <version> <out-dir>
set -euo pipefail

version="${1:?usage: build-asset-pack.sh <version> <out-dir>}"
out="${2:?usage: build-asset-pack.sh <version> <out-dir>}"
name="cuelo-assets-v${version}.tar.gz"

for dir in public/audio public/stickers; do
  if [ ! -d "$dir" ]; then
    echo "::error::$dir is missing; the asset pack cannot be built" >&2
    exit 1
  fi
done
if [ ! -f public/audio/completion/voices.json ]; then
  echo "::error::public/audio/completion/voices.json is missing" >&2
  exit 1
fi
# The server refuses symlinks that leave the pack directory; do not ship any.
links="$(find public/audio public/stickers -type l)"
if [ -n "$links" ]; then
  echo "::error::symlinks are not allowed in the asset pack:" >&2
  echo "$links" >&2
  exit 1
fi

mkdir -p "$out"
# Fixed order, owner and time so the same files give the same archive.
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime='2000-01-01 00:00:00 UTC' \
  -C public -cf - audio stickers | gzip -n -9 > "$out/$name"
(cd "$out" && sha256sum "$name" > "$name.sha256")
count="$(tar -tzf "$out/$name" | grep -cv '/$')"
echo "$name: $count files, $(stat -c %s "$out/$name") bytes"
cat "$out/$name.sha256"
