#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [ "$(uname -s)" = Darwin ]; then
  bun scripts/ios-release-assets.ts
  bash ../scripts/build-rust-ios.sh
  bash ../scripts/prepare-ort-ios.sh
  mkdir -p Modules/RaptorRuntime/Artifacts
  ln -sfn "$(cd ../modules/kilometr-raptor/ios/build && pwd)/KilometrRust.xcframework" \
    Modules/RaptorRuntime/Artifacts/KilometrRust.xcframework
fi

bun scripts/rail-icons.ts
bun scripts/patch-navigation.ts
bun run nitro-ui prepare

if [ "$(uname -s)" = Darwin ]; then
  # Domyślne minimum generatora musi uwzględniać pakiet TripRuntime.
  manifest=.nitro/app/Package.swift
  sed -i '' 's/\.iOS(\.v16)/.iOS("16.4")/' "$manifest"
  grep -Fq 'platforms: [.iOS("16.4")],' "$manifest"
fi
