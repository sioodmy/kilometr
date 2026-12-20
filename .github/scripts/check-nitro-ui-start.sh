#!/usr/bin/env bash
set -euo pipefail

results="$RUNNER_TEMP/kilometr-ui-comparison"
mkdir -p "$results"

adb shell settings put global sysui_demo_allowed 1
adb shell am broadcast -a com.android.systemui.demo --es command enter
adb shell am broadcast -a com.android.systemui.demo --es command clock --es hhmm 1331
adb shell am broadcast -a com.android.systemui.demo --es command notifications --es visible false
adb shell cmd uimode night yes

snapshot() {
  adb exec-out screencap -p | node --input-type=module -e '
    import sharp from "sharp";
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const png = Buffer.concat(chunks);
    const { width, height } = await sharp(png).metadata();
    const top = Math.ceil(height * 0.06);
    const clipped = sharp(png).extract({ left: 0, top, width, height: height - top });
    await clipped.clone().png().toFile(process.argv[1]);
    const { data, info } = await clipped.removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let red = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      if (data[i] > 245 && data[i + 1] < 15 && data[i + 2] < 15) red++;
    }
    if (red > info.width * info.height / 2) throw new Error("Czerwone tło zajmuje ponad połowę ekranu");
  ' "$results/$1.png"
}

find_control() {
  local stage="$1" pattern="$2" seconds="${3:-30}"
  local deadline=$((SECONDS + seconds))
  local coords
  while (( SECONDS < deadline )); do
    local dump
    dump="$(adb shell uiautomator dump /sdcard/kilometr-ui.xml 2>&1 || true)"
    if [[ "$dump" != *"dumped to"* ]]; then
      sleep 1
      continue
    fi
    adb pull /sdcard/kilometr-ui.xml "$results/$stage.xml" >/dev/null
    coords="$(python3 - "$results/$stage.xml" "$pattern" <<'PY'
import re
import sys
import xml.etree.ElementTree as ET

allow = re.compile(r"^(While using the app|Podczas korzystania z aplikacji|Allow|Pozwól|Wait|Czekaj|Close app|Zamknij aplikację)$", re.I)
nodes = list(ET.parse(sys.argv[1]).iter("node"))
for node in nodes:
    if allow.search((node.get("text") or "").strip()) and node.get("enabled") == "true":
        bounds = re.findall(r"\d+", node.get("bounds", ""))
        if len(bounds) == 4:
            x1, y1, x2, y2 = map(int, bounds)
            if x2 > x1 and y2 > y1:
                print("ALLOW", (x1 + x2) // 2, (y1 + y2) // 2)
                sys.exit(0)
for node in nodes:
    matches = any(re.search(sys.argv[2], node.get(key, "") or "", re.I) for key in ("text", "content-desc"))
    if matches and node.get("enabled") == "true":
        bounds = re.findall(r"\d+", node.get("bounds", ""))
        if len(bounds) == 4:
            x1, y1, x2, y2 = map(int, bounds)
            if x2 > x1 and y2 > y1:
                print((x1 + x2) // 2, (y1 + y2) // 2)
                sys.exit(0)
sys.exit(1)
PY
    )" || true
    if [[ "$coords" == ALLOW* ]]; then
      read -r _ x y <<< "$coords"
      adb shell input tap "$x" "$y"
      sleep 1
      continue
    fi
    if [[ -n "$coords" ]]; then
      printf '%s\n' "$coords"
      return
    fi
  done
  snapshot "$stage-failed"
  printf 'Brak kontrolki %s na ekranie %s\n' "$pattern" "$stage" >&2
  return 1
}

tap_control() {
  local coords x y
  coords="$(find_control "$@")" || return
  read -r x y <<< "$coords"
  adb shell input tap "$x" "$y"
}

capture() {
  local package="$1" label="$2"
  local activity
  activity="$(adb shell cmd package resolve-activity --brief "$package" | tail -1 | tr -d '\r')"
  adb shell am start -W -n "$activity" || return
  find_control "$label-welcome" '^(get started|zaczynamy|rozpocznij)' >/dev/null || return
  snapshot "$label-welcome" || return
  tap_control "$label-welcome" '^(get started|zaczynamy|rozpocznij)' || return
  tap_control "$label-city" '^(choose city: |wybierz miasto: )?wrocław($|\.)' || return
  snapshot "$label-city" || return
  tap_control "$label-city" '^(continue|dalej)\s*·\s*wrocław' || return
  find_control "$label-permissions" '^(start using kilometr|zacznij korzystać)$' >/dev/null || return
  snapshot "$label-permissions" || return
  tap_control "$label-permissions" '^(start using kilometr|zacznij korzystać)$' || return
  find_control "$label-home" '^(settings|ustawienia)$' >/dev/null || return
  snapshot "$label-home" || return
  tap_control "$label-home" '^(settings|ustawienia)$' || return
  find_control "$label-settings" '^(data sources|źródła danych|journey planning|planowanie podróży)' >/dev/null || return
  snapshot "$label-settings" || return
  tap_control "$label-settings" '^(journey planning|planowanie podróży)' || return
  find_control "$label-routing" '^(max transfers|maks\. przesiadek|route|trasa)$' >/dev/null || return
  snapshot "$label-routing" || return
  adb shell input keyevent BACK || return
  find_control "$label-settings" '^(journey planning|planowanie podróży)' >/dev/null || return
  tap_control "$label-settings" '^(notifications|powiadomienia)' || return
  find_control "$label-notifications" '^(trip tracking|śledzenie podróży)$' >/dev/null || return
  snapshot "$label-notifications" || return
  adb shell input keyevent BACK || return
  find_control "$label-settings" '^(journey planning|planowanie podróży)' >/dev/null || return
  tap_control "$label-settings" '^(app|aplikacja)(\.|,|\s|$)' || return
  find_control "$label-app" '^(app colors|kolory aplikacji|language|język)$' >/dev/null || return
  snapshot "$label-app" || return
  adb shell input keyevent BACK || return
  find_control "$label-settings" '^(journey planning|planowanie podróży)' >/dev/null || return
  tap_control "$label-settings" '^(your data|twoje dane)(\.|,|\s|$)' || return
  find_control "$label-data" '^(backup and transfer|kopia zapasowa i przenoszenie|your data|twoje dane)$' 60 >/dev/null || return
  snapshot "$label-data" || return
  adb shell input keyevent BACK || return
  find_control "$label-settings" '^(journey planning|planowanie podróży)' >/dev/null || return
  tap_control "$label-settings" '^(timetable and maps|rozkład i mapy)' || return
  find_control "$label-offline" '^(offline)$' 60 >/dev/null || return
  snapshot "$label-offline" || return
  adb shell input keyevent BACK || return
  find_control "$label-settings" '^(journey planning|planowanie podróży)' >/dev/null || return
  adb shell input keyevent BACK || return
  find_control "$label-home" '^(search for an address, stop or place|szukaj adresu, przystanku lub miejsca)' 150 >/dev/null || return
  snapshot "$label-home" || return

  local route='kilometr://routes?fromTitle=Wroc%C5%82aw%20G%C5%82%C3%B3wny&fromLat=51.0989&fromLon=17.0365&toTitle=Rynek&toLat=51.1079&toLon=17.0385'
  adb shell am start -W -a android.intent.action.VIEW -d "'$route'" -p "$package" || return
  local card='[0-9]{1,2}:[0-9]{2}.*[0-9]{1,2}:[0-9]{2}'
  find_control "$label-results" "$card" 90 >/dev/null || return
  snapshot "$label-results" || return
  tap_control "$label-results" '^(route filters|filtry połączeń|filters|filtry)$' || return
  find_control "$label-filters" '^(done|gotowe)' >/dev/null || return
  snapshot "$label-filters" || return
  tap_control "$label-filters" '^(done|gotowe)' || return
  tap_control "$label-results" '^(departure time:|czas odjazdu:|now$|teraz$)' || return
  find_control "$label-time" '^(show connections|pokaż połączenia)$' >/dev/null || return
  snapshot "$label-time" || return
  adb shell input keyevent BACK || return
  tap_control "$label-results" "$card" || return
  sleep 2
  snapshot "$label-details" || return
  # Animowana mapa Expo czasami blokuje zrzut hierarchii do końca limitu UIAutomatora.
  if [[ "$label" == expo ]]; then
    local width
    width="$(adb shell wm size | sed -nE 's/.*size: ([0-9]+)x.*/\1/p' | tail -1)"
    adb shell input tap "$((width * 68 / 100))" "$((width * 18 / 100))" || return
    sleep 2
    snapshot "$label-share" || return
  else
    tap_control "$label-details" '^(share journey|udostępnij połączenie)$' || return
    find_control "$label-share" '^(share card and link|udostępnij kartę i link)$' >/dev/null || return
    snapshot "$label-share" || return
    adb shell input keyevent BACK || return
    find_control "$label-return" '^(share journey|udostępnij połączenie)$' >/dev/null || return
    local size width height
    size="$(adb shell wm size | sed -nE 's/.*size: ([0-9]+x[0-9]+).*/\1/p' | tail -1)"
    width="${size%x*}"
    height="${size#*x}"
    adb shell input swipe "$((width / 2))" "$((height * 8 / 10))" "$((width / 2))" "$((height / 6))" 240 || return
    tap_control "$label-preview" '^(full screen|pełny ekran)$' || return
    find_control "$label-map" '^(fit whole route in view|pokaż całą trasę|journey stages|etapy podróży)' 60 >/dev/null || return
    sleep 5
    snapshot "$label-map" || return
    # Gotowość stylu MapLibre nie gwarantuje, że w WebView widać ulice i trasę.
    node --input-type=module -e '
      import sharp from "sharp";
      const image = sharp(process.argv[1]);
      const { width, height } = await image.metadata();
      const data = await image.extract({ left: Math.floor(width * 0.1), top: Math.floor(height * 0.22),
        width: Math.floor(width * 0.65), height: Math.floor(height * 0.45) }).removeAlpha().raw().toBuffer();
      const colors = new Set();
      for (let i = 0; i < data.length; i += 3) colors.add(data.readUIntBE(i, 3));
      if (colors.size < 64) throw new Error("Pusta mapa trasy");
    ' "$results/$label-map.png" || return
  fi
  adb shell am force-stop "$package"
}

adb logcat -c
trap 'adb logcat -d -s AndroidRuntime > "$results/crash.log"' EXIT

adb install "$RUNNER_TEMP/kilometr-nitro-apk/Kilometr-NitroUI.apk"
nitro_status=0
capture app.kilometr.nitro nitro || nitro_status=$?

reference="$RUNNER_TEMP/kilometr-expo-reference.apk"
curl --silent --show-error --fail --location --retry 2 \
  https://github.com/sioodmy/kilometr/releases/download/v1.21.3/kilometr-prod.apk --output "$reference"
reference_id="$("$ANDROID_HOME/build-tools/36.0.0/aapt" dump badging "$reference" | sed -n "s/^package: name='\([^']*\)'.*/\1/p")"
adb install "$reference"
expo_status=0
capture "$reference_id" expo || expo_status=$?
adb logcat -d -s AndroidRuntime > "$results/crash.log"
if grep -F -e 'Process: app.kilometr.nitro,' -e "Process: $reference_id," "$results/crash.log"; then
  exit 1
fi
(( nitro_status == 0 && expo_status == 0 ))
