#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

format="${1:?Podaj apk albo aab}"
arch="${2:?Podaj arm64-v8a, x86_64 albo all}"
output="${3:?Podaj katalog artefaktów}"
mkdir -p "$output"
output="$(cd "$output" && pwd)"

case "$arch" in
  arm64-v8a|x86_64) abis="$arch" ;;
  all) abis=arm64-v8a,x86_64 ;;
  *) echo "Nieobsługiwane ABI: $arch" >&2; exit 1 ;;
esac
case "$format" in
  apk) task=assembleRelease ;;
  aab) task=bundleRelease; export ANDROID_REQUIRE_SIGNING=1 ;;
  *) echo "Nieobsługiwany format: $format" >&2; exit 1 ;;
esac

: "${APP_VERSION:?Brak wersji Androida}"
ANDROID_VERSION_CODE="$(node scripts/android-version.cjs "$APP_VERSION")"
export ANDROID_VERSION_CODE
export EXPO_PUBLIC_KILOMETR_VERSION="$APP_VERSION"
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Brak Android SDK}}"
tools="$sdk/build-tools/${ANDROID_BUILD_TOOLS:-36.0.0}"
app=KilometrNitro/android/app/build/outputs
package=app.kilometr
if [[ "${FDROID_BUILD:-}" != 1 && -z "${ANDROID_KEYSTORE_PATH:-}" ]]; then
  package=app.kilometr.preview
fi

KilometrNitro/android/gradlew -p KilometrNitro/android ":app:$task" \
  "-PnitroUIAbis=$abis" --no-daemon --console=plain --stacktrace

fingerprint() {
  keytool -J-Duser.language=en -printcert "$@" | awk '/SHA256:/{gsub(/:/,"",$2); print tolower($2)}'
}

verify_upload_cert() {
  local actual="$1" expected pinned
  expected="$(keytool -exportcert -alias "$ANDROID_KEYSTORE_ALIAS" \
    -keystore "$ANDROID_KEYSTORE_PATH" -storepass:env ANDROID_KEYSTORE_PASSWORD | sha256sum | cut -d ' ' -f1)"
  pinned="${ANDROID_UPLOAD_CERT_SHA256:-$expected}"
  pinned="${pinned//:/}"
  if [[ "$actual" != "$expected" || "$actual" != "${pinned,,}" ]]; then
    echo "Certyfikat artefaktu nie zgadza się z kluczem upload." >&2
    exit 1
  fi
}

if [[ "$format" == apk ]]; then
  source="$app/apk/release/app-release.apk"
  if [[ "${FDROID_BUILD:-}" == 1 ]]; then
    source="$app/apk/release/app-release-unsigned.apk"
  fi
  artifact="$output/${APK_NAME:-app-release.apk}"
  cp "$source" "$artifact"
  "$tools/aapt" dump badging "$artifact" > "$output/badging.txt"
  "$tools/aapt" dump permissions "$artifact" > "$output/permissions.txt"
  npm run check:android-permissions -- "$output/permissions.txt"
  "$tools/zipalign" -c -P 16 4 "$artifact"
  if [[ "${FDROID_BUILD:-}" == 1 ]]; then
    if "$tools/apksigner" verify "$artifact" 2>/dev/null; then
      echo "APK F-Droid musi być niepodpisane." >&2
      exit 1
    fi
  else
    cert="$("$tools/apksigner" verify --print-certs "$artifact" | awk '/certificate SHA-256 digest:/{print tolower($NF)}')"
    if [[ -n "${ANDROID_KEYSTORE_PATH:-}" ]]; then verify_upload_cert "$cert"; fi
  fi
  python3 scripts/check-nitro-android.py "$artifact" "$package" "$APP_VERSION" "$ANDROID_VERSION_CODE" "$abis" "$output/badging.txt"
  rm "$output/badging.txt" "$output/permissions.txt"
else
  artifact="$output/app-release.aab"
  cp "$app/bundle/release/app-release.aab" "$artifact"
  export LC_ALL=C
  verification="$(jarsigner -verify "$artifact")"
  grep -Fq 'jar verified.' <<< "$verification"
  verify_upload_cert "$(fingerprint -jarfile "$artifact")"
  cp "$app/mapping/release/mapping.txt" "$output/mapping.txt"
  bundletool="$(mktemp -d)"
  trap 'rm -rf "$bundletool"' EXIT
  curl -fsSL --retry 3 https://github.com/google/bundletool/releases/download/1.18.2/bundletool-all-1.18.2.jar -o "$bundletool/bundletool.jar"
  java -jar "$bundletool/bundletool.jar" validate --bundle="$artifact"
  java -jar "$bundletool/bundletool.jar" dump manifest --bundle="$artifact" --module=base > "$bundletool/manifest.xml"
  npm run check:android-permissions -- "$bundletool/manifest.xml" --xml
  python3 scripts/check-nitro-android.py "$artifact" "$package" "$APP_VERSION" "$ANDROID_VERSION_CODE" "$abis" "$bundletool/manifest.xml"
fi

if [[ "${NITRO_SOURCE_MAP:-}" == 1 ]]; then
  map="$(find KilometrNitro/.nitro -path '*/generated/nitroUI/sourcemaps/release/main.hbc.map' -print -quit)"
  test -n "$map"
  cp "$map" "$artifact.map"
fi
printf 'applicationId=%s\nversionName=%s\nversionCode=%s\n' "$package" "$APP_VERSION" "$ANDROID_VERSION_CODE" > "$output/version.txt"
(cd "$output" && sha256sum "$(basename "$artifact")" > "$(basename "$artifact").sha256")
