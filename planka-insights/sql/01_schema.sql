-- planka-insights : analytics schema (read-only reporting layer)
-- Safe to re-run: no DROP, no change to any Planka table.
-- Owner: postgres. Consumers: planka_ro (SELECT on views only).

SET client_min_messages = warning;

CREATE TABLE IF NOT EXISTS analytics.meta (
  key        text PRIMARY KEY,
  value      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- trello board -> planka board
CREATE TABLE IF NOT EXISTS analytics.board_map (
  trello_board_id text PRIMARY KEY,
  planka_board_id bigint NOT NULL
);

-- trello member -> planka user
CREATE TABLE IF NOT EXISTS analytics.trello_member (
  ext_id         text PRIMARY KEY,
  username       text,
  full_name      text,
  planka_user_id bigint,
  match_method   text
);

CREATE TABLE IF NOT EXISTS analytics.trello_list (
  ext_id    text PRIMARY KEY,
  name      text,
  is_closed boolean,
  position  double precision
);

CREATE TABLE IF NOT EXISTS analytics.trello_card (
  ext_id           text PRIMARY KEY,
  name             text NOT NULL,
  ext_list_id      text,
  list_name        text,
  is_closed        boolean,
  short_link       text,
  url              text,
  due_at           timestamptz,
  is_due_complete  boolean,
  created_at       timestamptz,
  last_activity_at timestamptz,
  planka_card_id   bigint,
  match_method     text
);
CREATE INDEX IF NOT EXISTS idx_tc_name        ON analytics.trello_card (name);
CREATE INDEX IF NOT EXISTS idx_tc_planka_card ON analytics.trello_card (planka_card_id);

CREATE TABLE IF NOT EXISTS analytics.trello_action (
  ext_id        text PRIMARY KEY,
  ext_board_id  text,
  occurred_at   timestamptz NOT NULL,
  action_type   text NOT NULL,
  ext_member_id text,
  ext_card_id   text,
  card_name     text,
  list_before   text,
  list_after    text,
  body          text,
  raw           jsonb
);
CREATE INDEX IF NOT EXISTS idx_ta_time  ON analytics.trello_action (occurred_at);
CREATE INDEX IF NOT EXISTS idx_ta_type  ON analytics.trello_action (action_type);
CREATE INDEX IF NOT EXISTS idx_ta_card  ON analytics.trello_action (ext_card_id);
CREATE INDEX IF NOT EXISTS idx_ta_board ON analytics.trello_action (ext_board_id);

-- remove the "imported comment" footer that Planka adds to migrated comments
CREATE OR REPLACE FUNCTION analytics.strip_import_note(t text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT btrim(
           regexp_replace(
             regexp_replace(coalesce(t, ''), '\*Note: imported comment[^*]*\*', '', 'g'),
             '\s*-{3,}\s*$', ''
           )
         );
$$;

-- normalise free text for duplicate detection
CREATE OR REPLACE FUNCTION analytics.norm_text(t text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT btrim(regexp_replace(lower(analytics.strip_import_note(t)), '\s+', ' ', 'g'));
$$;

-- username of the original author recorded in an imported-comment footer
CREATE OR REPLACE FUNCTION analytics.imported_author(t text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT substring(coalesce(t, '') from '\(([^)]+)\) on \d{4}-');
$$;

-- original timestamp recorded in an imported-comment footer
CREATE OR REPLACE FUNCTION analytics.imported_at(t text)
RETURNS timestamptz
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT substring(coalesce(t, '') from 'on (\d{4}-\d{2}-\d{2}T[0-9:.]+Z)')::timestamptz;
$$;
