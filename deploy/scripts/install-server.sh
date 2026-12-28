#!/usr/bin/env bash
set -euo pipefail

# Full first-time installer + idempotent updater for:
#   - Planka (Node.js/Sails + PostgreSQL + systemd)
#   - Planka Insights chatbot (read-only analytics sidecar)
#   - Admin-only Reports (CSV/PDF) button + API
#   - Light/dark theme toggle
#   - Automation scripts/timers: daily digest, daily move, auto archive,
#     due-date reminder, stale-card reminder, calendar feed, weekly backup
#
# Target: fresh Ubuntu 22.04/24.04/26.04 server (run with a sudo-capable user).
# Safe to re-run: code/scripts/views/config templates are updated; existing
# secrets, database data and user data are preserved.
#
# Fresh database behaviour:
#   - creates an empty project/board with standard empty active lists
#   - creates NO cards/tasks, NO comments/attachments, NO labels
#   - creates NO users, unless PLANKA_ADMIN_EMAIL + PLANKA_ADMIN_PASSWORD are
#     explicitly supplied (then exactly one bootstrap admin is created)
#
# Existing data is never imported from another environment.

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
echo "==> Repo: $REPO_DIR"

if [ "${EUID:-$(id -u)}" -eq 0 ]; then
  SUDO=""
else
  SUDO="sudo"
fi

# ---------- settings ----------
TZ_NAME="${TZ_NAME:-Asia/Kolkata}"
PLANKA_DIR="/var/www/planka"
INSIGHTS_DIR="/opt/planka-insights"
REPORTS_DIR="/opt/planka-reports"
AUTOMATION_DIR="/opt/planka-automation"
export DEBIAN_FRONTEND=noninteractive

# Fresh install means Planka .env does not exist yet.
FRESH_INSTALL=0
if [ ! -f "$PLANKA_DIR/.env" ]; then
  FRESH_INSTALL=1
fi

INSTALL_INSIGHTS=0
if [ -d "$REPO_DIR/planka-insights" ]; then
  INSTALL_INSIGHTS=1
fi

# Optional behaviour flags
ENABLE_TIMERS="${ENABLE_TIMERS:-1}"
# Auto-archive mutates card state; opt-in only (never enabled silently on update).
ENABLE_AUTO_ARCHIVE="${ENABLE_AUTO_ARCHIVE:-0}"
# Enable only stale-reminder timer (without enabling other sensitive timers).
ENABLE_STALE_REMINDER="${ENABLE_STALE_REMINDER:-0}"
# Opt-in data-mutating / notification-heavy timers (daily-move, due/stale
# reminders, calendar feed). Off by default so existing environments are never
# changed without explicit approval.
ENABLE_SENSITIVE_TIMERS="${ENABLE_SENSITIVE_TIMERS:-0}"
# Default: seed empty board only on fresh installs, never on existing servers.
SEED_DEFAULT_LISTS="${SEED_DEFAULT_LISTS:-$FRESH_INSTALL}"
DEFAULT_PROJECT_NAME="${DEFAULT_PROJECT_NAME:-Planka}"
DEFAULT_BOARD_NAME="${DEFAULT_BOARD_NAME:-My Board}"
DEFAULT_LISTS="${DEFAULT_LISTS:-To Do,Doing,On Hold tasks,tasks daily,Done,Daily-completed-tasks,Archive}"

PRIMARY_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
if [ -z "$PRIMARY_IP" ]; then
  PRIMARY_IP="127.0.0.1"
fi

# If an update stops Planka/Insights and then fails midway, bring previously
# active services back up instead of leaving the UI/API down.
PLANKA_WAS_ACTIVE=0
PLANKA_RESTARTED=0
INSIGHTS_WAS_ACTIVE=0
INSIGHTS_RESTARTED=0
restart_services_on_failure() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    if [ "$PLANKA_WAS_ACTIVE" = "1" ] && [ "$PLANKA_RESTARTED" = "0" ]; then
      echo "ERROR: installer failed; restarting previously active planka.service" >&2
      $SUDO systemctl start planka.service || true
    fi
    if [ "$INSIGHTS_WAS_ACTIVE" = "1" ] && [ "$INSIGHTS_RESTARTED" = "0" ]; then
      echo "ERROR: installer failed; restarting previously active planka-insights.service" >&2
      $SUDO systemctl start planka-insights.service || true
    fi
  fi
}
trap restart_services_on_failure EXIT

# ---------- base packages ----------
BASE_TOOLS_OK=1
for tool in git curl rsync openssl python3 psql sudo patch gcc make tar; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    BASE_TOOLS_OK=0
    break
  fi
done

if [ "${INSTALL_BASE_PACKAGES:-auto}" = "0" ]; then
  echo "==> Base package install disabled (INSTALL_BASE_PACKAGES=0)"
elif [ "$FRESH_INSTALL" != "1" ] && [ "$BASE_TOOLS_OK" = "1" ] && [ "${FORCE_INSTALL:-0}" != "1" ]; then
  echo "==> Required base tools already present (skipping apt on existing install)"
elif [ -f /etc/planka-install.base ] && [ "${FORCE_INSTALL:-0}" != "1" ]; then
  echo "==> Base packages already installed (skipping apt)"
else
  echo "==> Installing base packages"
  $SUDO apt-get update -y
  $SUDO apt-get install -y \
    git curl rsync postgresql postgresql-contrib build-essential patch \
    ca-certificates gnupg lsb-release openssl sudo python3 python3-venv python3-pip
  $SUDO touch /etc/planka-install.base
fi

echo "==> Ensuring Node.js 24 LTS"
NODE_MAJOR="$(node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || true)"
NODE_MAJOR="${NODE_MAJOR:-0}"
if [ "$NODE_MAJOR" -lt 24 ]; then
  NODESOURCE_SCRIPT="/tmp/nodesource_setup_24.sh"
  curl -fsSL https://deb.nodesource.com/setup_24.x -o "$NODESOURCE_SCRIPT"
  $SUDO bash "$NODESOURCE_SCRIPT"
  rm -f "$NODESOURCE_SCRIPT"
  $SUDO apt-get install -y nodejs
fi
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js 24 installation failed"
  exit 1
fi
if [ -x /usr/bin/node ]; then
  NODE_BIN="/usr/bin/node"
else
  NODE_BIN="$(command -v node)"
  $SUDO ln -sf "$NODE_BIN" /usr/bin/node
fi
NPM_BIN="$(command -v npm)"
echo "    node: $("$NODE_BIN" -v), npm: $($NPM_BIN -v)"

# ---------- URLs / host ----------
if [ "$FRESH_INSTALL" = "1" ]; then
  if [ -n "${BASE_URL:-}" ]; then
    PLANKA_BASE_URL="$BASE_URL"
  elif [ -n "${PLANKA_DOMAIN:-}" ]; then
    if [[ "$PLANKA_DOMAIN" =~ ^https?:// ]]; then
      PLANKA_BASE_URL="$PLANKA_DOMAIN"
    else
      PLANKA_BASE_URL="http://${PLANKA_DOMAIN}"
    fi
  else
    PLANKA_BASE_URL="http://${PRIMARY_IP}"
  fi
else
  PLANKA_BASE_URL="$($SUDO grep -E '^BASE_URL=' "$PLANKA_DIR/.env" 2>/dev/null | head -n1 | cut -d= -f2- || true)"
  if [ -z "$PLANKA_BASE_URL" ]; then
    PLANKA_BASE_URL="http://${PRIMARY_IP}"
  fi
fi

if [[ ! "$PLANKA_BASE_URL" =~ ^https?://[^/]+ ]]; then
  echo "ERROR: BASE_URL must include a scheme and host, e.g. http://server-ip or https://planka.example.com"
  exit 1
fi

mapfile -t URL_PARTS < <(python3 - "$PLANKA_BASE_URL" <<'PY'
import sys
from urllib.parse import urlparse
u = urlparse(sys.argv[1])
print(u.hostname or 'localhost')
print(f"{u.scheme}://{u.netloc}")
PY
)
URL_HOST="${URL_PARTS[0]:-localhost}"
CORS_ORIGIN="${URL_PARTS[1]:-http://${URL_HOST}}"
SERVER_NAME="$URL_HOST"

# ---------- service users/dirs ----------
echo "==> Creating service users/dirs"
if ! id -u planka >/dev/null 2>&1; then
  $SUDO useradd --system --user-group --home-dir "$PLANKA_DIR" --shell /usr/sbin/nologin planka
fi
if ! id -u planka-insights >/dev/null 2>&1; then
  $SUDO useradd --system --user-group --home-dir "$INSIGHTS_DIR" --shell /usr/sbin/nologin planka-insights
fi

$SUDO mkdir -p "$PLANKA_DIR" "$PLANKA_DIR/data" "$PLANKA_DIR/logs" "$PLANKA_DIR/.tmp" "$PLANKA_DIR/public/insights" \
  "$INSIGHTS_DIR" "$REPORTS_DIR" "$AUTOMATION_DIR" \
  /opt/planka-calendar-feed /opt/planka-due-reminders /opt/planka-stale-reminders \
  /etc/planka-notify /etc/planka-insights /etc/planka-due-reminders /etc/planka-stale-reminders /etc/planka-calendar-feed \
  /var/log/planka-insights /var/lib/planka-insights /var/lib/planka-notify /var/lib/planka-due-reminders /var/lib/planka-stale-reminders
$SUDO chown -R planka:planka "$PLANKA_DIR"
$SUDO chown -R planka-insights:planka-insights /var/log/planka-insights /var/lib/planka-insights

# ---------- PostgreSQL ----------
echo "==> Configuring PostgreSQL database/users"
$SUDO systemctl enable --now postgresql

DB_NAME="planka"
DB_USER="planka"

psql_admin() {
  sudo -u postgres psql "$@"
}
role_exists() {
  psql_admin -tAc "SELECT 1 FROM pg_roles WHERE rolname='$1'" | grep -q 1
}
db_exists() {
  psql_admin -tAc "SELECT 1 FROM pg_database WHERE datname='$1'" | grep -q 1
}
sql_literal() {
  printf "%s" "$1" | sed "s/'/''/g"
}

if [ "$FRESH_INSTALL" = "1" ]; then
  DB_PASS="$(openssl rand -hex 16)"
  DB_PASS_SQL="$(sql_literal "$DB_PASS")"
  if role_exists "$DB_USER"; then
    psql_admin -v ON_ERROR_STOP=1 -c "ALTER ROLE $DB_USER WITH LOGIN PASSWORD '$DB_PASS_SQL';" >/dev/null
  else
    psql_admin -v ON_ERROR_STOP=1 -c "CREATE USER $DB_USER WITH PASSWORD '$DB_PASS_SQL';" >/dev/null
  fi
fi

if ! db_exists "$DB_NAME"; then
  psql_admin -v ON_ERROR_STOP=1 -c "CREATE DATABASE $DB_NAME OWNER $DB_USER;" >/dev/null
fi
psql_admin -d "$DB_NAME" -v ON_ERROR_STOP=1 -c "GRANT ALL PRIVILEGES ON DATABASE $DB_NAME TO $DB_USER;" >/dev/null
psql_admin -d "$DB_NAME" -v ON_ERROR_STOP=1 -c "GRANT ALL ON SCHEMA public TO $DB_USER;" >/dev/null

# Read-only user for Insights/Reports (only when Insights source is present).
RO_DB_PASS=""
if [ "$INSTALL_INSIGHTS" = "1" ]; then
  RO_CONFIG_PASS=""
  if [ -f /etc/planka-insights/config.json ]; then
    RO_CONFIG_PASS="$($SUDO python3 - <<'PY' 2>/dev/null || true
import json
try:
    print(json.load(open('/etc/planka-insights/config.json'))['database']['password'])
except Exception:
    pass
PY
)"
  fi
  if ! role_exists planka_ro; then
    RO_DB_PASS="${RO_CONFIG_PASS:-$(openssl rand -hex 16)}"
    RO_DB_PASS_SQL="$(sql_literal "$RO_DB_PASS")"
    psql_admin -v ON_ERROR_STOP=1 -c "CREATE USER planka_ro WITH PASSWORD '$RO_DB_PASS_SQL' CONNECTION LIMIT 5;" >/dev/null
  elif [ -z "$RO_CONFIG_PASS" ] || [ "$RO_CONFIG_PASS" = "CHANGE_ME" ]; then
    RO_DB_PASS="$(openssl rand -hex 16)"
    RO_DB_PASS_SQL="$(sql_literal "$RO_DB_PASS")"
    psql_admin -v ON_ERROR_STOP=1 -c "ALTER ROLE planka_ro WITH LOGIN PASSWORD '$RO_DB_PASS_SQL' CONNECTION LIMIT 5;" >/dev/null
  else
    RO_DB_PASS="$RO_CONFIG_PASS"
  fi
else
  echo "==> Skipping planka_ro role setup (Insights source not present)"
fi

# ---------- Planka app ----------
echo "==> Installing/updating Planka app"
if $SUDO systemctl is-active --quiet planka.service; then
  PLANKA_WAS_ACTIVE=1
  $SUDO systemctl stop planka.service
fi
$SUDO rsync -a --delete \
  --exclude '.env' --exclude 'logs/' --exclude 'node_modules/' --exclude '.venv/' \
  --exclude 'data/' --exclude '.tmp/' --exclude 'public/uploads/' --exclude 'public/insights/' \
  --exclude 'config/local.js' --exclude 'views/*.bak*' \
  "$REPO_DIR/planka-app/" "$PLANKA_DIR/"
$SUDO mkdir -p "$PLANKA_DIR/data" "$PLANKA_DIR/logs" "$PLANKA_DIR/.tmp" "$PLANKA_DIR/public/insights"
$SUDO chown -R planka:planka "$PLANKA_DIR"

if [ "$FRESH_INSTALL" = "1" ]; then
  SECRET_KEY="${SECRET_KEY:-$(openssl rand -hex 32)}"
  $SUDO tee "$PLANKA_DIR/.env" >/dev/null <<ENV
BASE_URL=$PLANKA_BASE_URL
DATABASE_URL=postgresql://$DB_USER:$DB_PASS@127.0.0.1:5432/$DB_NAME
SECRET_KEY=$SECRET_KEY
TRUST_PROXY=true
ENV
  $SUDO chown planka:planka "$PLANKA_DIR/.env"
  $SUDO chmod 600 "$PLANKA_DIR/.env"
else
  $SUDO chown planka:planka "$PLANKA_DIR/.env"
  $SUDO chmod 600 "$PLANKA_DIR/.env"
fi

run_in_planka() {
  sudo -H -u planka env HOME="$PLANKA_DIR" \
    bash -c 'cd "$1" && shift && exec "$@"' _ "$PLANKA_DIR" "$@"
}

run_in_planka "$NPM_BIN" ci --omit=dev
run_in_planka "$NPM_BIN" run db:init

ADMIN_CREATED=0
USER_COUNT="$(psql_admin -d "$DB_NAME" -tAc 'SELECT COUNT(*) FROM public.user_account' | tr -d '[:space:]')"
if [ "$USER_COUNT" = "0" ] && [ -n "${PLANKA_ADMIN_EMAIL:-}" ] && [ -n "${PLANKA_ADMIN_PASSWORD:-}" ]; then
  ADMIN_USERNAME="${PLANKA_ADMIN_USERNAME:-admin}"
  ADMIN_NAME="${PLANKA_ADMIN_NAME:-Administrator}"
  echo "==> Creating one bootstrap admin from CI secrets (no regular users)"
  sudo -H -u planka env HOME="$PLANKA_DIR" \
    DEFAULT_ADMIN_EMAIL="$PLANKA_ADMIN_EMAIL" \
    DEFAULT_ADMIN_PASSWORD="$PLANKA_ADMIN_PASSWORD" \
    DEFAULT_ADMIN_USERNAME="$ADMIN_USERNAME" \
    DEFAULT_ADMIN_NAME="$ADMIN_NAME" \
    bash -c 'cd "$1" && exec "$2" run db:init' _ "$PLANKA_DIR" "$NPM_BIN"
  ADMIN_CREATED=1
  USER_COUNT="$(psql_admin -d "$DB_NAME" -tAc 'SELECT COUNT(*) FROM public.user_account' | tr -d '[:space:]')"
  if [ "$USER_COUNT" = "0" ]; then
    echo "ERROR: bootstrap admin creation failed (no user created). Check Planka logs and admin secret values."
    exit 1
  fi
fi

if [ -n "${PLANKA_ADMIN_EMAIL:-}" ] && [ -z "${PLANKA_ADMIN_PASSWORD:-}" ] && [ "$USER_COUNT" = "0" ]; then
  echo "NOTE: PLANKA_ADMIN_EMAIL is set but PLANKA_ADMIN_PASSWORD is empty; skipping bootstrap admin."
fi

if [ "$USER_COUNT" = "0" ]; then
  echo "NOTE: No users were created. To bootstrap one admin, set PLANKA_ADMIN_EMAIL and PLANKA_ADMIN_PASSWORD secrets and re-run, or create one manually:"
  echo "      sudo -H -u planka env HOME=$PLANKA_DIR bash -c 'cd /var/www/planka && npm run db:create-admin-user'"
elif [ "$ADMIN_CREATED" = "1" ]; then
  echo "==> Bootstrap admin created from secrets (no other users created)"
else
  echo "==> Existing user accounts preserved (no new users created)"
fi

# Seed an EMPTY default project/board/lists. The script itself skips if a board
# already exists (except linking a newly created bootstrap admin to the seeded
# placeholder board).
if [ "$SEED_DEFAULT_LISTS" = "1" ]; then
  echo "==> Ensuring empty default board/lists (lists only; no cards/tasks)"
  $SUDO env LINK_ADMIN="$ADMIN_CREATED" \
    DEFAULT_PROJECT_NAME="$DEFAULT_PROJECT_NAME" \
    DEFAULT_BOARD_NAME="$DEFAULT_BOARD_NAME" \
    DEFAULT_LISTS="$DEFAULT_LISTS" \
    "$NODE_BIN" "$REPO_DIR/deploy/scripts/seed-default-board.js"
fi

# ---------- Automation scripts/configs ----------
echo "==> Installing automation scripts/configs"
$SUDO mkdir -p "$AUTOMATION_DIR"
for f in "$REPO_DIR"/deploy/scripts/*.js "$REPO_DIR"/deploy/scripts/*.sh; do
  [ -f "$f" ] || continue
  base="$(basename "$f")"
  [ "$base" = "install-server.sh" ] && continue
  $SUDO cp -a "$f" "$AUTOMATION_DIR/$base"
done
$SUDO chmod +x "$AUTOMATION_DIR"/*.sh "$AUTOMATION_DIR"/*.js 2>/dev/null || true

for f in planka-daily-digest.js planka-auto-archive.js planka-backup.sh; do
  $SUDO cp "$AUTOMATION_DIR/$f" "/usr/local/bin/$f"
  $SUDO chmod +x "/usr/local/bin/$f"
done

install_optional_script() {
  local src="$1"
  local dest="$2"
  if [ -f "$src" ]; then
    $SUDO cp "$src" "$dest"
    $SUDO chmod +x "$dest"
  else
    echo "==> Optional script not present in repo, skipping: $(basename "$src")"
  fi
}

install_optional_script "$AUTOMATION_DIR/planka-report.js" "$REPORTS_DIR/planka-report.js"
install_optional_script "$AUTOMATION_DIR/planka-due-reminder.js" /opt/planka-due-reminders/planka-due-reminder.js
install_optional_script "$AUTOMATION_DIR/planka-stale-reminder.js" /opt/planka-stale-reminders/planka-stale-reminder.js
install_optional_script "$AUTOMATION_DIR/planka-calendar-feed.js" /opt/planka-calendar-feed/planka-calendar-feed.js

# Config generation (only on first creation; existing configs are preserved)
if [ "$INSTALL_INSIGHTS" = "1" ]; then
  $SUDO env \
    RO_DB_PASS="$RO_DB_PASS" \
    GROQ_API_KEY_SET="${GROQ_API_KEY:+1}" \
    CORS_ORIGIN="$CORS_ORIGIN" \
    URL_HOST="$URL_HOST" \
    PRIMARY_IP="$PRIMARY_IP" \
    TZ_NAME="$TZ_NAME" \
    DEFAULT_BOARD_NAME="$DEFAULT_BOARD_NAME" \
    SMTP_HOST="${SMTP_HOST:-}" \
    SMTP_PORT="${SMTP_PORT:-}" \
    SMTP_SECURE="${SMTP_SECURE:-}" \
    SMTP_USER="${SMTP_USER:-}" \
    SMTP_PASS="${SMTP_PASS:-}" \
    SMTP_FROM="${SMTP_FROM:-}" \
    SMTP_TO="${SMTP_TO:-}" \
    CALENDAR_BOARD="${CALENDAR_BOARD:-}" \
    CALENDAR_NAME="${CALENDAR_NAME:-Planka Due Dates}" \
    STALE_LISTS="${STALE_LISTS:-}" \
    python3 - "$REPO_DIR" <<'PY'
import json, os, sys
from pathlib import Path

repo = Path(sys.argv[1])
env = os.environ

def write_json(path, data, mode=0o600):
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(data, indent=2) + "\n")
    os.chmod(p, mode)

# Insights config
ins_cfg_path = Path('/etc/planka-insights/config.json')
if not ins_cfg_path.exists():
    cfg = json.loads((repo / 'planka-insights/config/config.example.json').read_text())
    cfg['port'] = int(cfg.get('port') or 8090)
    cfg['bind'] = '127.0.0.1'
    cfg['plankaUrl'] = 'http://127.0.0.1:1337'
    cfg['database'] = {
        'host': '127.0.0.1',
        'port': 5432,
        'database': 'planka',
        'user': 'planka_ro',
        'password': env['RO_DB_PASS'],
    }
    origins = []
    for o in [env.get('CORS_ORIGIN', ''), 'http://localhost:1337', 'http://127.0.0.1:1337']:
        if o and o not in origins:
            origins.append(o)
    cfg['corsOrigins'] = origins
    hosts = []
    for h in [env.get('URL_HOST', ''), env.get('PRIMARY_IP', ''), 'localhost', '127.0.0.1']:
        if h and h not in hosts:
            hosts.append(h)
    cfg['corsHosts'] = hosts
    cfg['auditDir'] = '/var/log/planka-insights'
    ai = cfg.setdefault('ai', {})
    ai['enabled'] = bool(env.get('GROQ_API_KEY_SET') == '1')
    ai['provider'] = 'groq'
    ai['model'] = 'openai/gpt-oss-20b'
    ai['apiKeyFile'] = '/etc/planka-insights/groq.key'
    write_json(ins_cfg_path, cfg, 0o640)
else:
    # Preserve an existing config, but repair a placeholder/empty DB password
    # that was paired with a freshly rotated planka_ro password above.
    try:
        cfg = json.loads(ins_cfg_path.read_text())
        db = cfg.setdefault('database', {})
        if not db.get('password') or db.get('password') == 'CHANGE_ME':
            db['password'] = env['RO_DB_PASS']
            write_json(ins_cfg_path, cfg, 0o640)
    except Exception:
        pass

# Notify config (SMTP shared by digest and reminders)
notify_path = Path('/etc/planka-notify/config.json')
if not notify_path.exists():
    cfg = json.loads((repo / 'deploy/config/planka-notify.config.example.json').read_text())
    smtp = cfg.setdefault('smtp', {})
    if env.get('SMTP_HOST'):
        smtp['host'] = env['SMTP_HOST']
    if env.get('SMTP_PORT'):
        smtp['port'] = int(env['SMTP_PORT'])
    if env.get('SMTP_SECURE'):
        smtp['secure'] = env['SMTP_SECURE'].lower() in ('1', 'true', 'yes')
    if env.get('SMTP_USER'):
        smtp['user'] = env['SMTP_USER']
    if env.get('SMTP_PASS'):
        smtp['pass'] = env['SMTP_PASS']
    if env.get('SMTP_FROM'):
        smtp['from'] = env['SMTP_FROM']
    elif env.get('SMTP_USER'):
        smtp['from'] = f"Planka Notifications <{env['SMTP_USER']}>"
    if env.get('SMTP_TO'):
        smtp['to'] = env['SMTP_TO']
    elif env.get('SMTP_USER'):
        smtp['to'] = env['SMTP_USER']
    cfg['tz'] = env.get('TZ_NAME', 'Asia/Kolkata')
    write_json(notify_path, cfg, 0o600)

# Read notify config (possibly just written) for recipient fallbacks.
notify_cfg = {}
try:
    notify_cfg = json.loads(notify_path.read_text())
except Exception:
    pass
notify_to = str(env.get('SMTP_TO') or (notify_cfg.get('smtp') or {}).get('to') or '').strip()

# Due reminder config
due_path = Path('/etc/planka-due-reminders/config.json')
if not due_path.exists():
    cfg = json.loads((repo / 'deploy/config/planka-due-reminder.config.example.json').read_text())
    cfg['tz'] = env.get('TZ_NAME', 'Asia/Kolkata')
    if notify_to:
        cfg['to'] = notify_to
    write_json(due_path, cfg, 0o600)

# Stale reminder config (create, or repair placeholder recipient only)
stale_path = Path('/etc/planka-stale-reminders/config.json')
if not stale_path.exists():
    cfg = json.loads((repo / 'deploy/config/planka-stale-reminder.config.example.json').read_text())
    cfg['tz'] = env.get('TZ_NAME', 'Asia/Kolkata')
    if notify_to:
        cfg['to'] = notify_to
    if env.get('STALE_LISTS'):
        cfg['lists'] = [x.strip() for x in env['STALE_LISTS'].split(',') if x.strip()]
    write_json(stale_path, cfg, 0o600)
else:
    try:
        cfg = json.loads(stale_path.read_text())
        cur_to = str(cfg.get('to') or '').strip().lower()
        if notify_to and cur_to in ('', 'you@example.com'):
            cfg['to'] = notify_to
            write_json(stale_path, cfg, 0o600)
    except Exception:
        pass

# Calendar feed config
cal_path = Path('/etc/planka-calendar-feed/config.json')
if not cal_path.exists():
    cfg = json.loads((repo / 'deploy/config/planka-calendar-feed.config.example.json').read_text())
    cfg['boardName'] = env.get('CALENDAR_BOARD') or env.get('DEFAULT_BOARD_NAME', '')
    cfg['calendarName'] = env.get('CALENDAR_NAME', 'Planka Due Dates')
    cfg['tz'] = env.get('TZ_NAME', 'Asia/Kolkata')
    write_json(cal_path, cfg, 0o600)
PY

# Align Planka's same-origin Insights proxy host with the Insights bind address.
# Default 127.0.0.1 works for loopback-bound installs; LAN-bound installs (bind
# e.g. 192.168.2.86) need the explicit host or /insights/* returns 502.
if [ "$INSTALL_INSIGHTS" = "1" ] && [ -f /etc/planka-insights/config.json ] && [ -f "$PLANKA_DIR/.env" ]; then
  $SUDO python3 - "$PLANKA_DIR/.env" <<'PY'
import json, re, sys
env_path = sys.argv[1]
bind = ''
try:
    cfg = json.load(open('/etc/planka-insights/config.json'))
    raw = cfg.get('bind') or cfg.get('host') or ''
    bind = str(raw).strip()
except Exception:
    bind = ''
if bind in ('', '0.0.0.0', '::', '[::]'):
    bind = '127.0.0.1'
with open(env_path, 'r', encoding='utf-8') as fh:
    lines = fh.read().splitlines()
found = False
new_lines = []
for line in lines:
    if re.match(r'^\s*INSIGHTS_PROXY_HOST=', line):
        if not found:
            new_lines.append(f'INSIGHTS_PROXY_HOST={bind}')
            found = True
        continue
    new_lines.append(line)
if not found and bind != '127.0.0.1':
    new_lines.append(f'INSIGHTS_PROXY_HOST={bind}')
if new_lines != lines:
    with open(env_path, 'w', encoding='utf-8') as fh:
        fh.write('\n'.join(new_lines) + '\n')
PY
  $SUDO chown planka:planka "$PLANKA_DIR/.env"
  $SUDO chmod 600 "$PLANKA_DIR/.env"
fi

# Keys (never overwrite existing key files)
if [ "$INSTALL_INSIGHTS" = "1" ]; then
  if [ ! -f /etc/planka-insights/groq.key ]; then
    if [ -n "${GROQ_API_KEY:-}" ]; then
      printf '%s' "$GROQ_API_KEY" | $SUDO tee /etc/planka-insights/groq.key >/dev/null
    else
      : | $SUDO tee /etc/planka-insights/groq.key >/dev/null
    fi
  fi
  $SUDO chown planka-insights:planka-insights /etc/planka-insights/config.json /etc/planka-insights/groq.key 2>/dev/null || true
  $SUDO chmod 640 /etc/planka-insights/config.json 2>/dev/null || true
  $SUDO chmod 600 /etc/planka-insights/groq.key 2>/dev/null || true
fi

fi

# Notification email send flags (per-environment safety switches).
# Default is 0 (do not send); a deploy workflow must explicitly pass 1 for prod.
$SUDO mkdir -p /etc/planka-notify
$SUDO python3 - <<'PY'
import os
from pathlib import Path

def on(name):
    v = str(os.environ.get(name, '')).strip().lower()
    return '1' if v in ('1', 'true', 'yes', 'on') else '0'

keys = [
    'EMAIL_ENABLED_DAILY_DIGEST',
    'EMAIL_ENABLED_STALE_REMINDER',
    'EMAIL_ENABLED_DUE_REMINDER',
]
p = Path('/etc/planka-notify/email-flags.env')
p.parent.mkdir(parents=True, exist_ok=True)
p.write_text(''.join(f'{k}={on(k)}\n' for k in keys), encoding='utf-8')
os.chmod(p, 0o600)
PY
$SUDO chmod 600 /etc/planka-notify/email-flags.env
echo "==> Email send flags (/etc/planka-notify/email-flags.env):"
$SUDO sed 's/^/    /' /etc/planka-notify/email-flags.env

# State files needed by automation scripts
for state in /var/lib/planka-notify/state.json /var/lib/planka-due-reminders/state.json /var/lib/planka-stale-reminders/state.json; do
  [ -f "$state" ] || echo '{}' | $SUDO tee "$state" >/dev/null
  $SUDO chmod 600 "$state"
done

# ---------- Insights service ----------
if [ "$INSTALL_INSIGHTS" = "1" ]; then
  echo "==> Installing/updating Insights chatbot"
  if $SUDO systemctl is-active --quiet planka-insights.service; then
    INSIGHTS_WAS_ACTIVE=1
    $SUDO systemctl stop planka-insights.service
  fi
  $SUDO rsync -a --delete --exclude 'node_modules/' --exclude 'opencode/' \
    "$REPO_DIR/planka-insights/" "$INSIGHTS_DIR/"
  $SUDO chown -R root:root "$INSIGHTS_DIR"
  $SUDO mkdir -p "$INSIGHTS_DIR/opencode/work"
  $SUDO chown -R planka-insights:planka-insights "$INSIGHTS_DIR/opencode" /var/log/planka-insights /var/lib/planka-insights

  $SUDO bash -c 'cd "$1" && exec "$2" ci --omit=dev' _ "$INSIGHTS_DIR/app" "$NPM_BIN"
else
  echo "==> Insights source not present in repo; skipping Insights install"
fi

if [ "$INSTALL_INSIGHTS" = "1" ]; then
  echo "==> Creating/updating analytics schema and views"
  psql_admin -d "$DB_NAME" -v ON_ERROR_STOP=1 -c "CREATE SCHEMA IF NOT EXISTS analytics;" >/dev/null
  for sql in 01_schema.sql 03_views.sql bi_views.sql v_completion_events_v2.sql; do
    psql_admin -d "$DB_NAME" -v ON_ERROR_STOP=1 -f "$INSIGHTS_DIR/sql/$sql" >/dev/null
  done

  psql_admin -d "$DB_NAME" -v ON_ERROR_STOP=1 >/dev/null <<SQL
GRANT CONNECT ON DATABASE $DB_NAME TO planka_ro;
GRANT USAGE ON SCHEMA public TO planka_ro;
GRANT USAGE ON SCHEMA analytics TO planka_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO planka_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA analytics TO planka_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE planka IN SCHEMA public GRANT SELECT ON TABLES TO planka_ro;
ALTER DEFAULT PRIVILEGES IN SCHEMA analytics GRANT SELECT ON TABLES TO planka_ro;
SQL

  $SUDO cp "$INSIGHTS_DIR/systemd/planka-insights.service" /etc/systemd/system/planka-insights.service
else
  echo "==> Skipping analytics/Insights service install (Insights source not present)"
fi

# ---------- UI panel, reports, theme ----------
if [ "$INSTALL_INSIGHTS" = "1" ]; then
  echo "==> Installing UI panel + Reports button + Theme toggle"
  $SUDO mkdir -p "$PLANKA_DIR/public/insights"
  for f in panel.js reports-button.js theme.css theme-toggle.js; do
    $SUDO cp "$INSIGHTS_DIR/panel/$f" "$PLANKA_DIR/public/insights/$f"
  done
  $SUDO chown -R planka:planka "$PLANKA_DIR/public/insights"
  $SUDO chmod 644 "$PLANKA_DIR/public/insights/"*
else
  echo "==> Skipping Insights UI panel (Insights source not present)"
fi

if [ "$INSTALL_INSIGHTS" = "1" ]; then
$SUDO python3 - <<'PY'
import re

p = '/var/www/planka/views/index.ejs'
with open(p, 'r', encoding='utf-8') as fh:
    s = fh.read()

if '</head>' not in s or '</body>' not in s:
    raise SystemExit('ERROR: /var/www/planka/views/index.ejs is missing </head> or </body>')

# Remove any previous injected tags (with their own leading indentation and
# trailing newline) so re-running the installer never duplicates them.
s = re.sub(
    r'^[ \t]*<link\b[^>]*href="[^"]*theme\.css[^"]*"[^>]*>[ \t]*\r?\n?',
    '',
    s,
    flags=re.MULTILINE,
)
s = re.sub(
    r'^[ \t]*<script\b[^>]*src="[^"]*/insights/(?:panel\.js|reports-button\.js|theme-toggle\.js)[^"]*"[^>]*>\s*</script>[ \t]*\r?\n?',
    '',
    s,
    flags=re.MULTILINE,
)

head_tags = [
    '<link rel="stylesheet" href="<%- basePath %>/insights/theme.css?v=20261222a">',
]
body_tags = [
    '<script defer src="<%- basePath %>/insights/panel.js?v=20261214f" data-planka-insights="1"></script>',
    '<script defer src="<%- basePath %>/insights/reports-button.js?v=20261216c" data-planka-reports="1"></script>',
    '<script defer src="<%- basePath %>/insights/theme-toggle.js?v=20261222a" data-planka-theme="1"></script>',
]


def insert_before_close(text, close_tag, tags, use_last=False):
    matches = list(re.finditer(r'(?m)^([ \t]*)' + re.escape(close_tag), text))
    if not matches:
        raise SystemExit(f'ERROR: missing {close_tag} in index.ejs')
    match = matches[-1] if use_last else matches[0]
    indent = match.group(1)
    block = ''.join(f'{indent}{tag}\n' for tag in tags)
    return text[:match.start()] + block + text[match.start():]


s = insert_before_close(s, '</head>', head_tags)
s = insert_before_close(s, '</body>', body_tags, use_last=True)

with open(p, 'w', encoding='utf-8') as fh:
    fh.write(s)
PY
$SUDO chown planka:planka "$PLANKA_DIR/views/index.ejs"
else
  echo "==> Skipping index.ejs Insights/theme patch (Insights source not present)"
fi

# ---------- Systemd units ----------
echo "==> Installing systemd units/timers"
$SUDO cp "$REPO_DIR"/deploy/systemd/planka-*.service /etc/systemd/system/
$SUDO cp "$REPO_DIR"/deploy/systemd/planka-*.timer /etc/systemd/system/
# Retire legacy comment-notify watcher (feature removed).
$SUDO systemctl disable --now planka-comment-notify.service 2>/dev/null || true
$SUDO rm -f /etc/systemd/system/planka-comment-notify.service \
  /usr/local/bin/planka-comment-notify.js /usr/local/bin/planka-comment-watcher.sh \
  "$AUTOMATION_DIR/planka-comment-notify.js" "$AUTOMATION_DIR/planka-comment-watcher.sh"
$SUDO systemctl daemon-reload

# ---------- Nginx ----------
echo "==> Nginx install/config skipped (production does not use nginx)"

# ---------- Start services / timers ----------
echo "==> Starting services"
$SUDO systemctl enable planka.service
if [ "$INSTALL_INSIGHTS" = "1" ]; then
  $SUDO systemctl enable planka-insights.service
fi
$SUDO systemctl restart planka.service
PLANKA_RESTARTED=1

PLANKA_READY=0
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:1337/ >/dev/null 2>&1; then
    PLANKA_READY=1
    break
  fi
  sleep 1
done
if [ "$PLANKA_READY" != "1" ]; then
  echo "ERROR: Planka did not respond on 127.0.0.1:1337"
  $SUDO journalctl -u planka.service -n 80 --no-pager || true
  exit 1
fi

if [ "$INSTALL_INSIGHTS" = "1" ]; then
  $SUDO systemctl restart planka-insights.service
  INSIGHTS_RESTARTED=1
  INSIGHTS_READY=0
  INSIGHTS_HEALTH_URLS="$(python3 - <<'PY'
import json, subprocess
host=''
port=8090
try:
    d=json.load(open('/etc/planka-insights/config.json'))
    h=d.get('bind') or d.get('host')
    host=str(h).strip() if h is not None else ''
    port=int(d.get('port') or port)
except Exception:
    pass
candidates=[]
if host and host not in ('0.0.0.0','::'):
    candidates.append(host)
for h in ('127.0.0.1','localhost'):
    if h not in candidates:
        candidates.append(h)
try:
    ip = subprocess.check_output(['hostname','-I'], text=True).strip().split()[0]
    if ip and ip not in candidates:
        candidates.append(ip)
except Exception:
    pass
seen=set(); out=[]
for h in candidates:
    if h not in seen:
        seen.add(h); out.append(f'http://{h}:{port}/insights/health')
print(' '.join(out))
PY
)"
  for _ in $(seq 1 20); do
    for INSIGHTS_HEALTH_URL in $INSIGHTS_HEALTH_URLS; do
      if curl -fsS "$INSIGHTS_HEALTH_URL" 2>/dev/null \
          | python3 -c 'import json,sys; d=json.load(sys.stdin); raise SystemExit(0 if d.get("ok") and d.get("database") == "up" else 1)' 2>/dev/null; then
        INSIGHTS_READY=1
        break 2
      fi
    done
    sleep 1
  done
  if [ "$INSIGHTS_READY" != "1" ]; then
    echo "ERROR: Insights health check failed on $INSIGHTS_HEALTH_URLS"
    $SUDO journalctl -u planka-insights.service -n 80 --no-pager || true
    exit 1
  fi
  INSIGHTS_PROXY_READY=0
  for _ in $(seq 1 15); do
    if curl -fsS http://127.0.0.1:1337/insights/health 2>/dev/null \
        | python3 -c 'import json,sys; d=json.load(sys.stdin); raise SystemExit(0 if d.get("ok") and d.get("database") == "up" else 1)' 2>/dev/null; then
      INSIGHTS_PROXY_READY=1
      break
    fi
    sleep 1
  done
  if [ "$INSIGHTS_PROXY_READY" != "1" ]; then
    echo "ERROR: Insights same-origin proxy health check failed on 127.0.0.1:1337/insights/health (check INSIGHTS_PROXY_HOST in $PLANKA_DIR/.env matches Insights bind)"
    $SUDO journalctl -u planka.service -n 80 --no-pager || true
    exit 1
  fi
else
  echo "==> Insights health check skipped (not installed)"
fi

if [ "$ENABLE_TIMERS" = "1" ]; then
  echo "==> Enabling baseline automation timers"
  for t in \
    planka-daily-digest.timer planka-daily-digest-retry.timer \
    planka-backup.timer; do
    $SUDO systemctl enable --now "$t"
  done
  if [ "$ENABLE_AUTO_ARCHIVE" = "1" ]; then
    $SUDO systemctl enable --now planka-auto-archive.timer
  else
    echo "==> planka-auto-archive.timer not enabled (ENABLE_AUTO_ARCHIVE=$ENABLE_AUTO_ARCHIVE)"
  fi
  if [ "$ENABLE_SENSITIVE_TIMERS" = "1" ]; then
    echo "==> Enabling opt-in timers (daily-move, reminders, calendar feed)"
    for t in \
      planka-daily-move.timer planka-due-reminder.timer \
      planka-stale-reminder.timer planka-calendar-feed.timer; do
      $SUDO systemctl enable --now "$t"
    done
    $SUDO systemctl start planka-calendar-feed.service || true
  else
    echo "==> Opt-in timers installed but not enabled (ENABLE_SENSITIVE_TIMERS=$ENABLE_SENSITIVE_TIMERS)"
    if [ "$ENABLE_STALE_REMINDER" = "1" ]; then
      echo "==> Enabling stale-reminder timer only (ENABLE_STALE_REMINDER=$ENABLE_STALE_REMINDER)"
      $SUDO systemctl enable --now planka-stale-reminder.timer
    else
      echo "==> planka-stale-reminder.timer not enabled (ENABLE_STALE_REMINDER=$ENABLE_STALE_REMINDER)"
    fi
  fi
else
  echo "==> Timers installed but not enabled (ENABLE_TIMERS=$ENABLE_TIMERS)"
fi

# ---------- Summary ----------
echo "==> Full install/update complete"
echo "Planka URL : $PLANKA_BASE_URL"
echo "Also direct: http://${PRIMARY_IP}:1337 (UI); Insights/Reports API is proxied same-origin at /insights/* (sidecar listens on 127.0.0.1:8090)"
echo "Nginx      : skipped (production served via cloudflared/direct :1337)"
echo "DB         : planka (owner planka, read-only planka_ro)"
if [ "$ADMIN_CREATED" = "1" ]; then
  echo "Admin      : one bootstrap admin created from CI secrets"
elif [ "$USER_COUNT" = "0" ]; then
  echo "Admin      : none created automatically (zero users; configure PLANKA_ADMIN_EMAIL/PLANKA_ADMIN_PASSWORD or run db:create-admin-user)"
else
  echo "Admin      : existing accounts preserved"
fi
echo "Lists      : seed-default-board=$SEED_DEFAULT_LISTS (runs only when no board exists)"
echo "Configs    : /etc/planka-insights/config.json, /etc/planka-notify/config.json, /etc/planka-due-reminders/config.json, /etc/planka-stale-reminders/config.json, /etc/planka-calendar-feed/config.json"
echo "Timers     : baseline=$([ "$ENABLE_TIMERS" = "1" ] && echo enabled || echo not-enabled), auto-archive=$([ "$ENABLE_TIMERS" = "1" ] && [ "$ENABLE_AUTO_ARCHIVE" = "1" ] && echo enabled || echo not-enabled), stale-reminder=$([ "$ENABLE_TIMERS" = "1" ] && { [ "$ENABLE_SENSITIVE_TIMERS" = "1" ] || [ "$ENABLE_STALE_REMINDER" = "1" ]; } && echo enabled || echo not-enabled), opt-in=$([ "$ENABLE_TIMERS" = "1" ] && [ "$ENABLE_SENSITIVE_TIMERS" = "1" ] && echo enabled || echo not-enabled)"
