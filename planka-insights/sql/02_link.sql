-- planka-insights : link the Trello mirror to live Planka records.
-- Idempotent. Only writes to the analytics schema.

SET client_min_messages = warning;

-- ---------------------------------------------------------------- boards
INSERT INTO analytics.board_map (trello_board_id, planka_board_id)
SELECT m.value, b.id
FROM analytics.meta m
JOIN public.board b ON b.name = 'trello'
WHERE m.key = 'trello_board_id'
ON CONFLICT (trello_board_id) DO UPDATE SET planka_board_id = EXCLUDED.planka_board_id;

-- ---------------------------------------------------------------- members
-- 1) exact username, 2) exact display name, 3) explicit alias table
UPDATE analytics.trello_member SET planka_user_id = NULL, match_method = NULL;

UPDATE analytics.trello_member tm
SET planka_user_id = u.id, match_method = 'username'
FROM public.user_account u
WHERE lower(u.username) = lower(tm.username);

UPDATE analytics.trello_member tm
SET planka_user_id = u.id, match_method = 'full_name'
FROM public.user_account u
WHERE tm.planka_user_id IS NULL
  AND lower(u.name) = lower(tm.full_name);

-- known aliases (Trello username differs from Planka username)
UPDATE analytics.trello_member tm
SET planka_user_id = u.id, match_method = 'alias'
FROM public.user_account u
WHERE tm.planka_user_id IS NULL
  AND u.username = 'saksham'
  AND tm.username = 'sakshamgarcha1';

-- ---------------------------------------------------------------- cards
UPDATE analytics.trello_card SET planka_card_id = NULL, match_method = NULL;

-- unique card name in Planka -> exact match
UPDATE analytics.trello_card tc
SET planka_card_id = c.id, match_method = 'name_unique'
FROM (
  SELECT name, min(id) AS id
  FROM public.card
  GROUP BY name
  HAVING count(*) = 1
) c
WHERE tc.name = c.name;

-- ambiguous name -> disambiguate with the list name
UPDATE analytics.trello_card tc
SET planka_card_id = c.id, match_method = 'name_and_list'
FROM (
  SELECT cd.name, l.name AS list_name, min(cd.id) AS id
  FROM public.card cd
  JOIN public.list l ON l.id = cd.list_id
  GROUP BY cd.name, l.name
  HAVING count(*) = 1
) c
WHERE tc.planka_card_id IS NULL
  AND tc.name = c.name
  AND tc.list_name = c.list_name
  AND c.name IN (
    SELECT name FROM public.card GROUP BY name HAVING count(*) > 1
  );

-- still ambiguous (same name, same list) -> pair them up by position
WITH unmatched AS (
  SELECT tc.ext_id,
         tc.name,
         row_number() OVER (PARTITION BY tc.name ORDER BY tc.ext_id) AS rn
  FROM analytics.trello_card tc
  WHERE tc.planka_card_id IS NULL
),
candidates AS (
  SELECT c.id,
         c.name,
         row_number() OVER (PARTITION BY c.name ORDER BY c.id) AS rn
  FROM public.card c
  WHERE c.name IN (SELECT name FROM unmatched)
),
pairs AS (
  SELECT u.ext_id, k.id
  FROM unmatched u
  JOIN candidates k ON k.name = u.name AND k.rn = u.rn
)
UPDATE analytics.trello_card tc
SET planka_card_id = pairs.id, match_method = 'ordinal'
FROM pairs
WHERE tc.ext_id = pairs.ext_id;
