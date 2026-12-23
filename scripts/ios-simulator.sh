#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "$*" >&2
  exit 1
}

app=""
case "${1:-}" in
  -h|--help)
    echo 'Użycie: scripts/ios-simulator.sh [--app /ścieżka/NitroUI.app]'
    echo 'KILOMETR_SIM_UDID wybiera konkretny symulator. DEVELOPER_DIR wybiera Xcode.'
    exit 0
    ;;
  --app)
    [[ $# == 2 ]] || fail 'Podaj ścieżkę do .app zbudowanego dla iOS Simulator.'
    [[ "$2" != *.ipa ]] || fail 'IPA Kilometra jest dla fizycznego urządzenia. Podaj .app zbudowane dla iOS Simulator.'
    [[ "$2" == *.app && -f "$2/Info.plist" ]] || fail 'Nie znaleziono pakietu aplikacji .app.'
    app="$(cd "$2" && pwd)"
    ;;
  '') ;;
  *) fail 'Nieznana opcja. Użyj --help.' ;;
esac

[[ "$(uname -s)" == Darwin ]] || fail 'iOS Simulator wymaga macOS.'
[[ "$(uname -m)" == arm64 ]] || fail 'Kilometr wymaga Xcode 27 i Apple Silicon. Na Apple Silicon uruchom terminal bez Rosetty.'

cd "$(dirname "$0")/.."
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
[[ -x "$DEVELOPER_DIR/usr/bin/xcodebuild" ]] || fail 'Zainstaluj pełne Xcode 27 lub nowsze. Przy innej lokalizacji ustaw DEVELOPER_DIR.'
xcode_version="$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$DEVELOPER_DIR/../Info.plist")"
(( ${xcode_version%%.*} >= 27 )) || fail "Potrzebne jest Xcode 27 lub nowsze. Znaleziono $xcode_version."
if ! xcodebuild -checkFirstLaunchStatus; then
  sudo env "DEVELOPER_DIR=$DEVELOPER_DIR" xcodebuild -runFirstLaunch
fi

work="$PWD/.ios-simulator"
mkdir -p "$work"
logs="$(mktemp -d "$work/logi.XXXXXX")"
echo "Logi: $logs"

if [[ -z "$app" ]]; then
  export PATH="$HOME/.cargo/bin:/opt/homebrew/opt/node@22/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:$PATH"
  if ! command -v npm >/dev/null || ! node -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (!(major === 22 && minor >= 13 || major === 24 && minor >= 3 || major >= 25)) process.exit(1);
  ' || ! command -v rustup >/dev/null; then
    if ! command -v brew >/dev/null; then
      installer="$(mktemp)"
      curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh -o "$installer"
      /bin/bash "$installer"
      rm -f "$installer"
    fi
    eval "$(brew shellenv)"
    brew install node@22 rustup
    node_prefix="$(brew --prefix node@22)"
    rustup_prefix="$(brew --prefix rustup)"
    export PATH="$node_prefix/bin:$rustup_prefix/bin:$PATH"
  fi

  if ! command -v bun >/dev/null || [[ "$(bun --version)" != 1.4.2 ]]; then
    npm install --prefix "$work/tools" --no-audit --no-fund bun@1.4.2
    export PATH="$work/tools/node_modules/.bin:$PATH"
  fi
  export RUSTUP_TOOLCHAIN=stable
  if ! rustup run stable cargo --version >/dev/null 2>&1; then
    rustup toolchain install stable --profile minimal
  fi
fi

simctl() { xcrun simctl "$@"; }

if ! xcrun --sdk iphonesimulator --show-sdk-path >/dev/null 2>&1 ||
   ! simctl list runtimes available | /usr/bin/grep 'com.apple.CoreSimulator.SimRuntime.iOS-' >/dev/null; then
  xcodebuild -downloadPlatform iOS
fi

device="${KILOMETR_SIM_UDID:-}"
if [[ -z "$device" ]]; then
  device="$(simctl list devices -j available | /usr/bin/python3 -c '
import json, sys
devices = [d for runtime, entries in json.load(sys.stdin)["devices"].items()
           if ".iOS-" in runtime for d in entries
           if d["deviceTypeIdentifier"].split(".")[-1].startswith("iPhone-")]
if devices:
    print(next((d for d in devices if d["state"] == "Booted"), devices[-1])["udid"])
')"
  if [[ -z "$device" ]]; then
    runtime_and_type="$(simctl list runtimes -j available | /usr/bin/python3 -c '
import json, sys
runtimes = [r for r in json.load(sys.stdin)["runtimes"] if ".iOS-" in r["identifier"]]
for runtime in sorted(runtimes, key=lambda r: tuple(map(int, r["version"].split("."))), reverse=True):
    types = [d["identifier"] for d in runtime.get("supportedDeviceTypes", [])
             if d["identifier"].split(".")[-1].startswith("iPhone-")]
    if types:
        print(runtime["identifier"], types[0])
        break
')"
    [[ -n "$runtime_and_type" ]] || fail 'Brak dostępnego modelu iPhone w zainstalowanych środowiskach iOS.'
    read -r runtime type <<< "$runtime_and_type"
    device="$(simctl create 'Kilometr' "$type" "$runtime")"
  fi
fi

[[ "$device" =~ ^[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}$ ]] ||
  fail 'KILOMETR_SIM_UDID musi być identyfikatorem UDID symulatora.'
simctl bootstatus "$device" -b

if [[ -z "$app" ]]; then
  dependency_stamp="$work/npm-inputs"
  dependency_hash="$(shasum -a 256 package-lock.json patches/*.patch scripts/bundle-maplibre.mjs)"
  if [[ ! -x node_modules/.bin/tsx || ! -f src/map/maplibreAssets.generated.ts ]] ||
     [[ ! -f "$dependency_stamp" || "$(< "$dependency_stamp")" != "$dependency_hash" ]]; then
    npm ci 2>&1 | tee "$logs/build.log"
    printf '%s\n' "$dependency_hash" > "$dependency_stamp"
  fi
  (cd KilometrNitro && bun install --frozen-lockfile) 2>&1 | tee -a "$logs/build.log"
  xcodebuild -project KilometrNitro/ios/NitroUI.xcodeproj -scheme NitroUI \
    -configuration Release -destination "platform=iOS Simulator,id=$device" \
    -derivedDataPath "$work/build" build 2>&1 | tee -a "$logs/build.log"
  app="$work/build/Build/Products/Release-iphonesimulator/NitroUI.app"
fi

plist="$app/Info.plist"
[[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleSupportedPlatforms:0' "$plist")" == iPhoneSimulator ]] ||
  fail 'Pakiet .app musi być zbudowany dla iOS Simulator.'
bundle_id="$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$plist")"
process_name="$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$plist")"
simctl install "$device" "$app"
open -a "$DEVELOPER_DIR/../Applications/DeviceHub.app" "devices://device/open?id=$device"
xcrun simctl spawn "$device" log stream --style compact --level debug \
  --predicate "process == \"$process_name\" OR process == \"KilometrWidgets\"" > "$logs/system.log" 2>&1 &
log_pid=$!
trap 'kill "$log_pid" 2>/dev/null || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
simctl launch --terminate-running-process --console-pty "$device" "$bundle_id" 2>&1 | tee "$logs/app.log"
