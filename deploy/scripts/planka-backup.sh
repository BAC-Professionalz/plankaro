#!/usr/bin/env bash
# Planka weekly backup — AWS production
#
# ONE folder holds every weekly backup:
#   /var/backups/planka-weekly/
#     INDEX.txt                     list of all backups
#     2026-12-04/                   one self-contained set per Friday
#     2026-12-11/
#     ...
#
# Nothing is ever deleted. Each weekly set is complete on its own, so any single
# folder can be restored without needing the others.
set -euo pipefail

BACKUP_ROOT="/var/backups/planka-weekly"
DB_NAME="planka"
LOG="/var/log/planka-backup.log"
LOCK="/run/planka-backup.lock"

# --- single instance only ---
exec 9>"$LOCK"
if ! flock -n 9; then
  echo "$(TZ=Asia/Kolkata date '+%F %T') backup already running, exiting" >> "$LOG"
  exit 0
fi

STAMP="$(TZ=Asia/Kolkata date +%Y-%m-%d)"
DIR="$BACKUP_ROOT/$STAMP"
# Never overwrite an existing set: add the time if one already exists for today
if [ -e "$DIR" ]; then
  DIR="$BACKUP_ROOT/${STAMP}_$(TZ=Asia/Kolkata date +%H%M)"
fi

log() { echo "$(TZ=Asia/Kolkata date '+%F %T IST') $*" >> "$LOG"; }

mkdir -p "$BACKUP_ROOT"
chmod 700 "$BACKUP_ROOT"
mkdir -p "$DIR"
chmod 700 "$DIR"

log "backup start -> $DIR"

# 1. Database (custom format: restorable with pg_restore)
sudo -u postgres pg_dump -Fc -d "$DB_NAME" > "$DIR/planka-db.dump"
log "  db dump: $(du -h "$DIR/planka-db.dump" | cut -f1)"

# 2. Attachments / uploaded files
tar -czf "$DIR/planka-data.tar.gz" -C /var/www/planka data
log "  attachments: $(du -h "$DIR/planka-data.tar.gz" | cut -f1)"

# 3. Configuration + automation (contains secrets -> 600)
install -m 600 /var/www/planka/.env                        "$DIR/planka.env"
install -m 600 /etc/planka-notify/config.json              "$DIR/notify-config.json"
install -m 600 /var/lib/planka-notify/state.json           "$DIR/notify-state.json"
install -m 644 /usr/local/bin/planka-daily-digest.js       "$DIR/planka-daily-digest.js"
install -m 644 /usr/local/bin/planka-auto-archive.js       "$DIR/planka-auto-archive.js"
install -m 644 /usr/local/bin/planka-backup.sh             "$DIR/planka-backup.sh"
install -m 644 /etc/systemd/system/planka.service          "$DIR/planka.service"
install -m 644 /etc/systemd/system/planka-daily-digest.service "$DIR/planka-daily-digest.service"
install -m 644 /etc/systemd/system/planka-daily-digest.timer   "$DIR/planka-daily-digest.timer"
install -m 644 /etc/systemd/system/planka-daily-digest-retry.timer "$DIR/planka-daily-digest-retry.timer"
install -m 644 /etc/systemd/system/planka-daily-move.service   "$DIR/planka-daily-move.service"
install -m 644 /etc/systemd/system/planka-daily-move.timer     "$DIR/planka-daily-move.timer"
install -m 644 /etc/systemd/system/planka-backup.service       "$DIR/planka-backup.service"
install -m 644 /etc/systemd/system/planka-backup.timer         "$DIR/planka-backup.timer"
log "  config + automation files copied"

# 4. Manifest
{
  echo "Planka backup set"
  echo "created_ist : $(TZ=Asia/Kolkata date '+%F %T')"
  echo "host        : $(hostname)"
  echo "db          : $DB_NAME"
  echo "db_size     : $(sudo -u postgres psql -d planka -tAc "select pg_size_pretty(pg_database_size('$DB_NAME'));")"
  echo "pg_version  : $(pg_dump --version | awk '{print $3}')"
  echo "node_version: $(/usr/bin/node -v)"
  echo "planka_ver  : $(sudo -u planka node -p "require('/var/www/planka/package.json').version" 2>/dev/null || echo unknown)"
  echo
  echo "This set is COMPLETE on its own. No other folder is needed to restore it."
  echo
  echo "Restore:"
  echo "  1) sudo -u postgres createdb planka_restore"
  echo "  2) sudo -u postgres pg_restore -d planka_restore planka-db.dump"
  echo "  3) sudo -u postgres psql -d planka_restore -c 'GRANT ALL ON ALL TABLES IN SCHEMA public TO planka;'"
  echo "     sudo -u postgres psql -d planka_restore -c 'GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO planka;'"
  echo "  4) tar -xzf planka-data.tar.gz -C /var/www/planka"
  echo "  5) restore planka.env, notify-config.json, notify-state.json, units, then daemon-reload"
} > "$DIR/MANIFEST.txt"

# 5. Checksums
( cd "$DIR" && sha256sum * > SHA256SUMS )

# 6. Index of every backup set in the single folder (rebuilt each run, nothing deleted)
{
  echo "Planka weekly backups"
  echo "folder : $BACKUP_ROOT"
  echo "policy : one set every Friday 20:30 IST, nothing is ever deleted"
  echo
  printf "%-22s %-10s %s\n" "SET" "SIZE" "CREATED (IST)"
  for d in "$BACKUP_ROOT"/*/; do
    [ -d "$d" ] || continue
    printf "%-22s %-10s %s\n" "$(basename "$d")" "$(du -sh "$d" | cut -f1)" \
      "$(TZ=Asia/Kolkata date -r "$d" '+%F %T')"
  done
  echo
  echo "total: $(du -sh "$BACKUP_ROOT" | cut -f1) across $(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d | wc -l) set(s)"
} > "$BACKUP_ROOT/INDEX.txt"

log "backup done: $(du -sh "$DIR" | cut -f1) in $DIR"
log "sets kept: $(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d | wc -l) (nothing deleted)"
