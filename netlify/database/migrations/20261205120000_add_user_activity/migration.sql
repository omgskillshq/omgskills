-- A person's own activity: the main things they did, newest first on their Activity page. Written in the same
-- transaction as the change, so a change that's rolled back leaves no entry. Names are kept so an entry still reads
-- after the skill or Set is gone. Entries older than a year are dropped when the page is read.
CREATE TABLE IF NOT EXISTS user_activity (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event text NOT NULL,
  skill_name text,
  catalog_skill_id text,
  group_id uuid REFERENCES skill_groups(id) ON DELETE SET NULL,
  set_name text,
  -- The Set's new visibility, or the email invited or no longer invited.
  detail text,
  -- The time of the entry itself (not its transaction's start), so a Set made with skills lists them in order.
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT user_activity_event_check CHECK (
    (event IN ('skill_added', 'skill_removed') AND (skill_name IS NOT NULL OR catalog_skill_id IS NOT NULL) AND set_name IS NULL)
    OR (event IN ('skill_favorited', 'skill_unfavorited') AND (skill_name IS NOT NULL OR catalog_skill_id IS NOT NULL))
    OR (event IN ('set_created', 'set_deleted') AND set_name IS NOT NULL)
    OR (event IN ('set_skill_added', 'set_skill_removed') AND set_name IS NOT NULL AND (skill_name IS NOT NULL OR catalog_skill_id IS NOT NULL))
    OR (event = 'set_visibility' AND set_name IS NOT NULL AND detail IN ('private', 'restricted', 'public'))
    OR (event IN ('set_invited', 'set_uninvited') AND set_name IS NOT NULL AND detail IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS user_activity_user_created_idx ON user_activity (user_id, created_at DESC);
-- Deleting a Set clears its link here.
CREATE INDEX IF NOT EXISTS user_activity_group_idx ON user_activity (group_id) WHERE group_id IS NOT NULL;
