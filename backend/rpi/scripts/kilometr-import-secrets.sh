#!/usr/bin/env bash
set -euo pipefail

# Importuje klucze z partycji bootfs (/boot/firmware/kilometr-secrets.env)
# do /etc/kilometr/env (chmod 600) i bezpiecznie usuwa plik z partycji FAT32.

ENV_FILE="/etc/kilometr/env"
BOOT_SECRETS=""
if [[ -f /boot/firmware/kilometr-secrets.env ]]; then
  BOOT_SECRETS="/boot/firmware/kilometr-secrets.env"
elif [[ -f /boot/kilometr-secrets.env ]]; then
  BOOT_SECRETS="/boot/kilometr-secrets.env"
fi

log() {
  printf '[kilometr-import-secrets] %s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"
}

if [[ -z "$BOOT_SECRETS" ]]; then
  exit 0
fi

trim() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

unquote() {
  local s="$1"
  if [[ ${#s} -ge 2 ]]; then
    if [[ "${s:0:1}" == '"' && "${s: -1}" == '"' ]]; then
      s="${s:1:${#s}-2}"
    elif [[ "${s:0:1}" == "'" && "${s: -1}" == "'" ]]; then
      s="${s:1:${#s}-2}"
    fi
  fi
  printf '%s' "$s"
}

upsert_env() {
  local key="$1"
  local val="$2"
  local tmp="${ENV_FILE}.tmp"
  mkdir -p "$(dirname "$ENV_FILE")"
  (
    umask 077
    if [[ -f "$ENV_FILE" ]]; then
      grep -v "^${key}=" "$ENV_FILE" > "$tmp" || true
    else
      : > "$tmp"
    fi
    printf '%s=%s\n' "$key" "$val" >> "$tmp"
    mv -f "$tmp" "$ENV_FILE"
  )
  chmod 0600 "$ENV_FILE"
  chown root:root "$ENV_FILE" 2>/dev/null || true
}

generate_wifi_uuid() {
  local seed="kilometr-wifi:$1"
  local hex
  hex="$(printf '%s' "$seed" | sha256sum | awk '{print $1}')"
  printf '%s-%s-4%s-8%s-%s\n' \
    "${hex:0:8}" "${hex:8:4}" "${hex:13:3}" "${hex:17:3}" "${hex:20:12}"
}

imported_count=0
r2_account_id=""
r2_endpoint_explicit="false"
wifi_ssid=""
wifi_psk=""
wifi_country="PL"

while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
  line="${raw_line%$'\r'}"
  line="$(trim "$line")"
  [[ -z "$line" || "${line:0:1}" == "#" ]] && continue
  [[ "$line" == *=* ]] || continue

  key="$(trim "${line%%=*}")"
  val="$(unquote "$(trim "${line#*=}")")"
  [[ -z "$val" ]] && continue

  case "$key" in
    KILOMETR_R2_ACCOUNT_ID)
      upsert_env "$key" "$val"
      r2_account_id="$val"
      imported_count=$((imported_count + 1))
      ;;
    KILOMETR_R2_ENDPOINT)
      upsert_env "$key" "$val"
      r2_endpoint_explicit="true"
      imported_count=$((imported_count + 1))
      ;;
    KILOMETR_R2_BUCKET|KILOMETR_R2_ACCESS_KEY_ID|KILOMETR_R2_SECRET_ACCESS_KEY|KILOMETR_PDP_API_KEY|KILOMETR_PDP_POLL_SECS|KILOMETR_ONLY_CITIES|KILOMETR_R2_LIVE_INTERVAL_SECS|KILOMETR_R2_NIGHT_LIVE_INTERVAL_SECS)
      upsert_env "$key" "$val"
      imported_count=$((imported_count + 1))
      ;;
    WIFI_SSID)
      wifi_ssid="$val"
      ;;
    WIFI_PSK)
      wifi_psk="$val"
      ;;
    WIFI_COUNTRY)
      wifi_country="${val^^}"
      ;;
    *)
      ;;
  esac
done < "$BOOT_SECRETS"

if [[ -n "$r2_account_id" && "$r2_endpoint_explicit" == "false" ]]; then
  upsert_env "KILOMETR_R2_ENDPOINT" "https://${r2_account_id}.r2.cloudflarestorage.com"
fi

if [[ -n "$wifi_ssid" && -n "$wifi_psk" ]]; then
  wifi_uuid="$(generate_wifi_uuid "$wifi_ssid")"
  install -d -m 0755 /etc/NetworkManager/system-connections /etc/modprobe.d
  printf 'options cfg80211 ieee80211_regdom=%s\n' "$wifi_country" > /etc/modprobe.d/kilometr-wifi-regdom.conf
  chmod 0644 /etc/modprobe.d/kilometr-wifi-regdom.conf
  (
    umask 077
    cat > /etc/NetworkManager/system-connections/kilometr-wifi.nmconnection <<EOF
[connection]
id=kilometr-wifi
uuid=${wifi_uuid}
type=wifi
autoconnect=true
autoconnect-priority=10

[wifi]
mode=infrastructure
ssid=${wifi_ssid}

[wifi-security]
key-mgmt=wpa-psk
psk=${wifi_psk}

[ipv4]
method=auto

[ipv6]
addr-gen-mode=default
method=auto
EOF
  )
  chmod 0600 /etc/NetworkManager/system-connections/kilometr-wifi.nmconnection
  if command -v rfkill >/dev/null 2>&1; then
    rfkill unblock wifi || true
  fi
  imported_count=$((imported_count + 1))
fi

if [[ "$imported_count" -eq 0 ]]; then
  log "Plik ${BOOT_SECRETS} nie zawiera jeszcze wypelnionych kluczy, pozostawiam szablon."
  exit 0
fi

log "Zaimportowano ${imported_count} wpisow z ${BOOT_SECRETS} do ${ENV_FILE}."

boot_dir="$(dirname "$BOOT_SECRETS")"
if command -v shred >/dev/null 2>&1; then
  shred -n 1 -z -u "$BOOT_SECRETS" 2>/dev/null || rm -f "$BOOT_SECRETS"
else
  rm -f "$BOOT_SECRETS"
fi

{
  printf 'Zaimportowano sekrety Kilometr: %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf 'Plik kilometr-secrets.env zostal bezpiecznie usuniety z partycji bootfs.\n'
  printf 'Aby w przyszlosci zaktualizowac klucze, utworz ponownie kilometr-secrets.env na partycji bootfs i zrestartuj Pi.\n'
} > "${boot_dir}/kilometr-secrets.imported.txt"
sync

if command -v nmcli >/dev/null 2>&1 && [[ -n "$wifi_ssid" && -n "$wifi_psk" ]]; then
  nmcli connection reload 2>/dev/null || true
fi
