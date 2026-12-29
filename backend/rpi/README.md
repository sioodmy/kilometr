# Raspberry Pi 4B: samoaktywujący się obraz kolektora Kilometr

Zestaw buduje gotowy plik `.img` na bazie oficjalnego **Raspberry Pi OS Lite 64-bit (Bookworm arm64)** do wgrania na pendrive USB 3.0 (np. Samsung FIT Plus / BAR Plus) albo kartę microSD. Po podłączeniu zasilania malinka sama konfiguruje system, uruchamia `kilometr-api`, publikuje Warstwę A (profile) i Warstwę B (live opóźnienia) do Cloudflare R2, pilnuje własnego zdrowia i codziennie aktualizuje binarkę z automatycznym rollbackiem.

## Wymagania na komputerze budującym

- Linux z narzędziami: `bash`, `curl`, `xz`, `openssl` (lub `mkpasswd`), `sha256sum`, `losetup`, `mount` (`sudo` wymagane do montowania obrazu `.img` i opcjonalnego `--flash`).
- Jedna ze ścieżek uzyskania binarki `kilometr-api` (`aarch64`):
  1. gotowa binarka przekazana przez `--binary /ścieżka/do/kilometr-api` (najszybciej, np. pobrana z GitHub Releases `backend-v*`),
  2. natywna kompilacja `cargo` (jeśli budujesz już na maszynie `aarch64`) albo cross-kompilacja z `aarch64-linux-gnu-gcc`,
  3. Docker z obsługą `linux/arm64` (`backend/Dockerfile`, gwarantuje pełną zgodność glibc z Debian Bookworm).

## 1. Utworzenie tokenu Cloudflare R2 z minimalnymi uprawnieniami

Nie używaj globalnego klucza API Cloudflare. Utwórz dedykowany token wyłącznie dla bucketu `kilometr-timetable`:

1. W panelu Cloudflare przejdź do **R2 Object Storage -> Manage R2 API Tokens -> Create API Token**.
2. Nazwij token np. `kilometr-rpi-collector`.
3. Ustaw uprawnienia: **Object Read & Write**.
4. W polu **Specify bucket(s)** wybierz wyłącznie bucket `kilometr-timetable`.
5. Skopiuj jednorazowo:
   - **Account ID** (z prawego panelu R2 lub adresu URL panelu),
   - **Access Key ID**,
   - **Secret Access Key**.

Opcjonalnie możesz przygotować także klucz **PKP PLK PDP API** (`https://pdp-api.plk-sa.pl/api/v1`). Bez niego kolektor kolejowy korzysta automatycznie wyłącznie z otwartego źródła `mkuran.pl`.

## 2. Budowa obrazu (kreator interaktywny)

Uruchom skrypt z rootem do zamontowania obrazu:

```bash
sudo ./backend/rpi/build-image.sh
```

Kreator zada kolejno pytania po polsku o:
1. Dane Cloudflare R2 (`CF_ACCOUNT_ID`, bucket, `Access Key ID`, ukryty `Secret Access Key`).
2. Opcjonalny klucz PKP PLK PDP API (naciśnij Enter, aby pominąć).
3. Test połączenia z R2 i PDP API przed budową obrazu.
4. Sieć: Ethernet (DHCP, zalecane) albo Wi-Fi (SSID, ukryte hasło PSK, kraj `PL`).
5. Konto SSH, hostname (domyślnie `kilometr-pi`), automatycznie wykryty klucz z `~/.ssh/id_ed25519.pub` lub `~/.ssh/id_rsa.pub` oraz opcjonalne hasło.
6. Listę miast (domyślnie 15 miast Tier 1) i interwały Warstwy B (domyślnie 180 s dzień / 600 s noc).
7. Auto-aktualizacje systemu (`unattended-upgrades` z kontrolowanym restartem o 04:30) i codzienną aktualizację `kilometr-api` z GitHub Releases (`03:45 + jitter`).

Gotowy obraz trafia domyślnie do `backend/rpi/out/kilometr-rpi4b-<hostname>-<data>.img`.

### Tryb bez podawania sekretów przy budowie (`--defer-secrets`)

Jeśli nie chcesz podawać kluczy w trakcie budowania obrazu, użyj `--defer-secrets`. Skrypt utworzy gotowy szablon `kilometr-secrets.env` na partycji `bootfs` (FAT32). Po wgraniu obrazu na pendrive otwórz tę partycję, wklej swoje klucze R2 / PKP PLK / Wi-Fi i włóż nośnik do Pi: przy starcie usługa `kilometr-import-secrets.service` przeniesie je do `/etc/kilometr/env` (`chmod 600`) i bezpiecznie usunie plik z partycji FAT32.

### Tryb bez pytań (`--non-interactive`)

```bash
sudo CF_ACCOUNT_ID="..." \
  CF_R2_ACCESS_KEY_ID="..." \
  CF_R2_SECRET_ACCESS_KEY="..." \
  PKP_PDP_API_KEY="..." \
  ./backend/rpi/build-image.sh \
    --non-interactive \
    --binary ./kilometr-api-linux-aarch64 \
    --ssh-pubkey ~/.ssh/id_ed25519.pub
```

## 3. Wgranie na pendrive Samsung USB 3.0 lub kartę microSD

Możesz użyć wbudowanej bezpiecznej flagi `--flash /dev/sdX` (sprawdza typ urządzenia blokowego, odrzuca partycje i dysk systemowy, pokazuje `lsblk` i wymaga wpisania dokładnej ścieżki) albo wgrać wygenerowany plik ręcznie:

```bash
lsblk -o NAME,MODEL,SIZE,TRAN,RM
sudo dd if=backend/rpi/out/kilometr-rpi4b-kilometr-pi-*.img of=/dev/sdX bs=4M status=progress conv=fsync && sync
```

### Uwaga o bootowaniu z USB 3.0 na Raspberry Pi 4B

- Raspberry Pi 4B z EEPROM z 2020 roku lub nowszym obsługuje bootowanie bezpośrednio z portów **USB 3.0 (niebieskich)** bez karty microSD w slocie.
- Jeśli Twoje Pi 4B nigdy nie miało aktualizowanego bootloadera EEPROM i nie startuje z pendrive'a Samsunga, wgraj jednorazowo w **Raspberry Pi Imager** narzędzie `Misc utility images -> Bootloader (Pi 4 family) -> USB Boot` na dowolną kartę microSD, uruchom Pi na 15 sekund (aż zielona dioda zacznie szybko migać), wyłącz zasilanie, wyjmij kartę i podłącz pendrive.
- Skrypt zachowuje oryginalne `PARTUUID` w `cmdline.txt` oraz `/etc/fstab` (z opcjami `noatime,commit=60`), wyłącza `dphys-swapfile`, przenosi `/tmp` i `/var/log` do `tmpfs`, a logi `journald` trzyma w RAM (`Storage=volatile`, limit 64 MB), co znacząco wydłuża żywotność pamięci flash.

## 4. Weryfikacja działania po uruchomieniu

Podłącz Ethernet (albo poczekaj na Wi-Fi) i zasilanie (zasilacz 5V 3A USB-C). Pierwszy start trwa ok. 2 do 4 minut (jednorazowy `kilometr-firstboot` instaluje pakiety systemowe i uruchamia kolektor).

1. **Sprawdzenie przez Cloudflare Worker** (po ok. 3 do 5 minutach od startu):

```bash
curl -sS https://data.kilometr.app/telemetry/health.json | jq .
curl -sS https://data.kilometr.app/wroclaw/live-delays.json | jq '{city, activeVehicles, updatedAtMs}'
curl -sS https://data.kilometr.app/polska/rail-live-delays.json | jq '{source, activeTrains, updatedAtMs}'
```

2. **Sprawdzenie przez SSH**:

```bash
ssh kilometr@kilometr-pi.local
systemctl status kilometr-api.service kilometr-watchdog.timer kilometr-updater.timer
curl -sS http://127.0.0.1:8080/health | jq .
journalctl -u kilometr-api.service -n 50 --no-pager
```

## 5. Testy lokalne skryptów (bez `sudo`)

```bash
bash backend/rpi/test-rpi-scripts.sh
```
