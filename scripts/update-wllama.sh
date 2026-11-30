#!/bin/bash
# ビルドした wllama（esm/index.js と esm/wasm/wllama.wasm）を拡張に取り込む。引数: wllama のリポジトリのパス
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WLLAMA="${1:?usage: update-wllama.sh <wllama repo>}"
DEST="$ROOT/chrome-extension/vendor/wllama"

mkdir -p "$DEST/wasm"
cp "$WLLAMA/esm/index.js" "$DEST/index.js"
cp "$WLLAMA/esm/wasm/wllama.wasm" "$DEST/wasm/wllama.wasm"
cp "$WLLAMA/LICENCE" "$DEST/LICENSE"
echo "llama.cpp: $(git -C "$WLLAMA/llama.cpp" log -1 --format='%h %ad' --date=short)" > "$DEST/VERSION"
echo "wllama: $(git -C "$WLLAMA" log -1 --format='%h %ad' --date=short)" >> "$DEST/VERSION"
# ビルドし直して照合できるよう、ビルドに使った emsdk と成果物のハッシュも残す
echo "emsdk: $(sed -n 's/^export EMSDK_IMAGE_TAG="\([0-9.]*\)"$/\1/p' "$WLLAMA/scripts/build_wasm.sh") ($(uname -m))" >> "$DEST/VERSION"
(cd "$DEST" && shasum -a 256 index.js wasm/wllama.wasm) >> "$DEST/VERSION"
cat "$DEST/VERSION"
