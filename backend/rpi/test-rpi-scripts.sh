#!/usr/bin/env bash
set -euo pipefail

# Testy automatyczne zestawu backend/rpi/ (bez sudo, losetup i bez sieci).
# Sprawdzaja skladnie bash, tryb --dry-run-rootfs (Ethernet, Wi-Fi, PDP API),
# uprawnienia sekretow (0600), walidacje ELF aarch64 oraz brak myslnikow zdaniowych.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kilometr-rpi-test.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

fail() {
  printf '[FAIL] %s\n' "$*" >&2
  exit 1
}

pass() {
  printf '[PASS] %s\n' "$*"
}

assert_file_exists() {
  [[ -f "$1" ]] || fail "Brak oczekiwanego pliku: $1"
}

assert_mode() {
  local path="$1"
  local expected="$2"
  local actual
  actual="$(stat -c '%a' "$path")"
  [[ "$actual" == "$expected" ]] || fail "Nieprawidlowe uprawnienia ${path}: oczekiwano ${expected}, jest ${actual}"
}

assert_contains() {
  local path="$1"
  local needle="$2"
  grep -qF "$needle" "$path" || fail "Plik ${path} nie zawiera oczekiwanego wpisu: ${needle}"
}

assert_not_contains() {
  local path="$1"
  local needle="$2"
  if grep -qF "$needle" "$path"; then
    fail "Plik ${path} nie powinien zawierac: ${needle}"
  fi
}

# Tworzy minimalny 64-bajtowy naglowek ELF64 dla zadanej architektury (b7=aarch64, 3e=x86_64).
make_mock_elf() {
  local out="$1"
  local machine_byte="$2"
  {
    printf "\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x02\x00\x${machine_byte}\x00"
    dd if=/dev/zero bs=44 count=1 2>/dev/null
  } > "$out"
  chmod 0755 "$out"
}

# 1. Sprawdzenie skladni bash -n wszystkich skryptow w backend/rpi/.
for sh_file in \
  "${SCRIPT_DIR}/build-image.sh" \
  "${SCRIPT_DIR}/test-rpi-scripts.sh" \
  "${SCRIPT_DIR}/scripts/kilometr-firstboot.sh" \
  "${SCRIPT_DIR}/scripts/kilometr-watchdog.sh" \
  "${SCRIPT_DIR}/scripts/kilometr-updater.sh"; do
  bash -n "$sh_file" || fail "Blad skladni bash w ${sh_file}"
done
pass "Skladnia bash -n poprawna dla wszystkich skryptow"

# 2. Sprawdzenie zakazu myslnikow zdaniowych (U+2014, U+2013 oraz ' - ' w README).
EM_DASH="$(printf '\xe2\x80\x94')"
EN_DASH="$(printf '\xe2\x80\x93')"
CHECK_FILES=(
  "${SCRIPT_DIR}/build-image.sh"
  "${SCRIPT_DIR}/test-rpi-scripts.sh"
  "${SCRIPT_DIR}/README.md"
  "${SCRIPT_DIR}/scripts/kilometr-firstboot.sh"
  "${SCRIPT_DIR}/scripts/kilometr-watchdog.sh"
  "${SCRIPT_DIR}/scripts/kilometr-updater.sh"
  "${SCRIPT_DIR}/systemd/kilometr-firstboot.service"
  "${SCRIPT_DIR}/systemd/kilometr-api.service"
  "${SCRIPT_DIR}/systemd/kilometr-watchdog.service"
  "${SCRIPT_DIR}/systemd/kilometr-watchdog.timer"
  "${SCRIPT_DIR}/systemd/kilometr-updater.service"
  "${SCRIPT_DIR}/systemd/kilometr-updater.timer"
)
if [[ -f "${REPO_ROOT}/.github/workflows/backend-release.yml" ]]; then
  CHECK_FILES+=("${REPO_ROOT}/.github/workflows/backend-release.yml")
fi
for f in "${CHECK_FILES[@]}"; do
  if grep -qF "$EM_DASH" "$f" || grep -qF "$EN_DASH" "$f"; then
    fail "Znaleziono zakazany znak U+2014 lub U+2013 w ${f}"
  fi
done
if grep -qE '[^[:space:]] - ' "${SCRIPT_DIR}/README.md"; then
  fail "Znaleziono zakazany myslnik zdaniowy ' - ' w ${SCRIPT_DIR}/README.md"
fi
pass "Brak zakazanych myslnikow zdaniowych w plikach backend/rpi/ i workflow"

# 3. Przygotowanie mockow binarek i klucza SSH.
MOCK_ARM64="${TMP_DIR}/kilometr-api-arm64"
MOCK_X86="${TMP_DIR}/kilometr-api-x86"
MOCK_PUBKEY="${TMP_DIR}/id_ed25519.pub"
make_mock_elf "$MOCK_ARM64" "b7"
make_mock_elf "$MOCK_X86" "3e"
printf 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForKilometrRpiBuild test@kilometr\n' > "$MOCK_PUBKEY"

# 4. Odrzucenie binarki x86_64.
BAD_DIR="${TMP_DIR}/dry-bad-arch"
if "${SCRIPT_DIR}/build-image.sh" \
  --non-interactive \
  --skip-r2-check \
  --dry-run-rootfs "$BAD_DIR" \
  --binary "$MOCK_X86" \
  --account-id "acc123" \
  --r2-access-key "key123" \
  --r2-secret-key "sec123" \
  --ssh-pubkey "$MOCK_PUBKEY" >/dev/null 2>&1; then
  fail "build-image.sh zaakceptowal binarke x86_64 zamiast ja odrzucic"
fi
pass "build-image.sh odrzuca binarke x86_64"

# 5. Pelny test --dry-run-rootfs (Wi-Fi + PKP PLK PDP API + zachowanie PARTUUID w fstab).
DRY_WIFI="${TMP_DIR}/dry-wifi-pdp"
mkdir -p "${DRY_WIFI}/rootfs/etc" "${DRY_WIFI}/boot"
cat > "${DRY_WIFI}/rootfs/etc/fstab" <<'EOF'
proc            /proc           proc    defaults          0       0
PARTUUID=abc12345-01  /boot/firmware  vfat    defaults          0       2
PARTUUID=abc12345-02  /               ext4    defaults          0       1
EOF
printf 'console=serial0,115200 root=PARTUUID=abc12345-02 rootfstype=ext4 rootwait\n' > "${DRY_WIFI}/boot/cmdline.txt"

TEST_R2_SECRET="r2_super_secret_value_999"
TEST_PDP_KEY="pdp_super_secret_token_777"
TEST_WIFI_PSK="wifi_secret_pass_555"

BUILD_LOG="${TMP_DIR}/build-wifi.log"
"${SCRIPT_DIR}/build-image.sh" \
  --non-interactive \
  --skip-r2-check \
  --dry-run-rootfs "$DRY_WIFI" \
  --binary "$MOCK_ARM64" \
  --account-id "cf-account-001" \
  --r2-bucket "kilometr-timetable" \
  --r2-access-key "r2-access-001" \
  --r2-secret-key "$TEST_R2_SECRET" \
  --pdp-api-key "$TEST_PDP_KEY" \
  --network wifi \
  --wifi-ssid "KilometrLab" \
  --wifi-psk "$TEST_WIFI_PSK" \
  --wifi-country PL \
  --ssh-user kilometr \
  --ssh-pubkey "$MOCK_PUBKEY" \
  --hostname "kilometr-pi-test" \
  --cities "wroclaw,warszawa" \
  --live-interval 180 \
  --night-live-interval 600 \
  --auto-updates true \
  --update-repo "sioodmy/kilometr" >"$BUILD_LOG" 2>&1

# Sekrety nigdy nie moga pojawic sie na stdout/stderr.
assert_not_contains "$BUILD_LOG" "$TEST_R2_SECRET"
assert_not_contains "$BUILD_LOG" "$TEST_PDP_KEY"
assert_not_contains "$BUILD_LOG" "$TEST_WIFI_PSK"
pass "Sekrety R2, PDP API i Wi-Fi nie wyciekaja do logow budowy"

# Partycja bootfs.
assert_file_exists "${DRY_WIFI}/boot/ssh"
assert_file_exists "${DRY_WIFI}/boot/userconf.txt"
assert_contains "${DRY_WIFI}/boot/userconf.txt" 'kilometr:$6$'
assert_contains "${DRY_WIFI}/boot/config.txt" "dtparam=watchdog=on"
assert_contains "${DRY_WIFI}/boot/config.txt" "dtoverlay=disable-bt"
assert_contains "${DRY_WIFI}/boot/config.txt" "dtparam=audio=off"
assert_contains "${DRY_WIFI}/boot/config.txt" "gpu_mem=16"
assert_contains "${DRY_WIFI}/boot/cmdline.txt" "root=PARTUUID=abc12345-02"
pass "Partycja bootfs (ssh, userconf.txt SHA-512, config.txt, zachowane PARTUUID w cmdline.txt)"

# Partycja rootfs: env, PDP API, uprawnienia 600, brak placeholderow.
ENV_FILE="${DRY_WIFI}/rootfs/etc/kilometr/env"
assert_file_exists "$ENV_FILE"
assert_mode "$ENV_FILE" "600"
assert_contains "$ENV_FILE" "KILOMETR_HOST=127.0.0.1"
assert_contains "$ENV_FILE" "KILOMETR_PORT=8080"
assert_contains "$ENV_FILE" "KILOMETR_DB_PATH=/var/lib/kilometr/kilometr-delays.db"
assert_contains "$ENV_FILE" "KILOMETR_CITIES_PATH=/etc/kilometr/cities.json"
assert_contains "$ENV_FILE" "KILOMETR_ONLY_CITIES=wroclaw,warszawa"
assert_contains "$ENV_FILE" "KILOMETR_STORE_RAW_OBSERVATIONS=false"
assert_contains "$ENV_FILE" "KILOMETR_R2_ACCOUNT_ID=cf-account-001"
assert_contains "$ENV_FILE" "KILOMETR_R2_BUCKET=kilometr-timetable"
assert_contains "$ENV_FILE" "KILOMETR_R2_ACCESS_KEY_ID=r2-access-001"
assert_contains "$ENV_FILE" "KILOMETR_R2_SECRET_ACCESS_KEY=${TEST_R2_SECRET}"
assert_contains "$ENV_FILE" "KILOMETR_R2_LIVE_INTERVAL_SECS=180"
assert_contains "$ENV_FILE" "KILOMETR_R2_NIGHT_LIVE_INTERVAL_SECS=600"
assert_contains "$ENV_FILE" "KILOMETR_R2_BACKUP_INTERVAL_HOURS=24"
assert_contains "$ENV_FILE" "KILOMETR_PDP_API_KEY=${TEST_PDP_KEY}"
assert_contains "$ENV_FILE" "KILOMETR_PDP_POLL_SECS=120"
pass "Plik /etc/kilometr/env (chmod 600, zmienne R2 oraz PKP PLK PDP API)"

# Siec Wi-Fi NetworkManager.
NM_FILE="${DRY_WIFI}/rootfs/etc/NetworkManager/system-connections/kilometr-wifi.nmconnection"
assert_file_exists "$NM_FILE"
assert_mode "$NM_FILE" "600"
assert_contains "$NM_FILE" "ssid=KilometrLab"
assert_contains "$NM_FILE" "psk=${TEST_WIFI_PSK}"
grep -qE '^uuid=[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$' "$NM_FILE" \
  || fail "Brak poprawnego deterministycznego UUID w ${NM_FILE}"
assert_contains "${DRY_WIFI}/rootfs/etc/modprobe.d/cfg80211.conf" "ieee80211_regdom=PL"
pass "Konfiguracja NetworkManager Wi-Fi (chmod 600, poprawny UUID, regdom=PL)"

# Niezawodnosc, ochrona flasha, systemd, skrypty, cities.json.
assert_file_exists "${DRY_WIFI}/rootfs/usr/local/bin/kilometr-api"
assert_mode "${DRY_WIFI}/rootfs/usr/local/bin/kilometr-api" "755"
assert_file_exists "${DRY_WIFI}/rootfs/etc/kilometr/cities.json"
assert_contains "${DRY_WIFI}/rootfs/etc/kilometr/updater.conf" 'KILOMETR_UPDATE_REPO="sioodmy/kilometr"'
assert_contains "${DRY_WIFI}/rootfs/etc/kilometr/firstboot.conf" 'SSH_KEY_ONLY="true"'
assert_mode "${DRY_WIFI}/rootfs/home/kilometr/.ssh/authorized_keys" "600"
assert_contains "${DRY_WIFI}/rootfs/etc/hostname" "kilometr-pi-test"

assert_contains "${DRY_WIFI}/rootfs/etc/systemd/system.conf.d/99-kilometr-watchdog.conf" "RuntimeWatchdogSec=15s"
assert_contains "${DRY_WIFI}/rootfs/etc/systemd/system.conf.d/99-kilometr-watchdog.conf" "RebootWatchdogSec=2min"
assert_contains "${DRY_WIFI}/rootfs/etc/systemd/journald.conf.d/99-kilometr.conf" "Storage=volatile"
assert_contains "${DRY_WIFI}/rootfs/etc/systemd/journald.conf.d/99-kilometr.conf" "RuntimeMaxUse=64M"
assert_contains "${DRY_WIFI}/rootfs/etc/apt/apt.conf.d/51kilometr-unattended" 'Automatic-Reboot-Time "04:30"'

FSTAB_FILE="${DRY_WIFI}/rootfs/etc/fstab"
assert_contains "$FSTAB_FILE" "PARTUUID=abc12345-01"
assert_contains "$FSTAB_FILE" "PARTUUID=abc12345-02"
assert_contains "$FSTAB_FILE" "noatime"
assert_contains "$FSTAB_FILE" "commit=60"
assert_contains "$FSTAB_FILE" "tmpfs	/tmp	tmpfs"
assert_contains "$FSTAB_FILE" "tmpfs	/var/log	tmpfs"

for s in kilometr-firstboot.sh kilometr-watchdog.sh kilometr-updater.sh; do
  assert_file_exists "${DRY_WIFI}/rootfs/usr/local/sbin/${s}"
  assert_mode "${DRY_WIFI}/rootfs/usr/local/sbin/${s}" "755"
done

for unit in \
  kilometr-firstboot.service \
  kilometr-api.service \
  kilometr-watchdog.service \
  kilometr-watchdog.timer \
  kilometr-updater.service \
  kilometr-updater.timer; do
  assert_file_exists "${DRY_WIFI}/rootfs/etc/systemd/system/${unit}"
done

[[ -L "${DRY_WIFI}/rootfs/etc/systemd/system/multi-user.target.wants/kilometr-firstboot.service" ]] || fail "Brak symlinku kilometr-firstboot.service"
[[ -L "${DRY_WIFI}/rootfs/etc/systemd/system/multi-user.target.wants/kilometr-api.service" ]] || fail "Brak symlinku kilometr-api.service"
[[ -L "${DRY_WIFI}/rootfs/etc/systemd/system/timers.target.wants/kilometr-watchdog.timer" ]] || fail "Brak symlinku kilometr-watchdog.timer"
[[ -L "${DRY_WIFI}/rootfs/etc/systemd/system/timers.target.wants/kilometr-updater.timer" ]] || fail "Brak symlinku kilometr-updater.timer"
pass "Jednostki systemd, symlinki, fstab (PARTUUID + noatime/commit=60 + tmpfs) i skrypty runtime"

# 6. Test trybu bez PDP API i bez Wi-Fi (Ethernet + auto-updates=false) oraz idempotentnosc.
DRY_ETH="${TMP_DIR}/dry-ethernet"
"${SCRIPT_DIR}/build-image.sh" \
  --non-interactive \
  --skip-r2-check \
  --dry-run-rootfs "$DRY_ETH" \
  --binary "$MOCK_ARM64" \
  --account-id "cf-account-002" \
  --r2-access-key "r2-access-002" \
  --r2-secret-key "r2-secret-002" \
  --network ethernet \
  --ssh-pubkey "$MOCK_PUBKEY" \
  --auto-updates false >/dev/null

assert_not_contains "${DRY_ETH}/rootfs/etc/kilometr/env" "KILOMETR_PDP_API_KEY="
[[ ! -f "${DRY_ETH}/rootfs/etc/NetworkManager/system-connections/kilometr-wifi.nmconnection" ]] \
  || fail "W trybie ethernet nie powinien powstawac plik Wi-Fi NetworkManager"
[[ ! -L "${DRY_ETH}/rootfs/etc/systemd/system/timers.target.wants/kilometr-updater.timer" ]] \
  || fail "Gdy auto-updates=false, kilometr-updater.timer nie powinien byc wlaczony"

# Ponowne uruchomienie na tym samym katalogu (idempotentnosc config.txt i fstab).
"${SCRIPT_DIR}/build-image.sh" \
  --non-interactive \
  --skip-r2-check \
  --dry-run-rootfs "$DRY_ETH" \
  --binary "$MOCK_ARM64" \
  --account-id "cf-account-002" \
  --r2-access-key "r2-access-002" \
  --r2-secret-key "r2-secret-002" \
  --network ethernet \
  --ssh-pubkey "$MOCK_PUBKEY" \
  --auto-updates false >/dev/null

watchdog_lines="$(grep -c '^dtparam=watchdog=on$' "${DRY_ETH}/boot/config.txt")"
[[ "$watchdog_lines" -eq 1 ]] || fail "config.txt zduplikowal wpis dtparam=watchdog=on (${watchdog_lines})"
tmp_lines="$(grep -cE '[[:space:]]/tmp[[:space:]]' "${DRY_ETH}/rootfs/etc/fstab")"
[[ "$tmp_lines" -eq 1 ]] || fail "fstab zduplikowal wpis /tmp (${tmp_lines})"
pass "Tryb Ethernet bez PDP API oraz idempotentnosc ponownego uruchomienia"

# 7. Brak niepodstawionych placeholderow typu __FOO__ lub {{FOO}} w wygenerowanych plikach tekstowych.
if grep -rnE '(__[A-Z0-9_]+__|\{\{[A-Za-z0-9_]+\}\})' "${DRY_WIFI}/boot" "${DRY_WIFI}/rootfs/etc" "${DRY_WIFI}/rootfs/usr/local/sbin"; then
  fail "Wykryto niepodstawione placeholdery w wygenerowanych plikach"
fi
pass "Brak niepodstawionych placeholderow"

printf '\nWszystkie testy backend/rpi/ przeszly pomyslnie.\n'
