#!/usr/bin/env bash
set -euo pipefail

# Codzienny auto-updater binarki kilometr-api z GitHub Releases (tagi backend-v*).
# Weryfikuje SHA-256, naglowek ELF aarch64 oraz zdrowie po restarcie z automatycznym rollbackiem.

UPDATER_CONF="/etc/kilometr/updater.conf"
ENV_FILE="/etc/kilometr/env"
BIN_PATH="/usr/local/bin/kilometr-api"
PREV_PATH="/usr/local/bin/kilometr-api.prev"
STATE_DIR="/var/lib/kilometr"
CURRENT_HASH_FILE="${STATE_DIR}/current-binary.sha256"
CURRENT_VER_FILE="${STATE_DIR}/current-version"
ASSET_NAME="kilometr-api-linux-aarch64"
SUMS_NAME="SHA256SUMS.txt"

log() {
  printf '[kilometr-updater] %s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"
}

AUTO_UPDATE_ENABLED="true"
KILOMETR_UPDATE_REPO="sioodmy/kilometr"
KILOMETR_TAG_PREFIX="backend-v"
KILOMETR_RELEASES_API_URL=""

if [[ -f "$UPDATER_CONF" ]]; then
  # shellcheck disable=SC1090
  source "$UPDATER_CONF"
fi

if [[ "$AUTO_UPDATE_ENABLED" != "true" ]]; then
  log "Auto-aktualizacja jest wylaczona w ${UPDATER_CONF}."
  exit 0
fi

API_PORT="8080"
if [[ -r "$ENV_FILE" ]]; then
  parsed_port="$(awk -F= '/^KILOMETR_PORT=/{gsub(/[[:space:]]/, "", $2); print $2; exit}' "$ENV_FILE" || true)"
  if [[ "$parsed_port" =~ ^[0-9]+$ ]]; then
    API_PORT="$parsed_port"
  fi
fi

RELEASES_URL="${KILOMETR_RELEASES_API_URL:-https://api.github.com/repos/${KILOMETR_UPDATE_REPO}/releases?per_page=20}"

TMP_DIR="$(mktemp -d /tmp/kilometr-updater.XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT

verify_elf_aarch64() {
  local path="$1"
  local magic arch_bytes
  magic="$(od -An -tx1 -N6 "$path" | tr -d ' \n')"
  arch_bytes="$(od -An -tx1 -j18 -N2 "$path" | tr -d ' \n')"
  # 7f454c46 = ELF, 02 = 64-bit, 01 = little-endian, b700 = EM_AARCH64 (183)
  [[ "$magic" == "7f454c460201" && "$arch_bytes" == "b700" ]]
}

parse_release_metadata() {
  local json_file="$1"
  if command -v jq >/dev/null 2>&1; then
    jq -r --arg prefix "$KILOMETR_TAG_PREFIX" --arg bin "$ASSET_NAME" --arg sums "$SUMS_NAME" '
      map(select((.draft | not) and (.tag_name | startswith($prefix))))
      | .[0]
      | if . == null then empty else
          [
            .tag_name,
            ((.assets // []) | map(select(.name == $bin)) | .[0].browser_download_url // ""),
            ((.assets // []) | map(select(.name == $sums)) | .[0].browser_download_url // "")
          ] | @tsv
        end
    ' "$json_file"
    return
  fi

  python3 - "$json_file" "$KILOMETR_TAG_PREFIX" "$ASSET_NAME" "$SUMS_NAME" <<'PY'
import json, sys
path, prefix, bin_name, sums_name = sys.argv[1:5]
with open(path, 'r', encoding='utf-8') as f:
    releases = json.load(f)
for rel in releases:
    if rel.get('draft'):
        continue
    tag = rel.get('tag_name', '')
    if not tag.startswith(prefix):
        continue
    assets = {a.get('name'): a.get('browser_download_url', '') for a in rel.get('assets', [])}
    print(f"{tag}\t{assets.get(bin_name, '')}\t{assets.get(sums_name, '')}")
    break
PY
}

wait_for_health() {
  local attempt
  for attempt in $(seq 1 15); do
    if curl -fsS --connect-timeout 2 --max-time 3 "http://127.0.0.1:${API_PORT}/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

log "Sprawdzanie nowych wydan (${KILOMETR_TAG_PREFIX}*) w repozytorium ${KILOMETR_UPDATE_REPO}"
curl -fsSL --connect-timeout 10 --max-time 20 \
  -H "Accept: application/vnd.github+json" \
  -H "User-Agent: kilometr-rpi-updater/1.0" \
  "$RELEASES_URL" -o "${TMP_DIR}/releases.json"

META_LINE="$(parse_release_metadata "${TMP_DIR}/releases.json" || true)"
if [[ -z "$META_LINE" ]]; then
  log "Brak opublikowanych wydan z prefiksem ${KILOMETR_TAG_PREFIX}."
  exit 0
fi

IFS=$'\t' read -r RELEASE_TAG BIN_URL SUMS_URL <<< "$META_LINE"
if [[ -z "$BIN_URL" || -z "$SUMS_URL" ]]; then
  log "Wydanie ${RELEASE_TAG} nie zawiera wymaganych plikow (${ASSET_NAME}, ${SUMS_NAME}). Pomijam."
  exit 0
fi

curl -fsSL --connect-timeout 10 --max-time 20 "$SUMS_URL" -o "${TMP_DIR}/${SUMS_NAME}"
EXPECTED_SHA="$(awk -v name="$ASSET_NAME" '$2 == name || $2 == ("*" name) {print $1; exit}' "${TMP_DIR}/${SUMS_NAME}")"
if [[ ! "$EXPECTED_SHA" =~ ^[0-9a-fA-F]{64}$ ]]; then
  log "Blad: nie znaleziono poprawnej sumy SHA-256 dla ${ASSET_NAME} w ${SUMS_NAME}."
  exit 1
fi
EXPECTED_SHA="${EXPECTED_SHA,,}"

CURRENT_SHA=""
if [[ -f "$CURRENT_HASH_FILE" ]]; then
  CURRENT_SHA="$(tr -d '[:space:]' < "$CURRENT_HASH_FILE" | tr '[:upper:]' '[:lower:]')"
elif [[ -f "$BIN_PATH" ]]; then
  CURRENT_SHA="$(sha256sum "$BIN_PATH" | awk '{print tolower($1)}')"
fi

if [[ "$CURRENT_SHA" == "$EXPECTED_SHA" ]]; then
  log "Zainstalowana binarka jest juz aktualna (${RELEASE_TAG})."
  exit 0
fi

log "Pobieranie wydania ${RELEASE_TAG}..."
curl -fsSL --connect-timeout 15 --max-time 180 "$BIN_URL" -o "${TMP_DIR}/${ASSET_NAME}"

ACTUAL_SHA="$(sha256sum "${TMP_DIR}/${ASSET_NAME}" | awk '{print tolower($1)}')"
if [[ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]]; then
  log "Blad sumy SHA-256! Oczekiwano ${EXPECTED_SHA}, pobrano ${ACTUAL_SHA}. Przerywam bez zmian."
  exit 1
fi

if ! verify_elf_aarch64 "${TMP_DIR}/${ASSET_NAME}"; then
  log "Blad: pobrany plik nie jest poprawna binarka ELF64 aarch64. Przerywam bez zmian."
  exit 1
fi

if [[ -f "$BIN_PATH" ]]; then
  cp -f "$BIN_PATH" "$PREV_PATH"
  chmod 0755 "$PREV_PATH"
fi

# Atomowa podmiana binarki w ramach tego samego systemu plikow.
install -m 0755 "${TMP_DIR}/${ASSET_NAME}" "${BIN_PATH}.staging"
mv -f "${BIN_PATH}.staging" "$BIN_PATH"

log "Restart uslugi kilometr-api.service i weryfikacja /health (limit 30 s)..."
systemctl restart kilometr-api.service || true

if wait_for_health; then
  install -d -m 0750 "$STATE_DIR"
  printf '%s\n' "$EXPECTED_SHA" > "$CURRENT_HASH_FILE"
  printf '%s\n' "$RELEASE_TAG" > "$CURRENT_VER_FILE"
  chown kilometr:kilometr "$CURRENT_HASH_FILE" "$CURRENT_VER_FILE" 2>/dev/null || true
  log "Aktualizacja do ${RELEASE_TAG} zakonczona sukcesem."
  exit 0
fi

log "Blad: nowa wersja ${RELEASE_TAG} nie przeszla weryfikacji /health. Wykonuje automatyczny rollback."
if [[ -f "$PREV_PATH" ]]; then
  mv -f "$PREV_PATH" "$BIN_PATH"
  chmod 0755 "$BIN_PATH"
  systemctl restart kilometr-api.service || true
  log "Przywrocono poprzednia wersje binarki kilometr-api."
else
  log "Ostrzezenie: brak kopii ${PREV_PATH}, nie mozna wykonac rollbacku."
fi
exit 1
