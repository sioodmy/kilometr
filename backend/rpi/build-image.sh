#!/usr/bin/env bash
set -euo pipefail

# Generator samoaktywujacego sie obrazu Raspberry Pi OS Lite 64-bit (Bookworm)
# dla kolektora telemetrii Kilometr (pendrive Samsung USB 3.0 lub karta microSD).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

DEFAULT_OS_URL="https://downloads.raspberrypi.com/raspios_lite_arm64/images/raspios_lite_arm64-2025-05-13/2025-05-13-raspios-bookworm-arm64-lite.img.xz"
DEFAULT_CITIES="wroclaw,krakow,gzm,warszawa,poznan,trojmiasto,lodz,szczecin,kielce,olsztyn,bialystok,opole,rzeszow,lublin,radom"
DEFAULT_BUCKET="kilometr-timetable"
DEFAULT_HOSTNAME="kilometr-pi"
DEFAULT_SSH_USER="kilometr"
DEFAULT_WIFI_COUNTRY="PL"
DEFAULT_LIVE_INTERVAL="180"
DEFAULT_NIGHT_LIVE_INTERVAL="600"
DEFAULT_PDP_POLL_SECS="120"

# Wykrywa repozytorium GitHub z git remote origin (fallback: sioodmy/kilometr).
detect_github_repo() {
  local raw=""
  if command -v git >/dev/null 2>&1; then
    raw="$(git -C "$REPO_ROOT" remote get-url origin 2>/dev/null || true)"
  fi
  if [[ "$raw" =~ github\.com[:/]([^/]+/[^/.]+)(\.git)?$ ]]; then
    printf '%s\n' "${BASH_REMATCH[1]}"
  else
    printf 'sioodmy/kilometr\n'
  fi
}

detect_default_ssh_pubkey() {
  if [[ -f "${HOME}/.ssh/id_ed25519.pub" ]]; then
    printf '%s\n' "${HOME}/.ssh/id_ed25519.pub"
  elif [[ -f "${HOME}/.ssh/id_rsa.pub" ]]; then
    printf '%s\n' "${HOME}/.ssh/id_rsa.pub"
  else
    printf ''
  fi
}

# Konfiguracja ze zmiennych srodowiskowych lub wartosci domyslnych.
NON_INTERACTIVE="false"
DEFER_SECRETS="false"
SKIP_R2_CHECK="false"
DRY_RUN_ROOTFS=""
FLASH_DEVICE=""
OUTPUT_IMG=""
BASE_IMAGE="${RPI_BASE_IMAGE:-}"
OS_URL="${RPI_OS_URL:-$DEFAULT_OS_URL}"
CACHE_DIR="${CACHE_DIR:-${HOME}/.cache/kilometr-rpi}"
BINARY_PATH="${KILOMETR_BINARY_PATH:-}"

CF_ACCOUNT_ID="${CF_ACCOUNT_ID:-}"
CF_R2_BUCKET="${CF_R2_BUCKET:-$DEFAULT_BUCKET}"
CF_R2_ACCESS_KEY_ID="${CF_R2_ACCESS_KEY_ID:-}"
CF_R2_SECRET_ACCESS_KEY="${CF_R2_SECRET_ACCESS_KEY:-}"
PKP_PDP_API_KEY="${PKP_PDP_API_KEY:-}"
KILOMETR_PDP_POLL_SECS="${KILOMETR_PDP_POLL_SECS:-$DEFAULT_PDP_POLL_SECS}"

RPI_NETWORK_MODE="${RPI_NETWORK_MODE:-ethernet}"
WIFI_SSID="${WIFI_SSID:-}"
WIFI_PSK="${WIFI_PSK:-}"
WIFI_COUNTRY="${WIFI_COUNTRY:-$DEFAULT_WIFI_COUNTRY}"

RPI_SSH_USER="${RPI_SSH_USER:-$DEFAULT_SSH_USER}"
RPI_SSH_PUBKEY_PATH="${RPI_SSH_PUBKEY_PATH:-$(detect_default_ssh_pubkey)}"
RPI_SSH_PASSWORD="${RPI_SSH_PASSWORD:-}"
RPI_HOSTNAME="${RPI_HOSTNAME:-$DEFAULT_HOSTNAME}"

KILOMETR_ONLY_CITIES="${KILOMETR_ONLY_CITIES:-$DEFAULT_CITIES}"
KILOMETR_R2_LIVE_INTERVAL_SECS="${KILOMETR_R2_LIVE_INTERVAL_SECS:-$DEFAULT_LIVE_INTERVAL}"
KILOMETR_R2_NIGHT_LIVE_INTERVAL_SECS="${KILOMETR_R2_NIGHT_LIVE_INTERVAL_SECS:-$DEFAULT_NIGHT_LIVE_INTERVAL}"
RPI_AUTO_UPDATES="${RPI_AUTO_UPDATES:-true}"
KILOMETR_UPDATE_REPO="${KILOMETR_UPDATE_REPO:-$(detect_github_repo)}"

# Zasoby sprzatane automatycznie w cleanup().
WORK_TMP_DIR=""
LOOP_DEV=""
MNT_BOOT=""
MNT_ROOT=""
TMP_DOCKER_CONTAINER=""

log() {
  printf '[kilometr-rpi] %s\n' "$*"
}

warn() {
  printf '[kilometr-rpi] UWAGA: %s\n' "$*" >&2
}

die() {
  printf '[kilometr-rpi] BLAD: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  local rc=$?
  set +e
  if [[ -n "$MNT_BOOT" ]] && mountpoint -q "$MNT_BOOT" 2>/dev/null; then
    sync
    umount "$MNT_BOOT" 2>/dev/null || true
  fi
  if [[ -n "$MNT_ROOT" ]] && mountpoint -q "$MNT_ROOT" 2>/dev/null; then
    sync
    umount "$MNT_ROOT" 2>/dev/null || true
  fi
  if [[ -n "$LOOP_DEV" ]]; then
    losetup -d "$LOOP_DEV" 2>/dev/null || true
  fi
  if [[ -n "$TMP_DOCKER_CONTAINER" ]]; then
    docker rm -f "$TMP_DOCKER_CONTAINER" >/dev/null 2>&1 || true
  fi
  if [[ -n "$WORK_TMP_DIR" && -d "$WORK_TMP_DIR" ]]; then
    rm -rf "$WORK_TMP_DIR"
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM

usage() {
  cat <<'EOF'
Uzycie: ./backend/rpi/build-image.sh [opcje]

Tworzy w pelni skonfigurowany obraz Raspberry Pi OS Lite 64-bit (Bookworm)
dla Raspberry Pi 4B z kolektorem telemetrii Kilometr.

Opcje glowne:
  --non-interactive           Uruchom bez pytan (dane z flag lub zmiennych srodowiskowych)
  --defer-secrets             Zbuduj obraz bez sekretow i zapisz szablon kilometr-secrets.env na bootfs
  --dry-run-rootfs <katalog>  Wygeneruj pliki boot/ i rootfs/ w katalogu (bez losetup/sudo)
  --binary <sciezka>          Uzyj gotowej binarki kilometr-api (ELF64 aarch64)
  --base-image <sciezka>      Lokalny obraz bazowy (.img lub .img.xz) zamiast pobierania
  --os-url <url>              Wlasny URL obrazu raspios_lite_arm64 (.img.xz)
  --cache-dir <katalog>       Katalog cache obrazu bazowego (domyslnie ~/.cache/kilometr-rpi)
  --output <sciezka.img>      Docelowa sciezka pliku wynikowego .img
  --flash </dev/sdX>          Bezpiecznie zapisz gotowy obraz na nośnik wymienny
  --skip-r2-check             Pomin test polaczenia z Cloudflare R2 oraz PKP PLK PDP API

Opcje konfiguracji kolektora i Pi:
  --account-id <id>           Cloudflare Account ID (CF_ACCOUNT_ID)
  --r2-bucket <nazwa>         Nazwa bucketu R2 (domyslnie: kilometr-timetable)
  --r2-access-key <klucz>     Cloudflare R2 Access Key ID (CF_R2_ACCESS_KEY_ID)
  --r2-secret-key <sekret>    Cloudflare R2 Secret Access Key (CF_R2_SECRET_ACCESS_KEY)
  --account-id-file <sciezka> Plik z Cloudflare Account ID
  --r2-access-key-file <plik> Plik z Cloudflare R2 Access Key ID
  --r2-secret-file <sciezka>  Plik z R2 Secret Access Key (bez ekspozycji w argv)
  --pdp-api-key-file <plik>   Plik z kluczem PKP PLK PDP API
  --wifi-psk-file <sciezka>   Plik z haslem Wi-Fi
  --ssh-password-file <plik>  Plik z opcjonalnym haslem SSH
  --pdp-api-key <klucz>       Opcjonalny klucz PKP PLK PDP API (PKP_PDP_API_KEY)
  --pdp-poll-secs <sekundy>   Interwal pollingu PKP PLK PDP API (domyslnie: 120)
  --network <ethernet|wifi>   Tryb sieci (domyslnie: ethernet)
  --wifi-ssid <ssid>          Nazwa sieci Wi-Fi (dla --network wifi)
  --wifi-psk <haslo>          Haslo sieci Wi-Fi (dla --network wifi)
  --wifi-country <kod>        Kod kraju Wi-Fi ISO 3166-1 (domyslnie: PL)
  --ssh-user <nazwa>          Nazwa konta SSH na Pi (domyslnie: kilometr)
  --ssh-pubkey <sciezka>      Sciezka do klucza publicznego SSH
  --ssh-password <haslo>      Opcjonalne haslo SSH (puste = tylko klucz SSH)
  --hostname <nazwa>          Hostname urzadzenia (domyslnie: kilometr-pi)
  --cities <lista_csv>        Lista miast Tier 1 oddzielona przecinkami
  --live-interval <sekundy>   Interwal publikacji Warstwy B w dzien (domyslnie: 180)
  --night-live-interval <s>   Interwal publikacji Warstwy B w nocy (domyslnie: 600)
  --auto-updates <true|false> Auto-aktualizacje OS i binarki (domyslnie: true)
  --update-repo <owner/repo>  Repozytorium GitHub Releases (domyslnie z git origin)
  -h, --help                  Wyswietl pomoc
EOF
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --non-interactive) NON_INTERACTIVE="true"; shift ;;
      --defer-secrets) DEFER_SECRETS="true"; SKIP_R2_CHECK="true"; shift ;;
      --skip-r2-check) SKIP_R2_CHECK="true"; shift ;;
      --dry-run-rootfs) DRY_RUN_ROOTFS="${2:?Brak katalogu dla --dry-run-rootfs}"; shift 2 ;;
      --binary) BINARY_PATH="${2:?Brak sciezki dla --binary}"; shift 2 ;;
      --base-image) BASE_IMAGE="${2:?Brak sciezki dla --base-image}"; shift 2 ;;
      --os-url) OS_URL="${2:?Brak URL dla --os-url}"; shift 2 ;;
      --cache-dir) CACHE_DIR="${2:?Brak sciezki dla --cache-dir}"; shift 2 ;;
      --output) OUTPUT_IMG="${2:?Brak sciezki dla --output}"; shift 2 ;;
      --flash) FLASH_DEVICE="${2:?Brak urzadzenia dla --flash}"; shift 2 ;;
      --account-id) CF_ACCOUNT_ID="${2:?Brak wartosci dla --account-id}"; shift 2 ;;
      --account-id-file)
        [[ -r "${2:-}" ]] || die "Nie mozna odczytac --account-id-file: ${2:-}"
        CF_ACCOUNT_ID="$(tr -d '\r\n' < "${2}")"
        shift 2
        ;;
      --r2-bucket) CF_R2_BUCKET="${2:?Brak wartosci dla --r2-bucket}"; shift 2 ;;
      --r2-access-key) CF_R2_ACCESS_KEY_ID="${2:?Brak wartosci dla --r2-access-key}"; shift 2 ;;
      --r2-access-key-file)
        [[ -r "${2:-}" ]] || die "Nie mozna odczytac --r2-access-key-file: ${2:-}"
        CF_R2_ACCESS_KEY_ID="$(tr -d '\r\n' < "${2}")"
        shift 2
        ;;
      --r2-secret-key) CF_R2_SECRET_ACCESS_KEY="${2:?Brak wartosci dla --r2-secret-key}"; shift 2 ;;
      --r2-secret-file)
        [[ -r "${2:-}" ]] || die "Nie mozna odczytac --r2-secret-file: ${2:-}"
        CF_R2_SECRET_ACCESS_KEY="$(tr -d '\r\n' < "${2}")"
        shift 2
        ;;
      --pdp-api-key) PKP_PDP_API_KEY="${2:?Brak wartosci dla --pdp-api-key}"; shift 2 ;;
      --pdp-api-key-file)
        [[ -r "${2:-}" ]] || die "Nie mozna odczytac --pdp-api-key-file: ${2:-}"
        PKP_PDP_API_KEY="$(tr -d '\r\n' < "${2}")"
        shift 2
        ;;
      --pdp-poll-secs) KILOMETR_PDP_POLL_SECS="${2:?Brak wartosci dla --pdp-poll-secs}"; shift 2 ;;
      --network) RPI_NETWORK_MODE="${2:?Brak wartosci dla --network}"; shift 2 ;;
      --wifi-ssid) WIFI_SSID="${2:?Brak wartosci dla --wifi-ssid}"; shift 2 ;;
      --wifi-psk) WIFI_PSK="${2:?Brak wartosci dla --wifi-psk}"; shift 2 ;;
      --wifi-psk-file)
        [[ -r "${2:-}" ]] || die "Nie mozna odczytac --wifi-psk-file: ${2:-}"
        WIFI_PSK="$(tr -d '\r\n' < "${2}")"
        shift 2
        ;;
      --wifi-country) WIFI_COUNTRY="${2:?Brak wartosci dla --wifi-country}"; shift 2 ;;
      --ssh-user) RPI_SSH_USER="${2:?Brak wartosci dla --ssh-user}"; shift 2 ;;
      --ssh-pubkey) RPI_SSH_PUBKEY_PATH="${2:?Brak wartosci dla --ssh-pubkey}"; shift 2 ;;
      --ssh-password) RPI_SSH_PASSWORD="${2:?Brak wartosci dla --ssh-password}"; shift 2 ;;
      --ssh-password-file)
        [[ -r "${2:-}" ]] || die "Nie mozna odczytac --ssh-password-file: ${2:-}"
        RPI_SSH_PASSWORD="$(tr -d '\r\n' < "${2}")"
        shift 2
        ;;
      --hostname) RPI_HOSTNAME="${2:?Brak wartosci dla --hostname}"; shift 2 ;;
      --cities) KILOMETR_ONLY_CITIES="${2:?Brak wartosci dla --cities}"; shift 2 ;;
      --live-interval) KILOMETR_R2_LIVE_INTERVAL_SECS="${2:?Brak wartosci dla --live-interval}"; shift 2 ;;
      --night-live-interval) KILOMETR_R2_NIGHT_LIVE_INTERVAL_SECS="${2:?Brak wartosci dla --night-live-interval}"; shift 2 ;;
      --auto-updates) RPI_AUTO_UPDATES="${2:?Brak wartosci dla --auto-updates}"; shift 2 ;;
      --update-repo) KILOMETR_UPDATE_REPO="${2:?Brak wartosci dla --update-repo}"; shift 2 ;;
      -h|--help) usage; exit 0 ;;
      *) die "Nieznana opcja: $1 (uzyj --help)" ;;
    esac
  done
}

strip_crlf() {
  printf '%s' "$1" | tr -d '\r\n'
}

prompt_value() {
  local label="$1"
  local default_val="$2"
  local out=""
  if [[ -n "$default_val" ]]; then
    read -r -p "${label} [${default_val}]: " out
    printf '%s' "${out:-$default_val}"
  else
    read -r -p "${label}: " out
    printf '%s' "$out"
  fi
}

prompt_secret() {
  local label="$1"
  local allow_empty="${2:-false}"
  local out=""
  while true; do
    read -rs -p "${label}: " out
    printf '\n' >&2
    if [[ -n "$out" || "$allow_empty" == "true" ]]; then
      printf '%s' "$out"
      return 0
    fi
    printf 'Pole nie moze byc puste. Sprobuj ponownie.\n' >&2
  done
}

run_interactive_wizard() {
  printf '\n=== Kreator obrazu Raspberry Pi 4B dla Kilometr ===\n\n'

  CF_ACCOUNT_ID="$(prompt_value "1. Cloudflare Account ID" "$CF_ACCOUNT_ID")"
  CF_R2_BUCKET="$(prompt_value "2. Nazwa bucketu R2" "$CF_R2_BUCKET")"
  CF_R2_ACCESS_KEY_ID="$(prompt_value "3. Cloudflare R2 Access Key ID" "$CF_R2_ACCESS_KEY_ID")"
  if [[ -z "$CF_R2_SECRET_ACCESS_KEY" ]]; then
    CF_R2_SECRET_ACCESS_KEY="$(prompt_secret "4. Cloudflare R2 Secret Access Key (wejscie ukryte)" "false")"
  else
    local change_secret=""
    read -r -p "4. Cloudflare R2 Secret Access Key juz ustawiony w srodowisku. Nadpisac? [t/N]: " change_secret
    if [[ "${change_secret,,}" == "t" || "${change_secret,,}" == "y" ]]; then
      CF_R2_SECRET_ACCESS_KEY="$(prompt_secret "   Nowy Cloudflare R2 Secret Access Key" "false")"
    fi
  fi

  if [[ -z "$PKP_PDP_API_KEY" ]]; then
    PKP_PDP_API_KEY="$(prompt_secret "5. Opcjonalny klucz PKP PLK PDP API (Enter aby pominac i uzywac wylacznie mkuran.pl)" "true")"
  else
    local change_pdp=""
    read -r -p "5. Klucz PKP PLK PDP API juz ustawiony w srodowisku. Nadpisac? [t/N]: " change_pdp
    if [[ "${change_pdp,,}" == "t" || "${change_pdp,,}" == "y" ]]; then
      PKP_PDP_API_KEY="$(prompt_secret "   Nowy klucz PKP PLK PDP API (Enter aby wyczyscic)" "true")"
    fi
  fi

  local check_ans=""
  if [[ "$SKIP_R2_CHECK" == "false" ]]; then
    read -r -p "6. Przetestowac polaczenie z R2 (oraz PDP API jesli podano klucz) przed budowa obrazu? [T/n]: " check_ans
    if [[ "${check_ans,,}" == "n" ]]; then
      SKIP_R2_CHECK="true"
    fi
  fi

  local net_ans=""
  net_ans="$(prompt_value "7. Siec: ethernet (DHCP, zalecane) lub wifi" "$RPI_NETWORK_MODE")"
  RPI_NETWORK_MODE="${net_ans,,}"
  if [[ "$RPI_NETWORK_MODE" == "wifi" ]]; then
    WIFI_SSID="$(prompt_value "   Nazwa sieci Wi-Fi (SSID)" "$WIFI_SSID")"
    if [[ -z "$WIFI_PSK" ]]; then
      WIFI_PSK="$(prompt_secret "   Haslo sieci Wi-Fi (PSK, wejscie ukryte)" "false")"
    fi
    WIFI_COUNTRY="$(prompt_value "   Kod kraju Wi-Fi (ISO 3166-1)" "$WIFI_COUNTRY")"
  fi

  RPI_SSH_USER="$(prompt_value "8. Nazwa konta SSH" "$RPI_SSH_USER")"
  RPI_HOSTNAME="$(prompt_value "   Hostname Raspberry Pi" "$RPI_HOSTNAME")"
  RPI_SSH_PUBKEY_PATH="$(prompt_value "   Sciezka do klucza publicznego SSH (puste aby pominac)" "$RPI_SSH_PUBKEY_PATH")"
  if [[ -z "$RPI_SSH_PASSWORD" ]]; then
    local pw_prompt="   Haslo uzytkownika ${RPI_SSH_USER} (Enter = zablokowane haslo, logowanie tylko kluczem SSH)"
    if [[ -z "$RPI_SSH_PUBKEY_PATH" ]]; then
      RPI_SSH_PASSWORD="$(prompt_secret "   Haslo uzytkownika ${RPI_SSH_USER} (wymagane, bo brak klucza SSH)" "false")"
    else
      RPI_SSH_PASSWORD="$(prompt_secret "$pw_prompt" "true")"
    fi
  fi

  KILOMETR_ONLY_CITIES="$(prompt_value "9. Zakres miast (lista CSV)" "$KILOMETR_ONLY_CITIES")"
  KILOMETR_R2_LIVE_INTERVAL_SECS="$(prompt_value "   Interwal Warstwy B w dzien [s]" "$KILOMETR_R2_LIVE_INTERVAL_SECS")"
  KILOMETR_R2_NIGHT_LIVE_INTERVAL_SECS="$(prompt_value "   Interwal Warstwy B w nocy [s]" "$KILOMETR_R2_NIGHT_LIVE_INTERVAL_SECS")"

  local upd_ans=""
  upd_ans="$(prompt_value "10. Auto-aktualizacje OS i binarki kilometr-api [true/false]" "$RPI_AUTO_UPDATES")"
  RPI_AUTO_UPDATES="${upd_ans,,}"
  if [[ "$RPI_AUTO_UPDATES" == "true" || "$RPI_AUTO_UPDATES" == "t" || "$RPI_AUTO_UPDATES" == "tak" || "$RPI_AUTO_UPDATES" == "y" ]]; then
    RPI_AUTO_UPDATES="true"
    KILOMETR_UPDATE_REPO="$(prompt_value "    Repozytorium GitHub Releases (owner/repo)" "$KILOMETR_UPDATE_REPO")"
  else
    RPI_AUTO_UPDATES="false"
  fi
}

validate_config() {
  CF_ACCOUNT_ID="$(strip_crlf "$CF_ACCOUNT_ID")"
  CF_R2_BUCKET="$(strip_crlf "$CF_R2_BUCKET")"
  CF_R2_ACCESS_KEY_ID="$(strip_crlf "$CF_R2_ACCESS_KEY_ID")"
  CF_R2_SECRET_ACCESS_KEY="$(strip_crlf "$CF_R2_SECRET_ACCESS_KEY")"
  PKP_PDP_API_KEY="$(strip_crlf "$PKP_PDP_API_KEY")"
  WIFI_SSID="$(strip_crlf "$WIFI_SSID")"
  WIFI_PSK="$(strip_crlf "$WIFI_PSK")"
  WIFI_COUNTRY="$(strip_crlf "${WIFI_COUNTRY^^}")"
  RPI_HOSTNAME="$(strip_crlf "$RPI_HOSTNAME")"
  RPI_SSH_USER="$(strip_crlf "$RPI_SSH_USER")"
  KILOMETR_UPDATE_REPO="$(strip_crlf "$KILOMETR_UPDATE_REPO")"

  if [[ "$DEFER_SECRETS" != "true" ]]; then
    [[ -n "$CF_ACCOUNT_ID" ]] || die "Wymagane jest CF_ACCOUNT_ID (--account-id)."
    [[ -n "$CF_R2_BUCKET" ]] || die "Wymagana jest nazwa bucketu CF_R2_BUCKET (--r2-bucket)."
    [[ -n "$CF_R2_ACCESS_KEY_ID" ]] || die "Wymagane jest CF_R2_ACCESS_KEY_ID (--r2-access-key)."
    [[ -n "$CF_R2_SECRET_ACCESS_KEY" ]] || die "Wymagane jest CF_R2_SECRET_ACCESS_KEY (--r2-secret-key)."
  fi

  [[ "$RPI_NETWORK_MODE" == "ethernet" || "$RPI_NETWORK_MODE" == "wifi" ]] \
    || die "Nieprawidlowy tryb sieci: ${RPI_NETWORK_MODE} (dozwolone: ethernet, wifi)."

  if [[ "$RPI_NETWORK_MODE" == "wifi" ]]; then
    [[ -n "$WIFI_SSID" ]] || die "W trybie wifi wymagany jest WIFI_SSID (--wifi-ssid)."
    [[ -n "$WIFI_PSK" ]] || die "W trybie wifi wymagane jest haslo WIFI_PSK (--wifi-psk)."
    [[ "$WIFI_COUNTRY" =~ ^[A-Z]{2}$ ]] || die "Kod kraju Wi-Fi musi miec 2 wielkie litery (np. PL)."
  fi

  [[ "$RPI_HOSTNAME" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$ ]] \
    || die "Nieprawidlowy hostname: ${RPI_HOSTNAME}."
  [[ "$RPI_SSH_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] \
    || die "Nieprawidlowa nazwa uzytkownika SSH: ${RPI_SSH_USER}."

  if [[ -n "$RPI_SSH_PUBKEY_PATH" && ! -f "$RPI_SSH_PUBKEY_PATH" ]]; then
    die "Nie znaleziono pliku klucza publicznego SSH: ${RPI_SSH_PUBKEY_PATH}."
  fi
  if [[ -z "$RPI_SSH_PUBKEY_PATH" && -z "$RPI_SSH_PASSWORD" ]]; then
    die "Podaj klucz publiczny SSH (--ssh-pubkey) albo haslo (--ssh-password), aby moc zalogowac sie na Pi."
  fi

  [[ "$KILOMETR_R2_LIVE_INTERVAL_SECS" =~ ^[0-9]+$ ]] || die "Nieprawidlowy interwal Warstwy B (dzien)."
  [[ "$KILOMETR_R2_NIGHT_LIVE_INTERVAL_SECS" =~ ^[0-9]+$ ]] || die "Nieprawidlowy interwal Warstwy B (noc)."
  [[ "$KILOMETR_PDP_POLL_SECS" =~ ^[0-9]+$ ]] || die "Nieprawidlowy interwal pollingu PDP API."
  [[ "$RPI_AUTO_UPDATES" == "true" || "$RPI_AUTO_UPDATES" == "false" ]] \
    || die "Wartosc --auto-updates musi wynosic true albo false."

  [[ -f "${REPO_ROOT}/backend/config/cities.json" ]] \
    || die "Brak pliku ${REPO_ROOT}/backend/config/cities.json."
}

verify_elf_aarch64() {
  local bin="$1"
  [[ -f "$bin" ]] || die "Brak pliku binarnego: ${bin}"
  local magic arch_bytes
  magic="$(od -An -tx1 -N6 "$bin" | tr -d ' \n')"
  arch_bytes="$(od -An -tx1 -j18 -N2 "$bin" | tr -d ' \n')"
  # 7f454c46 = ELF, 02 = 64-bit, 01 = little-endian, b700 = EM_AARCH64 (183)
  if [[ "$magic" != "7f454c460201" || "$arch_bytes" != "b700" ]]; then
    local info=""
    if command -v file >/dev/null 2>&1; then
      info=" ($(file -b "$bin"))"
    fi
    die "Binarka ${bin} nie jest plikiem ELF64 ARM aarch64${info}. Odrzucono, aby nie wgrac zlej architektury na Raspberry Pi 4B."
  fi
  # Ochrona przed binarkami zbudowanymi na NixOS (dynamiczny linker /nix/store/... nie istnieje na RPi OS).
  if command -v readelf >/dev/null 2>&1; then
    local interp=""
    interp="$(readelf -l "$bin" 2>/dev/null | sed -n 's/.*Requesting program interpreter: \([^]]*\).*/\1/p' | head -n1 || true)"
    if [[ -n "$interp" && "$interp" != "/lib/ld-linux-aarch64.so.1" && "$interp" != "/lib64/ld-linux-aarch64.so.1" ]]; then
      die "Binarka ${bin} wymaga niestandardowego interpretera ELF (${interp}), ktory nie istnieje na Raspberry Pi OS. Zbuduj ja przez Docker (backend/Dockerfile) albo statycznie (musl)."
    fi
  elif LC_ALL=C grep -aq '/nix/store/.*ld-linux' "$bin" 2>/dev/null; then
    die "Binarka ${bin} odwoluje sie do /nix/store i nie uruchomi sie na Raspberry Pi OS. Zbuduj ja przez Docker (backend/Dockerfile)."
  fi
}

BUILT_DOCKER_IMAGE=""

build_or_resolve_binary() {
  if [[ -n "$BINARY_PATH" ]]; then
    log "Weryfikacja wskazanej binarki: ${BINARY_PATH}"
    verify_elf_aarch64 "$BINARY_PATH"
    return 0
  fi

  local host_arch
  host_arch="$(uname -m)"

  # Preferuj Docker (backend/Dockerfile oparty o Debian Bookworm, glibc 2.36),
  # bo gwarantuje 100% zgodnosci ABI z Raspberry Pi OS Bookworm rowniez na NixOS i nowszych dystrybucjach.
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    local image_tag="kilometr-api-rpi-arm64:local"
    log "Budowanie binarki aarch64 przez Docker (backend/Dockerfile, zgodnosc z Debian Bookworm)..."
    if docker buildx version >/dev/null 2>&1; then
      docker buildx build --platform linux/arm64 --load -t "$image_tag" "${REPO_ROOT}/backend"
    else
      docker build --platform linux/arm64 -t "$image_tag" "${REPO_ROOT}/backend"
    fi
    BUILT_DOCKER_IMAGE="$image_tag"
    TMP_DOCKER_CONTAINER="$(docker create --platform linux/arm64 "$image_tag")"
    BINARY_PATH="${WORK_TMP_DIR}/kilometr-api-aarch64"
    docker cp "${TMP_DOCKER_CONTAINER}:/usr/local/bin/kilometr-api" "$BINARY_PATH"
    docker rm -f "$TMP_DOCKER_CONTAINER" >/dev/null 2>&1 || true
    TMP_DOCKER_CONTAINER=""
    chmod 0755 "$BINARY_PATH"
    verify_elf_aarch64 "$BINARY_PATH"
    return 0
  fi

  if [[ ! -e /etc/NIXOS ]] && [[ "$host_arch" == "aarch64" || "$host_arch" == "arm64" ]] && command -v cargo >/dev/null 2>&1; then
    log "Natywna kompilacja kilometr-api na hoscie ${host_arch} (cargo build --release)..."
    cargo build --release --manifest-path "${REPO_ROOT}/backend/Cargo.toml"
    BINARY_PATH="${REPO_ROOT}/backend/target/release/kilometr-api"
    verify_elf_aarch64 "$BINARY_PATH"
    return 0
  fi

  if [[ ! -e /etc/NIXOS ]] \
    && command -v cargo >/dev/null 2>&1 \
    && command -v aarch64-linux-gnu-gcc >/dev/null 2>&1 \
    && command -v rustup >/dev/null 2>&1 \
    && rustup target list --installed 2>/dev/null | grep -x "aarch64-unknown-linux-gnu" >/dev/null; then
    log "Cross-kompilacja kilometr-api dla aarch64-unknown-linux-gnu..."
    CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
    CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc \
      cargo build --release --target aarch64-unknown-linux-gnu --manifest-path "${REPO_ROOT}/backend/Cargo.toml"
    BINARY_PATH="${REPO_ROOT}/backend/target/aarch64-unknown-linux-gnu/release/kilometr-api"
    verify_elf_aarch64 "$BINARY_PATH"
    return 0
  fi

  die "Nie mozna zbudowac binarki aarch64 zgodnej z Debian Bookworm. Uruchom Docker, podaj --binary <sciezka> albo zbuduj na hoscie Debian/Ubuntu."
}

run_connectivity_checks() {
  if [[ "$SKIP_R2_CHECK" == "true" || -n "$DRY_RUN_ROOTFS" ]]; then
    return 0
  fi

  # 1. Sprawdzenie polaczenia z Cloudflare R2 (przez Docker gdy dostepny albo natywna binarke).
  local host_arch native_bin=""
  host_arch="$(uname -m)"
  if [[ -z "$BUILT_DOCKER_IMAGE" && ! -e /etc/NIXOS ]]; then
    if [[ "$host_arch" == "aarch64" || "$host_arch" == "arm64" ]]; then
      native_bin="$BINARY_PATH"
    elif [[ -x "${REPO_ROOT}/backend/target/release/kilometr-api" ]]; then
      native_bin="${REPO_ROOT}/backend/target/release/kilometr-api"
    fi
  fi

  local check_docker_img="$BUILT_DOCKER_IMAGE"
  if [[ -z "$check_docker_img" ]] && command -v docker >/dev/null 2>&1 && docker image inspect kilometr-api-rpi-arm64:local >/dev/null 2>&1; then
    check_docker_img="kilometr-api-rpi-arm64:local"
  fi

  if [[ -n "$check_docker_img" ]] && command -v docker >/dev/null 2>&1; then
    log "Testowanie polaczenia z Cloudflare R2 (${CF_R2_BUCKET}) przez --check-r2 (Docker)..."
    local r2_env_file="${WORK_TMP_DIR}/check-r2.env"
    (
      umask 077
      cat > "$r2_env_file" <<EOF
KILOMETR_R2_ACCOUNT_ID=${CF_ACCOUNT_ID}
KILOMETR_R2_BUCKET=${CF_R2_BUCKET}
KILOMETR_R2_ACCESS_KEY_ID=${CF_R2_ACCESS_KEY_ID}
KILOMETR_R2_SECRET_ACCESS_KEY=${CF_R2_SECRET_ACCESS_KEY}
KILOMETR_R2_ENDPOINT=https://${CF_ACCOUNT_ID}.r2.cloudflarestorage.com
EOF
    )
    if ! docker run --rm --platform linux/arm64 --env-file "$r2_env_file" "$check_docker_img" --check-r2; then
      rm -f "$r2_env_file"
      die "Test polaczenia z R2 nie powiodl sie. Sprawdz dane dostepowe lub uzyj --skip-r2-check."
    fi
    rm -f "$r2_env_file"
    log "Polaczenie z R2 zweryfikowane pomyslnie."
  elif [[ -n "$native_bin" ]]; then
    log "Testowanie polaczenia z Cloudflare R2 (${CF_R2_BUCKET}) przez --check-r2..."
    if ! KILOMETR_R2_ACCOUNT_ID="$CF_ACCOUNT_ID" \
      KILOMETR_R2_BUCKET="$CF_R2_BUCKET" \
      KILOMETR_R2_ACCESS_KEY_ID="$CF_R2_ACCESS_KEY_ID" \
      KILOMETR_R2_SECRET_ACCESS_KEY="$CF_R2_SECRET_ACCESS_KEY" \
      KILOMETR_R2_ENDPOINT="https://${CF_ACCOUNT_ID}.r2.cloudflarestorage.com" \
      "$native_bin" --check-r2; then
      die "Test polaczenia z R2 nie powiodl sie. Sprawdz dane dostepowe lub uzyj --skip-r2-check."
    fi
    log "Polaczenie z R2 zweryfikowane pomyslnie."
  else
    log "Pomijam uruchomienie --check-r2 na hoscie ${host_arch} (binarka jest zbudowana pod aarch64)."
  fi

  # 2. Sprawdzenie opcjonalnego klucza PKP PLK PDP API (klucz przekazywany przez stdin do curl).
  if [[ -n "$PKP_PDP_API_KEY" ]]; then
    if command -v curl >/dev/null 2>&1; then
      log "Testowanie klucza PKP PLK PDP API (GET /api/v1/data-version)..."
      local escaped_key http_code
      escaped_key="${PKP_PDP_API_KEY//\\/\\\\}"
      escaped_key="${escaped_key//\"/\\\"}"
      http_code="$(printf 'header = "X-API-Key: %s"\n' "$escaped_key" \
        | curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 6 --max-time 10 --config - \
          "https://pdp-api.plk-sa.pl/api/v1/data-version" 2>/dev/null || echo "000")"
      case "$http_code" in
        200)
          log "Klucz PKP PLK PDP API zostal zaakceptowany (HTTP 200)."
          ;;
        401|403)
          warn "PKP PLK PDP API odrzucilo podany klucz (HTTP ${http_code})."
          if [[ "$NON_INTERACTIVE" == "true" ]]; then
            die "Walidacja klucza PKP PLK PDP API nie powiodla sie (HTTP ${http_code}). Uzyj --skip-r2-check aby pominac."
          fi
          local cont=""
          read -r -p "Kontynuowac mimo bledu autoryzacji PKP PLK PDP API? [t/N]: " cont
          [[ "${cont,,}" == "t" || "${cont,,}" == "y" ]] || die "Przerwano na zyczenie uzytkownika."
          ;;
        *)
          warn "Nie udalo sie zweryfikowac PKP PLK PDP API (HTTP ${http_code}). Kontynuuje budowe obrazu."
          ;;
      esac
    else
      warn "Brak curl w systemie; pomijam test klucza PKP PLK PDP API."
    fi
  fi
}

generate_password_hash() {
  local raw_password="$1"
  if command -v openssl >/dev/null 2>&1; then
    printf '%s\n' "$raw_password" | openssl passwd -6 -stdin
    return 0
  fi
  if command -v mkpasswd >/dev/null 2>&1; then
    printf '%s\n' "$raw_password" | mkpasswd -m sha-512 --stdin
    return 0
  fi
  if command -v perl >/dev/null 2>&1; then
    printf '%s' "$raw_password" | perl -e '
      local $/;
      my $pw = <STDIN>;
      my @c = (".", "/", 0..9, "A".."Z", "a".."z");
      my $salt = join "", map { $c[int(rand(@c))] } 1..16;
      my $h = crypt($pw, "\$6\$" . $salt);
      die "crypt SHA-512 niedostepny" unless defined($h) && $h =~ /^\$6\$/;
      print "$h\n";
    '
    return 0
  fi
  die "Wymagane jest narzedzie openssl, mkpasswd albo perl (SHA-512 crypt) do wygenerowania hasha dla userconf.txt."
}

generate_random_password() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 24 | tr -d '\r\n'
  else
    # Staly odczyt z dd eliminuje SIGPIPE (141) przy wlaczonym set -o pipefail.
    dd if=/dev/urandom bs=256 count=1 2>/dev/null | LC_ALL=C tr -dc 'A-Za-z0-9' | cut -c1-32
  fi
}

generate_wifi_uuid() {
  local seed="kilometr-wifi:${WIFI_SSID}"
  if command -v sha256sum >/dev/null 2>&1; then
    local hex
    hex="$(printf '%s' "$seed" | sha256sum | awk '{print $1}')"
    printf '%s-%s-4%s-8%s-%s\n' \
      "${hex:0:8}" "${hex:8:4}" "${hex:13:3}" "${hex:17:3}" "${hex:20:12}"
  elif command -v uuidgen >/dev/null 2>&1; then
    uuidgen
  else
    printf '4b696c6f-6d65-4472-8050-695769466931\n'
  fi
}

update_boot_config_txt() {
  local cfg="$1"
  local tmp="${WORK_TMP_DIR}/config.txt.new"
  if [[ -f "$cfg" ]]; then
    awk '
      /^# kilometr-rpi-begin$/ { skip=1; next }
      /^# kilometr-rpi-end$/ { skip=0; next }
      !skip { print }
    ' "$cfg" > "$tmp"
  else
    : > "$tmp"
  fi
  cat >> "$tmp" <<'EOF'

# kilometr-rpi-begin
dtparam=watchdog=on
dtoverlay=disable-bt
dtparam=audio=off
gpu_mem=16
# kilometr-rpi-end
EOF
  cp -f "$tmp" "$cfg"
}

update_rootfs_fstab() {
  local fstab="$1"
  local tmp="${WORK_TMP_DIR}/fstab.new"

  if [[ ! -f "$fstab" ]]; then
    cat > "$fstab" <<'EOF'
proc            /proc           proc    defaults          0       0
PARTUUID=00000000-01  /boot/firmware  vfat    defaults          0       2
PARTUUID=00000000-02  /               ext4    defaults,noatime  0       1
EOF
  fi

  awk '
    BEGIN { has_tmp=0; has_var_log=0 }
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { print; next }
    {
      if ($2 == "/") {
        opts = $4
        if (opts !~ /(^|,)noatime(,|$)/) opts = opts ",noatime"
        if (opts !~ /(^|,)commit=[0-9]+(,|$)/) opts = opts ",commit=60"
        $4 = opts
      }
      if ($2 == "/tmp") has_tmp = 1
      if ($2 == "/var/log") has_var_log = 1
      print $1 "\t" $2 "\t" $3 "\t" $4 "\t" $5 "\t" $6
    }
    END {
      if (!has_tmp) {
        print "tmpfs\t/tmp\ttmpfs\tdefaults,noatime,nosuid,nodev,size=256m\t0\t0"
      }
      if (!has_var_log) {
        print "tmpfs\t/var/log\ttmpfs\tdefaults,noatime,nosuid,nodev,mode=0755,size=64m\t0\t0"
      }
    }
  ' "$fstab" > "$tmp"
  cp -f "$tmp" "$fstab"
  chmod 0644 "$fstab"
}

populate_bootfs() {
  local boot_dir="$1"
  mkdir -p "$boot_dir"

  # Wlaczenie SSH na starcie.
  : > "${boot_dir}/ssh"

  # Konfiguracja uzytkownika w userconf.txt (hash SHA-512).
  local effective_pw="$RPI_SSH_PASSWORD"
  if [[ -z "$effective_pw" ]]; then
    effective_pw="$(generate_random_password)"
  fi
  local pw_hash
  pw_hash="$(generate_password_hash "$effective_pw")"
  (
    umask 077
    printf '%s:%s\n' "$RPI_SSH_USER" "$pw_hash" > "${boot_dir}/userconf.txt"
  )
  chmod 0600 "${boot_dir}/userconf.txt" 2>/dev/null || true

  # Dopisanie opcji energooszczednosci i sprzetowego watchdoga w config.txt.
  # Oryginalny plik cmdline.txt (z PARTUUID) pozostaje nietkniety dla bootowania USB 3.0.
  update_boot_config_txt "${boot_dir}/config.txt"

  if [[ "$DEFER_SECRETS" == "true" ]]; then
    cat > "${boot_dir}/kilometr-secrets.env" <<EOF
# Wypelnij klucze przed pierwszym uruchomieniem Raspberry Pi 4B i zapisz plik.
# Przy starcie Pi automatycznie przeniesie je do /etc/kilometr/env (chmod 600)
# i bezpiecznie usunie ten plik z partycji bootfs.

# Wymagane: Cloudflare R2 (uprawnienie Object Read & Write na bucket ${CF_R2_BUCKET})
KILOMETR_R2_ACCOUNT_ID=
KILOMETR_R2_BUCKET=${CF_R2_BUCKET}
KILOMETR_R2_ACCESS_KEY_ID=
KILOMETR_R2_SECRET_ACCESS_KEY=

# Opcjonalne: oficjalne API PKP PLK (https://pdp-api.plk-sa.pl)
# Pozostaw puste, aby korzystac z fallbacku mkuran.pl
KILOMETR_PDP_API_KEY=

# Opcjonalne: Wi-Fi (pozostaw puste, jesli Pi jest podlaczone kablem Ethernet)
WIFI_SSID=
WIFI_PSK=
WIFI_COUNTRY=PL
EOF
  fi
}

populate_rootfs() {
  local root_dir="$1"
  mkdir -p \
    "${root_dir}/usr/local/bin" \
    "${root_dir}/usr/local/sbin" \
    "${root_dir}/etc/kilometr" \
    "${root_dir}/etc/systemd/system" \
    "${root_dir}/etc/systemd/system/multi-user.target.wants" \
    "${root_dir}/etc/systemd/system/timers.target.wants" \
    "${root_dir}/etc/systemd/system.conf.d" \
    "${root_dir}/etc/systemd/journald.conf.d" \
    "${root_dir}/etc/apt/apt.conf.d" \
    "${root_dir}/etc/NetworkManager/system-connections" \
    "${root_dir}/etc/modprobe.d" \
    "${root_dir}/var/lib/kilometr"

  # 1. Binarka kilometr-api oraz rejestr miast.
  install -m 0755 "$BINARY_PATH" "${root_dir}/usr/local/bin/kilometr-api"
  install -m 0644 "${REPO_ROOT}/backend/config/cities.json" "${root_dir}/etc/kilometr/cities.json"

  # 2. Plik zmiennych srodowiskowych /etc/kilometr/env (uprawnienia 0600, sekrety nigdy nie logowane).
  (
    umask 077
    {
      printf 'KILOMETR_HOST=127.0.0.1\n'
      printf 'KILOMETR_PORT=8080\n'
      printf 'KILOMETR_DB_PATH=/var/lib/kilometr/kilometr-delays.db\n'
      printf 'KILOMETR_CITIES_PATH=/etc/kilometr/cities.json\n'
      printf 'KILOMETR_ONLY_CITIES=%s\n' "$KILOMETR_ONLY_CITIES"
      printf 'KILOMETR_TIER1_POLL_SECS=45\n'
      printf 'KILOMETR_RAIL_POLL_SECS=120\n'
      printf 'KILOMETR_FLUSH_INTERVAL_SECS=120\n'
      printf 'KILOMETR_RAW_RETENTION_HOURS=6\n'
      printf 'KILOMETR_STORE_RAW_OBSERVATIONS=false\n'
      printf 'KILOMETR_MAX_DB_SIZE_MB=2048\n'
      printf 'KILOMETR_R2_BUCKET=%s\n' "$CF_R2_BUCKET"
      if [[ -n "$CF_ACCOUNT_ID" && -n "$CF_R2_ACCESS_KEY_ID" && -n "$CF_R2_SECRET_ACCESS_KEY" ]]; then
        printf 'KILOMETR_R2_ACCOUNT_ID=%s\n' "$CF_ACCOUNT_ID"
        printf 'KILOMETR_R2_ACCESS_KEY_ID=%s\n' "$CF_R2_ACCESS_KEY_ID"
        printf 'KILOMETR_R2_SECRET_ACCESS_KEY=%s\n' "$CF_R2_SECRET_ACCESS_KEY"
        printf 'KILOMETR_R2_ENDPOINT=https://%s.r2.cloudflarestorage.com\n' "$CF_ACCOUNT_ID"
      fi
      printf 'KILOMETR_R2_LIVE_INTERVAL_SECS=%s\n' "$KILOMETR_R2_LIVE_INTERVAL_SECS"
      printf 'KILOMETR_R2_NIGHT_LIVE_INTERVAL_SECS=%s\n' "$KILOMETR_R2_NIGHT_LIVE_INTERVAL_SECS"
      printf 'KILOMETR_R2_PROFILE_INTERVAL_SECS=21600\n'
      printf 'KILOMETR_R2_HEALTH_INTERVAL_SECS=300\n'
      printf 'KILOMETR_R2_BACKUP_INTERVAL_HOURS=24\n'
      if [[ -n "$PKP_PDP_API_KEY" ]]; then
        printf 'KILOMETR_PDP_API_KEY=%s\n' "$PKP_PDP_API_KEY"
        printf 'KILOMETR_PDP_POLL_SECS=%s\n' "$KILOMETR_PDP_POLL_SECS"
      fi
      printf 'RUST_LOG=kilometr_api=info,tower_http=warn\n'
    } > "${root_dir}/etc/kilometr/env"
  )
  chmod 0600 "${root_dir}/etc/kilometr/env"

  # 3. Konfiguracja auto-updatera oraz firstboot.
  cat > "${root_dir}/etc/kilometr/updater.conf" <<EOF
AUTO_UPDATE_ENABLED="${RPI_AUTO_UPDATES}"
KILOMETR_UPDATE_REPO="${KILOMETR_UPDATE_REPO}"
KILOMETR_TAG_PREFIX="backend-v"
KILOMETR_RELEASES_API_URL="https://api.github.com/repos/${KILOMETR_UPDATE_REPO}/releases?per_page=20"
EOF
  chmod 0644 "${root_dir}/etc/kilometr/updater.conf"

  local ssh_key_only="false"
  if [[ -n "$RPI_SSH_PUBKEY_PATH" && -z "$RPI_SSH_PASSWORD" ]]; then
    ssh_key_only="true"
  fi
  cat > "${root_dir}/etc/kilometr/firstboot.conf" <<EOF
SSH_USER="${RPI_SSH_USER}"
SSH_KEY_ONLY="${ssh_key_only}"
AUTO_UPDATES="${RPI_AUTO_UPDATES}"
NETWORK_MODE="${RPI_NETWORK_MODE}"
EOF
  chmod 0644 "${root_dir}/etc/kilometr/firstboot.conf"

  # 4. Klucz publiczny SSH (instalowany bezposrednio oraz dopinany przez firstboot po userconfig).
  if [[ -n "$RPI_SSH_PUBKEY_PATH" ]]; then
    install -m 0644 "$RPI_SSH_PUBKEY_PATH" "${root_dir}/etc/kilometr/ssh_authorized_keys"
    mkdir -p "${root_dir}/home/${RPI_SSH_USER}/.ssh"
    chmod 0700 "${root_dir}/home/${RPI_SSH_USER}/.ssh"
    install -m 0600 "$RPI_SSH_PUBKEY_PATH" "${root_dir}/home/${RPI_SSH_USER}/.ssh/authorized_keys"
  fi

  # 5. Hostname i /etc/hosts.
  printf '%s\n' "$RPI_HOSTNAME" > "${root_dir}/etc/hostname"
  chmod 0644 "${root_dir}/etc/hostname"
  if [[ -f "${root_dir}/etc/hosts" ]]; then
    if grep -qE '^127\.0\.1\.1[[:space:]]' "${root_dir}/etc/hosts"; then
      sed -i -E "s/^127\.0\.1\.1[[:space:]].*$/127.0.1.1\t${RPI_HOSTNAME}/" "${root_dir}/etc/hosts"
    else
      printf '127.0.1.1\t%s\n' "$RPI_HOSTNAME" >> "${root_dir}/etc/hosts"
    fi
  else
    cat > "${root_dir}/etc/hosts" <<EOF
127.0.0.1	localhost
::1		localhost ip6-localhost ip6-loopback
127.0.1.1	${RPI_HOSTNAME}
EOF
  fi
  chmod 0644 "${root_dir}/etc/hosts"

  # 6. Konfiguracja Wi-Fi NetworkManager (jesli wybrano tryb wifi).
  if [[ "$RPI_NETWORK_MODE" == "wifi" ]]; then
    local wifi_uuid
    wifi_uuid="$(generate_wifi_uuid)"
    (
      umask 077
      cat > "${root_dir}/etc/NetworkManager/system-connections/kilometr-wifi.nmconnection" <<EOF
[connection]
id=kilometr-wifi
uuid=${wifi_uuid}
type=wifi
autoconnect=true
autoconnect-priority=100

[wifi]
mode=infrastructure
ssid=${WIFI_SSID}

[wifi-security]
key-mgmt=wpa-psk
psk=${WIFI_PSK}

[ipv4]
method=auto

[ipv6]
addr-gen-mode=default
method=auto
EOF
    )
    chmod 0600 "${root_dir}/etc/NetworkManager/system-connections/kilometr-wifi.nmconnection"
    printf 'options cfg80211 ieee80211_regdom=%s\n' "$WIFI_COUNTRY" > "${root_dir}/etc/modprobe.d/cfg80211.conf"
    chmod 0644 "${root_dir}/etc/modprobe.d/cfg80211.conf"
  fi

  # 7. Skrypty runtime w /usr/local/sbin/.
  install -m 0755 "${SCRIPT_DIR}/scripts/kilometr-import-secrets.sh" "${root_dir}/usr/local/sbin/kilometr-import-secrets.sh"
  install -m 0755 "${SCRIPT_DIR}/scripts/kilometr-firstboot.sh" "${root_dir}/usr/local/sbin/kilometr-firstboot.sh"
  install -m 0755 "${SCRIPT_DIR}/scripts/kilometr-watchdog.sh" "${root_dir}/usr/local/sbin/kilometr-watchdog.sh"
  install -m 0755 "${SCRIPT_DIR}/scripts/kilometr-updater.sh" "${root_dir}/usr/local/sbin/kilometr-updater.sh"

  # 8. Konfiguracja niezawodnosci i ochrony pamieci flash (watchdog, journald, fstab, apt).
  cat > "${root_dir}/etc/systemd/system.conf.d/99-kilometr-watchdog.conf" <<'EOF'
[Manager]
RuntimeWatchdogSec=15s
RebootWatchdogSec=2min
EOF
  chmod 0644 "${root_dir}/etc/systemd/system.conf.d/99-kilometr-watchdog.conf"

  cat > "${root_dir}/etc/systemd/journald.conf.d/99-kilometr.conf" <<'EOF'
[Journal]
Storage=volatile
RuntimeMaxUse=64M
Compress=yes
EOF
  chmod 0644 "${root_dir}/etc/systemd/journald.conf.d/99-kilometr.conf"

  update_rootfs_fstab "${root_dir}/etc/fstab"

  local apt_flag="0"
  local apt_reboot="false"
  if [[ "$RPI_AUTO_UPDATES" == "true" ]]; then
    apt_flag="1"
    apt_reboot="true"
  fi
  cat > "${root_dir}/etc/apt/apt.conf.d/51kilometr-unattended" <<EOF
APT::Periodic::Update-Package-Lists "${apt_flag}";
APT::Periodic::Unattended-Upgrade "${apt_flag}";
APT::Periodic::AutocleanInterval "7";
Unattended-Upgrade::Automatic-Reboot "${apt_reboot}";
Unattended-Upgrade::Automatic-Reboot-Time "04:30";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
EOF
  chmod 0644 "${root_dir}/etc/apt/apt.conf.d/51kilometr-unattended"

  # 9. Jednostki systemd oraz symlinki aktywujace uslugi i timery przy starcie.
  local unit
  for unit in \
    kilometr-import-secrets.service \
    kilometr-firstboot.service \
    kilometr-api.service \
    kilometr-watchdog.service \
    kilometr-watchdog.timer \
    kilometr-updater.service \
    kilometr-updater.timer; do
    install -m 0644 "${SCRIPT_DIR}/systemd/${unit}" "${root_dir}/etc/systemd/system/${unit}"
  done

  ln -sf /etc/systemd/system/kilometr-import-secrets.service \
    "${root_dir}/etc/systemd/system/multi-user.target.wants/kilometr-import-secrets.service"
  ln -sf /etc/systemd/system/kilometr-firstboot.service \
    "${root_dir}/etc/systemd/system/multi-user.target.wants/kilometr-firstboot.service"
  ln -sf /etc/systemd/system/kilometr-api.service \
    "${root_dir}/etc/systemd/system/multi-user.target.wants/kilometr-api.service"
  ln -sf /etc/systemd/system/kilometr-watchdog.timer \
    "${root_dir}/etc/systemd/system/timers.target.wants/kilometr-watchdog.timer"
  if [[ "$RPI_AUTO_UPDATES" == "true" ]]; then
    ln -sf /etc/systemd/system/kilometr-updater.timer \
      "${root_dir}/etc/systemd/system/timers.target.wants/kilometr-updater.timer"
  else
    rm -f "${root_dir}/etc/systemd/system/timers.target.wants/kilometr-updater.timer"
  fi
}

prepare_base_image() {
  local target_img="$1"
  mkdir -p "$(dirname "$target_img")"

  if [[ -n "$BASE_IMAGE" ]]; then
    [[ -f "$BASE_IMAGE" ]] || die "Nie znaleziono obrazu bazowego: ${BASE_IMAGE}"
    if [[ "$BASE_IMAGE" == *.xz ]]; then
      command -v xz >/dev/null 2>&1 || die "Brak narzedzia xz do rozpakowania ${BASE_IMAGE}."
      log "Rozpakowywanie lokalnego obrazu ${BASE_IMAGE}..."
      xz -dc "$BASE_IMAGE" > "$target_img"
    else
      log "Kopiowanie lokalnego obrazu ${BASE_IMAGE}..."
      cp -f "$BASE_IMAGE" "$target_img"
    fi
    return 0
  fi

  command -v curl >/dev/null 2>&1 || die "Brak curl do pobrania obrazu bazowego RPi OS."
  command -v xz >/dev/null 2>&1 || die "Brak narzedzia xz do rozpakowania obrazu bazowego RPi OS."
  command -v sha256sum >/dev/null 2>&1 || die "Brak sha256sum do weryfikacji obrazu bazowego."

  mkdir -p "$CACHE_DIR"
  local filename cached_xz cached_sha
  filename="$(basename "$OS_URL")"
  cached_xz="${CACHE_DIR}/${filename}"
  cached_sha="${cached_xz}.sha256"

  if [[ ! -f "$cached_sha" ]]; then
    log "Pobieranie sumy kontrolnej ${OS_URL}.sha256..."
    curl -fSL --retry 3 "${OS_URL}.sha256" -o "${cached_sha}.tmp"
    mv -f "${cached_sha}.tmp" "$cached_sha"
  fi

  if [[ ! -f "$cached_xz" ]]; then
    log "Pobieranie obrazu bazowego Raspberry Pi OS Lite 64-bit Bookworm do ${cached_xz}..."
    curl -fSL --retry 3 "$OS_URL" -o "${cached_xz}.tmp"
    mv -f "${cached_xz}.tmp" "$cached_xz"
  else
    log "Uzywam obrazu bazowego z cache: ${cached_xz}"
  fi

  log "Weryfikacja sumy kontrolnej SHA-256 obrazu bazowego..."
  if ! (cd "$CACHE_DIR" && sha256sum -c "$(basename "$cached_sha")"); then
    rm -f "$cached_xz" "$cached_sha"
    die "Suma kontrolna obrazu bazowego nie zgadza sie! Usunieto uszkodzony plik z cache."
  fi

  log "Rozpakowywanie obrazu bazowego do ${target_img}..."
  xz -dc "$cached_xz" > "$target_img"
}

inject_into_image() {
  local img="$1"
  [[ "$EUID" -eq 0 ]] || die "Montowanie obrazu .img wymaga uprawnien root (uruchom z sudo lub uzyj --dry-run-rootfs)."
  command -v losetup >/dev/null 2>&1 || die "Brak narzedzia losetup."
  command -v mount >/dev/null 2>&1 || die "Brak narzedzia mount."

  MNT_BOOT="${WORK_TMP_DIR}/mnt-boot"
  MNT_ROOT="${WORK_TMP_DIR}/mnt-root"
  mkdir -p "$MNT_BOOT" "$MNT_ROOT"

  log "Podpinanie obrazu ${img} przez losetup --partscan..."
  LOOP_DEV="$(losetup --find --show --partscan "$img")"
  if command -v udevadm >/dev/null 2>&1; then
    udevadm settle --timeout=10 || true
  fi
  local wait_i
  for wait_i in 1 2 3 4 5; do
    [[ -b "${LOOP_DEV}p1" && -b "${LOOP_DEV}p2" ]] && break
    sleep 1
  done
  [[ -b "${LOOP_DEV}p1" && -b "${LOOP_DEV}p2" ]] \
    || die "Nie wykryto partycji ${LOOP_DEV}p1 i ${LOOP_DEV}p2 w obrazie ${img}."

  mount "${LOOP_DEV}p1" "$MNT_BOOT"
  mount "${LOOP_DEV}p2" "$MNT_ROOT"

  log "Wstrzykiwanie konfiguracji do partycji bootfs (p1) i rootfs (p2)..."
  populate_bootfs "$MNT_BOOT"
  populate_rootfs "$MNT_ROOT"

  sync
  umount "$MNT_BOOT"
  umount "$MNT_ROOT"
  losetup -d "$LOOP_DEV"
  LOOP_DEV=""
  log "Obraz gotowy: ${img}"
}

flash_to_device() {
  local img="$1"
  local dev="$2"
  [[ "$EUID" -eq 0 ]] || die "Zapis --flash wymaga uprawnien root (sudo)."
  [[ "$NON_INTERACTIVE" != "true" ]] || die "Tryb --flash wymaga interaktywnego potwierdzenia urzadzenia docelowego."
  [[ -b "$dev" ]] || die "Sciezka ${dev} nie jest urzadzeniem blokowym."

  local dev_type
  dev_type="$(lsblk -dn -o TYPE "$dev" 2>/dev/null | tr -d '[:space:]')"
  [[ "$dev_type" == "disk" ]] || die "${dev} ma typ '${dev_type}', a wymagany jest caly dysk (disk), nie partycja."

  local mounted_sys
  mounted_sys="$(lsblk -nr -o MOUNTPOINT "$dev" 2>/dev/null | grep -E '^(/|/boot|/boot/efi|/home|/nix)$' || true)"
  [[ -z "$mounted_sys" ]] || die "Odrzucono ${dev}: zawiera zamontowana partycje systemowa (${mounted_sys})."

  local rm_flag tran_val
  rm_flag="$(lsblk -dn -o RM "$dev" 2>/dev/null | tr -d '[:space:]')"
  tran_val="$(lsblk -dn -o TRAN "$dev" 2>/dev/null | tr -d '[:space:]')"
  if [[ "$rm_flag" != "1" && "$tran_val" != "usb" && "$tran_val" != "mmc" ]]; then
    die "Odrzucono ${dev}: nie wyglada na nosnik wymienny USB/MMC (RM=${rm_flag}, TRAN=${tran_val})."
  fi

  printf '\nDocelowe urzadzenie do nadpisania:\n'
  lsblk -o NAME,MODEL,SIZE,TRAN,RM,MOUNTPOINTS "$dev"
  printf '\nUWAGA: wszystkie dane na %s zostana trwale usuniete.\n' "$dev"
  local confirm=""
  read -r -p "Aby potwierdzic, wpisz dokladna sciezke urzadzenia (${dev}): " confirm
  [[ "$confirm" == "$dev" ]] || die "Potwierdzenie nie pasuje. Zapis przerwany."

  # Odmontuj ewentualne automatycznie zamontowane partycje nosnika.
  local part
  while IFS= read -r part; do
    [[ -n "$part" ]] && umount "$part" 2>/dev/null || true
  done < <(lsblk -nr -o PATH,MOUNTPOINT "$dev" | awk '$2 != "" {print $1}')

  log "Zapisywanie obrazu na ${dev} (dd bs=4M status=progress conv=fsync)..."
  dd if="$img" of="$dev" bs=4M status=progress conv=fsync
  sync
  log "Zapis na ${dev} zakonczony. Mozesz bezpiecznie odlaczyc nosnik i podlaczyc go do Raspberry Pi 4B."
}

main() {
  parse_args "$@"
  WORK_TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kilometr-rpi-build.XXXXXX")"

  if [[ "$NON_INTERACTIVE" != "true" ]]; then
    run_interactive_wizard
  fi

  validate_config
  build_or_resolve_binary
  run_connectivity_checks

  if [[ -n "$DRY_RUN_ROOTFS" ]]; then
    log "Tryb --dry-run-rootfs: generowanie drzewa boot/ i rootfs/ w ${DRY_RUN_ROOTFS}"
    mkdir -p "${DRY_RUN_ROOTFS}/boot" "${DRY_RUN_ROOTFS}/rootfs"
    populate_bootfs "${DRY_RUN_ROOTFS}/boot"
    populate_rootfs "${DRY_RUN_ROOTFS}/rootfs"
    log "Dry-run zakonczony pomyslnie w ${DRY_RUN_ROOTFS}."
    exit 0
  fi

  if [[ -z "$OUTPUT_IMG" ]]; then
    OUTPUT_IMG="${SCRIPT_DIR}/out/kilometr-rpi4b-${RPI_HOSTNAME}-$(date '+%Y%m%d').img"
  fi

  prepare_base_image "$OUTPUT_IMG"
  inject_into_image "$OUTPUT_IMG"

  if [[ -n "$FLASH_DEVICE" ]]; then
    flash_to_device "$OUTPUT_IMG" "$FLASH_DEVICE"
  else
    printf '\nObraz gotowy do wgrania: %s\n' "$OUTPUT_IMG"
    printf 'Przykladowa komenda zapisu na pendrive Samsung USB 3.0 lub karte microSD (podmien /dev/sdX):\n'
    printf '  lsblk -o NAME,MODEL,SIZE,TRAN,RM\n'
    printf '  sudo dd if="%s" of=/dev/sdX bs=4M status=progress conv=fsync && sync\n' "$OUTPUT_IMG"
  fi
}

main "$@"
