#!/usr/bin/env bash
set -euo pipefail

# Bezpieczny backup bazy SQLite (WAL) z wolumenu Dockera.
# Uzywamy sqlite3 .backup (spojny snapshot z WAL), zapisujemy do pliku tymczasowego
# i podmieniamy dopiero po poprawnym zgzipowaniu. Zachowuje ostatnie 7 kopii.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_DIR="${SCRIPT_DIR}/backups"
mkdir -p "$BACKUP_DIR"

STAMP="$(date +%Y%m%d-%H%M%S)"
OUT_FILE="${BACKUP_DIR}/kilometr-delays-${STAMP}.db.gz"
TMP_OUT="${OUT_FILE}.tmp"
CONTAINER_TMP="/data/.backup-${STAMP}-$$.db"

cleanup() {
  rm -f "$TMP_OUT"
  docker compose -f "${SCRIPT_DIR}/docker-compose.yml" exec -T api \
    rm -f "$CONTAINER_TMP" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "Tworze kopie zapasowa bazy SQLite do ${OUT_FILE}..."
docker compose -f "${SCRIPT_DIR}/docker-compose.yml" exec -T api \
  sqlite3 -cmd ".timeout 10000" /data/kilometr-delays.db \
  ".backup '${CONTAINER_TMP}'"

docker compose -f "${SCRIPT_DIR}/docker-compose.yml" exec -T api \
  cat "$CONTAINER_TMP" | gzip -9 > "$TMP_OUT"
gzip -t "$TMP_OUT"
mv -f "$TMP_OUT" "$OUT_FILE"

# Retencja: zostawiamy 7 najnowszych kopii.
ls -1t "${BACKUP_DIR}"/kilometr-delays-*.db.gz 2>/dev/null | tail -n +8 | xargs -r rm -f
echo "Gotowe: $(du -h "$OUT_FILE" | cut -f1)"
