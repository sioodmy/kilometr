#!/usr/bin/env bash
set -euo pipefail

results="$RUNNER_TEMP/kilometr-ui-comparison"
mkdir -p "$results"

adb shell settings put global sysui_demo_allowed 1
adb shell am broadcast -a com.android.systemui.demo --es command enter
adb shell am broadcast -a com.android.systemui.demo --es command clock --es hhmm 1331
adb shell am broadcast -a com.android.systemui.demo --es command notifications --es visible false

capture() {
  local apk="$1"
  local package="$2"
  local label="$3"
  adb install "$apk"
  local activity
  activity="$(adb shell cmd package resolve-activity --brief "$package" | tail -1 | tr -d '\r')"
  adb shell am start -W -n "$activity"
  for attempt in 1 2 3 4; do
    adb shell uiautomator dump "/sdcard/kilometr-$label.xml" >/dev/null || true
    adb pull "/sdcard/kilometr-$label.xml" "$results/$label.xml" >/dev/null || true
    if grep -Fq 'Kilometr' "$results/$label.xml" 2>/dev/null; then
      break
    fi
    sleep 2
  done
  adb exec-out screencap -p | node --input-type=module -e '
    import sharp from "sharp";
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const png = Buffer.concat(chunks);
    const { width, height } = await sharp(png).metadata();
    const top = Math.ceil(height * 0.06);
    await sharp(png).extract({ left: 0, top, width, height: height - top }).png().toFile(process.argv[1]);
  ' "$results/$label.png"
  adb logcat -d -s AndroidRuntime > "$results/$label-crash.log"
  adb shell am force-stop "$package"
  grep -Fq 'Kilometr' "$results/$label.xml"
  if grep -Fq "Process: $package," "$results/$label-crash.log"; then
    exit 1
  fi
}

capture "$RUNNER_TEMP/kilometr-nitro-apk/Kilometr-NitroUI.apk" app.kilometr.nitro nitro

reference="$RUNNER_TEMP/kilometr-expo-reference.apk"
curl --silent --show-error --fail --location --retry 2 \
  https://github.com/sioodmy/kilometr/releases/download/v1.21.3/kilometr-prod.apk --output "$reference"
reference_id="$("$ANDROID_HOME/build-tools/36.0.0/aapt" dump badging "$reference" | sed -n "s/^package: name='\([^']*\)'.*/\1/p")"
capture "$reference" "$reference_id" expo
