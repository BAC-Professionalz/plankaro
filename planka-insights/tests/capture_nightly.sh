#!/usr/bin/env bash
# Read-only snapshot helper for Planka nightly-move verification.
# Records cards in "tasks daily" and "Daily-completed-tasks" with list,
# list_changed_at in IST, assigned members, and whether an action row exists.
# Uses planka_ro / read-only DB access pattern; DOES NOT modify anything.
#
# Usage:
#   sudo -u postgres /opt/planka-insights/tests/capture_nightly.sh
#   (or run as a user with read-only psql access to db planka)
#
# Suggested captures (IST): 19:50 and 20:15.

set -euo pipefail

DB="${PLANKA_DB:-planka}"
PSQL=(sudo -u postgres psql -d "$DB" -v ON_ERROR_STOP=1 -P pager=off -At -F $'\t')

TS_UTC="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
TS_IST="$(TZ=Asia/Kolkata date +%Y-%m-%dT%H:%M:%S%z)"
OUT_DIR="${OUT_DIR:-/tmp}"
OUT_FILE="${OUT_DIR}/capture_nightly_${TS_UTC//[:]/-}.tsv"

{
  echo "# capture_nightly read-only snapshot"
  echo "# ts_utc=${TS_UTC}"
  echo "# ts_ist=${TS_IST}"
  echo "# db=${DB}"
  echo -e "snapshot_utc\tsnapshot_ist\tcard_id\tcard_name\tlist_name\tlist_changed_at_ist\tlist_changed_at_utc\tassigned_members\tassigned_count\thas_any_move_action_row\tpostfloor_move_action_rows\tin_1955_2010_ist_window"
  "${PSQL[@]}" -c "
SELECT
  '${TS_UTC}' AS snapshot_utc,
  '${TS_IST}' AS snapshot_ist,
  c.id::text AS card_id,
  c.name AS card_name,
  l.name AS list_name,
  to_char(c.list_changed_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI:SS') AS list_changed_at_ist,
  to_char(c.list_changed_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS TZ') AS list_changed_at_utc,
  COALESCE(string_agg(DISTINCT u.name, ', ' ORDER BY u.name),'(unassigned)') AS assigned_members,
  COUNT(DISTINCT cm.user_id)::text AS assigned_count,
  EXISTS (SELECT 1 FROM action a WHERE a.card_id=c.id AND a.type='moveCard')::text AS has_any_move_action_row,
  (SELECT count(*) FROM action a WHERE a.card_id=c.id AND a.type='moveCard' AND a.created_at >= '2026-11-30T18:30:00Z')::text AS postfloor_move_action_rows,
  (CASE WHEN c.list_changed_at IS NOT NULL
        AND to_char(c.list_changed_at AT TIME ZONE 'Asia/Kolkata','HH24:MI') BETWEEN '19:55' AND '20:10'
        THEN 'true' ELSE 'false' END) AS in_1955_2010_ist_window
FROM card c
JOIN list l ON l.id=c.list_id
LEFT JOIN card_membership cm ON cm.card_id=c.id
LEFT JOIN user_account u ON u.id=cm.user_id
WHERE lower(l.name) IN ('tasks daily','daily-completed-tasks')
GROUP BY c.id, c.name, l.name, c.list_changed_at
ORDER BY l.name, c.list_changed_at DESC NULLS LAST, c.name;
"
} > "$OUT_FILE"

echo "WROTE $OUT_FILE"
wc -l "$OUT_FILE" >&2
