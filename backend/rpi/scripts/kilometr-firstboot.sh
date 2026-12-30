#!/usr/bin/env bash
set -euo pipefail

# Jednorazowy skrypt konfiguracyjny uruchamiany przy pierwszym starcie Raspberry Pi 4B.
# Jest idempotentny: powtorne uruchomienie bezpiecznie dopina brakujace kroki.

MARKER_FILE="/var/lib/kilometr/.firstboot-done"
FIRSTBOOT_CONF="/etc/kilometr/firstboot.conf"
SSH_KEYS_SRC="/etc/kilometr/ssh_authorized_keys"
BIN_PATH="/usr/local/bin/kilometr-api"

log() {
  printf '[kilometr-firstboot] %s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"
}

if [[ -f "$MARKER_FILE" ]]; then
  log "Konfiguracja startowa juz zostala zakonczona."
  exit 0
fi

SSH_USER="kilometr"
SSH_KEY_ONLY="false"
AUTO_UPDATES="true"
NETWORK_MODE="ethernet"

if [[ -f "$FIRSTBOOT_CONF" ]]; then
  # shellcheck disable=SC1090
  source "$FIRSTBOOT_CONF"
fi

# 1. Systemowy uzytkownik kilometr (nie nadpisuje konta admina jesli ma te sama nazwe).
if ! id -u kilometr >/dev/null 2>&1; then
  log "Tworzenie systemowego uzytkownika kilometr"
  useradd --system --user-group --home-dir /var/lib/kilometr --no-create-home --shell /usr/sbin/nologin kilometr
fi

# 2. Katalog roboczy i uprawnienia dla bazy SQLite oraz plikow stanu.
install -d -m 0750 -o kilometr -g kilometr /var/lib/kilometr
chown -R kilometr:kilometr /var/lib/kilometr

if [[ -f /etc/kilometr/env ]]; then
  chown root:root /etc/kilometr/env
  chmod 0600 /etc/kilometr/env
fi

if [[ -f "$BIN_PATH" && ! -f /var/lib/kilometr/current-binary.sha256 ]]; then
  sha256sum "$BIN_PATH" | awk '{print $1}' > /var/lib/kilometr/current-binary.sha256
  chown kilometr:kilometr /var/lib/kilometr/current-binary.sha256
  chmod 0644 /var/lib/kilometr/current-binary.sha256
fi

# 3. Odblokowanie Wi-Fi jesli obraz zbudowano w trybie Wi-Fi.
if [[ "$NETWORK_MODE" == "wifi" ]] && command -v rfkill >/dev/null 2>&1; then
  rfkill unblock wifi || true
fi

# 4. Instalacja klucza SSH oraz utwardzenie demona SSH.
INSTALLED_PUBKEY="false"
if [[ -s "$SSH_KEYS_SRC" ]] && id -u "$SSH_USER" >/dev/null 2>&1; then
  USER_HOME="$(getent passwd "$SSH_USER" | cut -d: -f6)"
  if [[ -n "$USER_HOME" ]]; then
    install -d -m 0700 -o "$SSH_USER" -g "$SSH_USER" "${USER_HOME}/.ssh"
    touch "${USER_HOME}/.ssh/authorized_keys"
    while IFS= read -r key_line; do
      [[ -z "$key_line" ]] && continue
      if ! grep -qxF "$key_line" "${USER_HOME}/.ssh/authorized_keys"; then
        printf '%s\n' "$key_line" >> "${USER_HOME}/.ssh/authorized_keys"
      fi
    done < "$SSH_KEYS_SRC"
    chown "${SSH_USER}:${SSH_USER}" "${USER_HOME}/.ssh/authorized_keys"
    chmod 0600 "${USER_HOME}/.ssh/authorized_keys"
    if [[ -s "${USER_HOME}/.ssh/authorized_keys" ]]; then
      INSTALLED_PUBKEY="true"
    fi
  fi
fi

install -d -m 0755 /etc/ssh/sshd_config.d
{
  echo "# Konfiguracja bezpieczenstwa SSH wygenerowana przez kilometr-firstboot"
  echo "PermitRootLogin no"
  echo "PubkeyAuthentication yes"
  if [[ "$SSH_KEY_ONLY" == "true" && "$INSTALLED_PUBKEY" == "true" ]]; then
    echo "PasswordAuthentication no"
    echo "KbdInteractiveAuthentication no"
    echo "ChallengeResponseAuthentication no"
  fi
} > /etc/ssh/sshd_config.d/99-kilometr.conf
chmod 0644 /etc/ssh/sshd_config.d/99-kilometr.conf

if [[ "$SSH_KEY_ONLY" == "true" && "$INSTALLED_PUBKEY" == "true" ]] && id -u "$SSH_USER" >/dev/null 2>&1; then
  # Gwiazdka blokuje logowanie haslem przy zachowaniu dostepu kluczem SSH w Debianie.
  usermod -p '*' "$SSH_USER" || true
fi

if command -v sshd >/dev/null 2>&1 && sshd -t 2>/dev/null; then
  systemctl reload ssh 2>/dev/null || systemctl restart ssh 2>/dev/null || true
else
  log "Ostrzezenie: pominieto przeladowanie sshd po walidacji konfiguracji."
fi

# 5. Wylaczenie pliku wymiany dphys-swapfile w celu ochrony pamieci flash (USB/microSD).
if systemctl list-unit-files dphys-swapfile.service >/dev/null 2>&1; then
  log "Wylaczanie dphys-swapfile (ochrona pamieci flash)"
  systemctl disable --now dphys-swapfile.service >/dev/null 2>&1 || true
fi
swapoff -a >/dev/null 2>&1 || true
rm -f /var/swap

# 6. Aktywacja uslug bez blokujacego --now (kilometr-api ma After=kilometr-firstboot.service,
# wiec --now wywoluje deadlock w systemd). Start nastapi automatycznie po zakonczeniu firstboot.
systemctl daemon-reload || true
systemctl enable kilometr-api.service || true
systemctl enable --no-block kilometr-watchdog.timer || true
if [[ "$AUTO_UPDATES" == "true" ]]; then
  systemctl enable --no-block kilometr-updater.timer || true
else
  systemctl disable --now kilometr-updater.timer >/dev/null 2>&1 || true
fi

# 7. Oczekiwanie na lacznosc z siecia przed instalacja pakietow systemowych.
wait_for_network() {
  local attempt
  for attempt in $(seq 1 12); do
    if curl -fsS --connect-timeout 5 --max-time 8 https://deb.debian.org/ >/dev/null 2>&1 \
      || curl -fsS --connect-timeout 5 --max-time 8 https://1.1.1.1/cdn-cgi/trace >/dev/null 2>&1; then
      return 0
    fi
    log "Oczekiwanie na siec przed apt-get (proba ${attempt}/12)..."
    sleep 10
  done
  return 1
}

install_packages() {
  local attempt
  export DEBIAN_FRONTEND=noninteractive
  for attempt in 1 2 3; do
    log "Instalacja pakietow systemowych przez apt-get (proba ${attempt}/3)"
    if apt-get update -qq && apt-get install -y --no-install-recommends \
      unattended-upgrades apt-listchanges sqlite3 jq curl ca-certificates; then
      return 0
    fi
    sleep 15
  done
  return 1
}

setup_optional_zram() {
  export DEBIAN_FRONTEND=noninteractive
  if apt-get install -y --no-install-recommends zram-tools >/dev/null 2>&1; then
    cat > /etc/default/zramswap <<'EOF'
ALGO=lz4
PERCENT=25
PRIORITY=100
EOF
    systemctl enable --now zramswap.service >/dev/null 2>&1 || true
    log "Skonfigurowano zram-tools (25% RAM, algorytm lz4)"
  else
    log "Pakiet zram-tools niedostepny, pomijam konfiguracje zram."
  fi
}

if wait_for_network && install_packages; then
  if [[ "$AUTO_UPDATES" == "true" ]]; then
    systemctl enable --now unattended-upgrades.service >/dev/null 2>&1 || true
  fi
  setup_optional_zram
  date -u '+%Y-%m-%dT%H:%M:%SZ' > "$MARKER_FILE"
  chown kilometr:kilometr "$MARKER_FILE"
  chmod 0644 "$MARKER_FILE"
  log "Konfiguracja startowa zakonczona pomyslnie."
else
  log "Ostrzezenie: brak sieci lub blad apt-get. Kolektor dziala, a instalacja pakietow ponowi sie po kolejnym starcie."
fi
