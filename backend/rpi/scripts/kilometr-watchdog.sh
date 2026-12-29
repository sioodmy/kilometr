#!/usr/bin/env bash
set -euo pipefail

# Watchdog aplikacji i sieci dla Raspberry Pi 4B.
# Licznik bledow trzyma w /run (tmpfs), aby nie zapisywac nic na nośniku flash.

ENV_FILE="/etc/kilometr/env"
STATE_DIR="/run/kilometr-watchdog"
FAIL_FILE="${STATE_DIR}/fail-count"
MAX_CONSECUTIVE_FAILURES=5
MAX_R2_ERRORS=12

log() {
  printf '[kilometr-watchdog] %s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"
}

mkdir -p "$STATE_DIR"

# Nie restartuj kilometr-api w trakcie jednorazowego firstboot (unikamy deadlocku w systemd).
if [[ ! -f /var/lib/kilometr/.firstboot-done ]]; then
  log "Firstboot jeszcze trwa, pomijam sprawdzenie."
  exit 0
fi

API_PORT="8080"
if [[ -r "$ENV_FILE" ]]; then
  parsed_port="$(awk -F= '/^KILOMETR_PORT=/{gsub(/[[:space:]]/, "", $2); print $2; exit}' "$ENV_FILE" || true)"
  if [[ "$parsed_port" =~ ^[0-9]+$ ]]; then
    API_PORT="$parsed_port"
  fi
fi

read_fail_count() {
  if [[ -f "$FAIL_FILE" ]]; then
    local val
    val="$(cat "$FAIL_FILE" 2>/dev/null || echo 0)"
    if [[ "$val" =~ ^[0-9]+$ ]]; then
      echo "$val"
      return
    fi
  fi
  echo 0
}

record_failure_and_maybe_reboot() {
  local reason="$1"
  local count
  count="$(read_fail_count)"
  count=$((count + 1))
  printf '%s\n' "$count" > "$FAIL_FILE"
  log "Awaria #${count}/${MAX_CONSECUTIVE_FAILURES}: ${reason}"

  if (( count >= MAX_CONSECUTIVE_FAILURES )); then
    log "Przekroczono limit ${MAX_CONSECUTIVE_FAILURES} kolejnych awarii. Wymuszam kontrolowany restart systemu."
    logger -t kilometr-watchdog "Przekroczono limit awarii (${reason}), uruchamiam systemctl reboot" || true
    systemctl reboot
  fi
}

reset_failures() {
  printf '0\n' > "$FAIL_FILE"
}

check_internet() {
  if curl -fsS --connect-timeout 5 --max-time 8 https://1.1.1.1/cdn-cgi/trace >/dev/null 2>&1; then
    return 0
  fi
  if curl -fsS --connect-timeout 5 --max-time 8 "https://dns.google/resolve?name=cloudflare.com&type=A" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

extract_r2_errors() {
  local payload="$1"
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$payload" | jq -r '.r2_consecutive_errors // .r2.consecutive_errors // 0' 2>/dev/null || echo 0
    return
  fi
  local raw
  raw="$(printf '%s' "$payload" | grep -oE '"r2_consecutive_errors"[[:space:]]*:[[:space:]]*[0-9]+' | awk -F: 'NR==1 {gsub(/[^0-9]/, "", $2); print $2}' || true)"
  if [[ -z "$raw" ]]; then
    raw="$(printf '%s' "$payload" | grep -oE '"consecutive_errors"[[:space:]]*:[[:space:]]*[0-9]+' | awk -F: 'NR==1 {gsub(/[^0-9]/, "", $2); print $2}' || true)"
  fi
  echo "${raw:-0}"
}

# 1. Sprawdzenie lacznosci z internetem (dwa niezalezne punkty koncowe).
if ! check_internet; then
  log "Brak lacznosci z internetem. Restartuje NetworkManager."
  systemctl restart NetworkManager.service >/dev/null 2>&1 || true
  record_failure_and_maybe_reboot "brak lacznosci z internetem"
  exit 0
fi

# 2. Sprawdzenie lokalnego endpointu /health uslugi kilometr-api.
HEALTH_JSON=""
if ! HEALTH_JSON="$(curl -fsS --connect-timeout 3 --max-time 6 "http://127.0.0.1:${API_PORT}/health" 2>/dev/null)"; then
  log "Endpoint /health nie odpowiada. Restartuje kilometr-api.service."
  systemctl restart kilometr-api.service || true
  record_failure_and_maybe_reboot "brak odpowiedzi z /health"
  exit 0
fi

# 3. Sprawdzenie licznika bledow publikacji do Cloudflare R2 (/health lub /v1/status).
R2_ERRORS="$(extract_r2_errors "$HEALTH_JSON")"
if [[ ! "$R2_ERRORS" =~ ^[0-9]+$ || "$R2_ERRORS" -eq 0 ]]; then
  STATUS_JSON="$(curl -fsS --connect-timeout 3 --max-time 6 "http://127.0.0.1:${API_PORT}/v1/status" 2>/dev/null || true)"
  if [[ -n "$STATUS_JSON" ]]; then
    R2_ERRORS="$(extract_r2_errors "$STATUS_JSON")"
  fi
fi
if [[ "$R2_ERRORS" =~ ^[0-9]+$ ]] && (( R2_ERRORS >= MAX_R2_ERRORS )); then
  log "Wykryto ${R2_ERRORS} kolejnych bledow R2 (prog: ${MAX_R2_ERRORS}). Restartuje kilometr-api.service."
  systemctl restart kilometr-api.service || true
  record_failure_and_maybe_reboot "r2_consecutive_errors=${R2_ERRORS}"
  exit 0
fi

reset_failures
