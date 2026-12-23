#!/usr/bin/env python3
"""
planka-insights : Trello export loader (phase 1, read-only history import)

Reads a Trello board JSON export and emits a SQL script that COPY-loads it into
the `analytics` schema. It never touches a Planka table.

Usage (run as the postgres OS user):
    python3 load-trello.py --json /path/to/export.json --out /tmp/load.sql

Then:
    psql -d planka -f /tmp/load.sql
"""

import argparse
import json
import sys
from datetime import datetime, timezone

TABLES = [
    ("analytics.trello_member", ["ext_id", "username", "full_name"]),
    ("analytics.trello_list", ["ext_id", "name", "is_closed", "position"]),
    (
        "analytics.trello_card",
        [
            "ext_id", "name", "ext_list_id", "list_name", "is_closed",
            "short_link", "url", "due_at", "is_due_complete",
            "created_at", "last_activity_at",
        ],
    ),
    (
        "analytics.trello_action",
        [
            "ext_id", "ext_board_id", "occurred_at", "action_type",
            "ext_member_id", "ext_card_id", "card_name",
            "list_before", "list_after", "body", "raw",
        ],
    ),
]


def esc(value):
    """Escape a value for COPY ... FROM STDIN (text format)."""
    if value is None:
        return r"\N"
    if isinstance(value, bool):
        return "t" if value else "f"
    if isinstance(value, (dict, list)):
        value = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    text = str(value)
    if text == "":
        return r"\N"
    return (
        text.replace("\\", "\\\\")
        .replace("\t", "\\t")
        .replace("\n", "\\n")
        .replace("\r", "\\r")
    )


def ts(value):
    """Normalise a Trello ISO timestamp to a timezone-aware ISO string."""
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).isoformat()


def derive_action(row):
    """Map a Trello action to our normalised columns."""
    data = row.get("data") or {}
    action_type = row.get("type") or "unknown"
    list_before = list_after = body = None

    if action_type == "updateCard":
        lb = data.get("listBefore")
        la = data.get("listAfter")
        if isinstance(lb, dict):
            list_before = lb.get("name")
        if isinstance(la, dict):
            list_after = la.get("name")
        old = data.get("old")
        card = data.get("card") or {}
        if isinstance(old, dict) and "closed" in old:
            body = "archived" if card.get("closed") else "reopened"
    elif action_type == "commentCard":
        body = data.get("text")
    elif action_type == "updateCheckItemStateOnCard":
        check_item = data.get("checkItem") or {}
        body = check_item.get("state")

    return action_type, list_before, list_after, body


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--json", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    with open(args.json, "r", encoding="utf-8") as handle:
        export = json.load(handle)

    board_id = export.get("id")
    cards = export.get("cards") or []
    lists = export.get("lists") or []
    members = export.get("members") or []
    actions = export.get("actions") or []

    if not cards or not actions:
        sys.exit("refusing to load: export has no cards or no actions")

    list_names = {row.get("id"): row.get("name") for row in lists}

    # earliest createCard per card gives a usable creation timestamp
    created = {}
    last_activity = {}
    for action in actions:
        when = action.get("date")
        if not when:
            continue
        card = (action.get("data") or {}).get("card") or {}
        cid = card.get("id") or (action.get("data") or {}).get("idCard")
        if not cid:
            continue
        if when > (last_activity.get(cid) or ""):
            last_activity[cid] = when
        if action.get("type") == "createCard":
            if when < (created.get(cid) or "9999"):
                created[cid] = when

    rows = {
        "analytics.trello_member": [
            [m.get("id"), m.get("username"), m.get("fullName")] for m in members
        ],
        "analytics.trello_list": [
            [l.get("id"), l.get("name"), bool(l.get("closed")), l.get("pos")]
            for l in lists
        ],
        "analytics.trello_card": [
            [
                c.get("id"),
                c.get("name"),
                c.get("idList"),
                list_names.get(c.get("idList")),
                bool(c.get("closed")),
                c.get("shortLink"),
                c.get("url"),
                ts(c.get("due")),
                c.get("dueComplete"),
                ts(created.get(c.get("id"))),
                ts(last_activity.get(c.get("id"))),
            ]
            for c in cards
        ],
        "analytics.trello_action": [
            [
                a.get("id"),
                board_id,
                ts(a.get("date")),
                derive_action(a)[0],
                a.get("idMemberCreator"),
                ((a.get("data") or {}).get("card") or {}).get("id")
                or (a.get("data") or {}).get("idCard"),
                ((a.get("data") or {}).get("card") or {}).get("name"),
                derive_action(a)[1],
                derive_action(a)[2],
                derive_action(a)[3],
                json.dumps(a.get("data") or {}, ensure_ascii=False),
            ]
            for a in actions
        ],
    }

    dates = [ts(a.get("date")) for a in actions]
    dates = [d for d in dates if d]

    meta = {
        "trello_board_id": board_id,
        "trello_board_name": export.get("name"),
        "trello_board_url": export.get("url"),
        "trello_export_last_activity": ts(export.get("dateLastActivity")),
        "trello_action_count": len(actions),
        "trello_card_count": len(cards),
        "trello_coverage_start": min(dates) if dates else None,
        "trello_coverage_end": max(dates) if dates else None,
        "definition_completed": "moved into Done or Daily-completed-tasks",
        "definition_headline_metric": "distinct cards",
        "definition_timezone": "UTC",
        "loaded_from": args.json,
    }

    out = []
    out.append("SET client_min_messages = warning;")
    out.append("BEGIN;")
    out.append(
        "TRUNCATE analytics.trello_action, analytics.trello_card, "
        "analytics.trello_list, analytics.trello_member;"
    )

    for table, columns in TABLES:
        out.append(f"COPY {table} ({', '.join(columns)}) FROM STDIN;")
        for row in rows[table]:
            out.append("\t".join(esc(value) for value in row))
        out.append("\\.")

    for key, value in meta.items():
        out.append(
            "INSERT INTO analytics.meta (key, value) VALUES ("
            f"'{key}', {quote(value)}) "
            "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();"
        )

    out.append("COMMIT;")
    out.append("ANALYZE analytics.trello_action;")
    out.append("ANALYZE analytics.trello_card;")

    with open(args.out, "w", encoding="utf-8") as handle:
        handle.write("\n".join(out) + "\n")

    print(
        f"wrote {args.out}: {len(rows['analytics.trello_action'])} actions, "
        f"{len(rows['analytics.trello_card'])} cards, "
        f"{len(rows['analytics.trello_list'])} lists, "
        f"{len(rows['analytics.trello_member'])} members"
    )


def quote(value):
    if value is None:
        return "NULL"
    return "'" + str(value).replace("'", "''") + "'"


if __name__ == "__main__":
    main()
