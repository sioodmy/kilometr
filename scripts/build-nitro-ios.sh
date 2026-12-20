#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

mode="${1:?Podaj unsigned albo signed}"
output="${2:?Podaj katalog artefaktów}"
mkdir -p "$output"
output="$(cd "$output" && pwd)"
: "${IOS_VERSION:?Brak wersji iOS}"
: "${IOS_BUILD_NUMBER:?Brak numeru kompilacji iOS}"
[[ "$IOS_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$IOS_BUILD_NUMBER" =~ ^[1-9][0-9]{0,3}(\.[0-9]{1,2}){0,2}$ ]]
export EXPO_PUBLIC_KILOMETR_VERSION="$IOS_VERSION"

archive="${RUNNER_TEMP:?Brak RUNNER_TEMP}/kilometr-$mode.xcarchive"
project=KilometrNitro/ios/NitroUI.xcodeproj
args=(-project "$project" -scheme NitroUI -configuration Release -destination 'generic/platform=iOS'
  -archivePath "$archive" -resultBundlePath "$RUNNER_TEMP/kilometr-$mode.xcresult"
  "MARKETING_VERSION=$IOS_VERSION" "CURRENT_PROJECT_VERSION=$IOS_BUILD_NUMBER")

archive_app() {
  if ! xcodebuild "${args[@]}" "$@" archive > "$RUNNER_TEMP/kilometr-$mode.log" 2>&1; then
    tail -n 160 "$RUNNER_TEMP/kilometr-$mode.log"
    exit 1
  fi
}

if [[ "$mode" == unsigned ]]; then
  archive_app CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO
  bash scripts/package-ipa.sh "$archive" "$output"
  python3 scripts/check-ipa.py "$output/kilometr-unsigned.ipa" "$IOS_VERSION" "$IOS_BUILD_NUMBER" unsigned
  exit
fi

[[ "$mode" == signed ]]
for name in IOS_DISTRIBUTION_P12_BASE64 IOS_DISTRIBUTION_P12_PASSWORD IOS_APP_PROFILE_BASE64 IOS_WIDGET_PROFILE_BASE64 IOS_TEAM_ID; do
  if [[ -z "${!name:-}" ]]; then echo "Brak zmiennej $name do podpisu App Store." >&2; exit 1; fi
done
[[ "$IOS_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]

work="$(mktemp -d "$RUNNER_TEMP/ios-signing.XXXXXX")"
keychain="$work/release.keychain-db"
profiles_dir="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
mkdir -p "$profiles_dir"
installed=()
cleanup() {
  for profile in "${installed[@]}"; do rm -f "$profile"; done
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

keychain_password="$(openssl rand -hex 24)"
printf '%s' "$IOS_DISTRIBUTION_P12_BASE64" | base64 -D > "$work/distribution.p12"
security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 7200 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security import "$work/distribution.p12" -k "$keychain" -P "$IOS_DISTRIBUTION_P12_PASSWORD" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple: -s -k "$keychain_password" "$keychain" >/dev/null
security list-keychains -d user -s "$keychain"
rm "$work/distribution.p12"

install_profile() {
  local secret="$1" bundle="$2" file="$work/$2.mobileprovision" plist="$work/$2.plist" uuid profile_file
  printf '%s' "${!secret}" | base64 -D > "$file"
  security cms -D -i "$file" > "$plist"
  uuid="$(python3 - "$plist" "$bundle" "$IOS_TEAM_ID" <<'PY'
import datetime
import plistlib
import sys

path, bundle, team = sys.argv[1:]
with open(path, "rb") as file:
    profile = plistlib.load(file)
entitlements = profile["Entitlements"]
assert team in profile["TeamIdentifier"], f"Profil {bundle} jest z innego Apple Team"
assert entitlements["application-identifier"].split(".", 1)[1] == bundle
assert "group.app.kilometr.widgets" in entitlements["com.apple.security.application-groups"]
assert not entitlements.get("get-task-allow") and not profile.get("ProvisionedDevices")
assert not profile.get("ProvisionsAllDevices"), f"Profil {bundle} nie jest profilem App Store"
assert profile["ExpirationDate"] > datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
print(profile["UUID"])
PY
)"
  [[ "$uuid" =~ ^[A-Fa-f0-9-]{36}$ ]]
  profile_file="$profiles_dir/$uuid.mobileprovision"
  cp "$file" "$profile_file"
  installed+=("$profile_file")
  profile_uuid="$uuid"
}

install_profile IOS_APP_PROFILE_BASE64 app.kilometr
app_profile="$profile_uuid"
install_profile IOS_WIDGET_PROFILE_BASE64 app.kilometr.liveactivity
widget_profile="$profile_uuid"
unset IOS_DISTRIBUTION_P12_BASE64 IOS_DISTRIBUTION_P12_PASSWORD IOS_APP_PROFILE_BASE64 IOS_WIDGET_PROFILE_BASE64

archive_app CODE_SIGN_STYLE=Manual "DEVELOPMENT_TEAM=$IOS_TEAM_ID" "CODE_SIGN_IDENTITY=Apple Distribution" \
  "KILOMETR_APP_PROFILE=$app_profile" "KILOMETR_WIDGET_PROFILE=$widget_profile"

python3 - "$work/export.plist" "$IOS_TEAM_ID" "$app_profile" "$widget_profile" <<'PY'
import plistlib
import sys

path, team, app, widget = sys.argv[1:]
with open(path, "wb") as file:
    plistlib.dump({
        "method": "app-store-connect", "destination": "export", "teamID": team,
        "signingStyle": "manual", "signingCertificate": "Apple Distribution",
        "manageAppVersionAndBuildNumber": False,
        "provisioningProfiles": {"app.kilometr": app, "app.kilometr.liveactivity": widget},
    }, file)
PY
xcodebuild -exportArchive -archivePath "$archive" -exportPath "$work/export" -exportOptionsPlist "$work/export.plist"
ipas=("$work"/export/*.ipa)
test "${#ipas[@]}" = 1
cp "${ipas[0]}" "$output/kilometr-app-store.ipa"
ditto -x -k "$output/kilometr-app-store.ipa" "$work/signed"
codesign --verify --deep --strict "$work"/signed/Payload/*.app
python3 scripts/check-ipa.py "$output/kilometr-app-store.ipa" "$IOS_VERSION" "$IOS_BUILD_NUMBER" signed
(cd "$output" && shasum -a 256 kilometr-app-store.ipa > kilometr-app-store.ipa.sha256)
