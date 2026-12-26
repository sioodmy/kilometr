#!/usr/bin/env bash
set -euo pipefail

ORT_VERSION="1.22.0"
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$ROOT_DIR/KilometrNitro/Modules/WilgaTts/Artifacts"
TARGET_XC="$OUT_DIR/onnxruntime.xcframework"
STAMP="$OUT_DIR/.ort-version"

if [ -d "$TARGET_XC" ] && [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$ORT_VERSION-module1" ]; then
  exit 0
fi

mkdir -p "$OUT_DIR"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

URL="https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/${ORT_VERSION}/microsoft.ml.onnxruntime.${ORT_VERSION}.nupkg"
curl -fsSL --retry 3 "$URL" -o "$TMP_DIR/ort.nupkg"
unzip -p "$TMP_DIR/ort.nupkg" runtimes/ios/native/onnxruntime.xcframework.zip > "$TMP_DIR/ort.zip"
unzip -q "$TMP_DIR/ort.zip" -d "$TMP_DIR"
for slice in ios-arm64 ios-arm64_x86_64-simulator; do
  modules="$TMP_DIR/onnxruntime.xcframework/$slice/onnxruntime.framework/Modules"
  mkdir -p "$modules"
  cat > "$modules/module.modulemap" <<'MODULE'
framework module onnxruntime {
  header "onnxruntime_c_api.h"
  header "coreml_provider_factory.h"
  export *
}
MODULE
done
rm -rf "$TARGET_XC"
mv "$TMP_DIR/onnxruntime.xcframework" "$TARGET_XC"
printf '%s' "$ORT_VERSION-module1" > "$STAMP"
