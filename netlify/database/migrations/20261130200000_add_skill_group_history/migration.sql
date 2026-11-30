-- A Set's history: each skill moved to a newer version (approved by a person, put in by auto-update, or a shared copy
-- turned into the library skill it matched) and each change to the Set's updates setting, with who did it and when. The skill's name is kept so the entry still reads
-- after the skill leaves the Set.
CREATE TABLE IF NOT EXISTS skill_group_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES skill_groups(id) ON DELETE CASCADE,
  event text NOT NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  item_id uuid REFERENCES skill_group_items(id) ON DELETE SET NULL,
  skill_name text,
  from_release_id uuid REFERENCES skill_releases(id) ON DELETE SET NULL,
  to_release_id uuid REFERENCES skill_releases(id) ON DELETE SET NULL,
  update_policy text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT skill_group_history_event_check CHECK (
    (event IN ('update_approved', 'update_auto', 'library_linked') AND skill_name IS NOT NULL AND update_policy IS NULL)
    OR (event = 'policy_changed' AND update_policy IN ('review', 'auto', 'frozen') AND skill_name IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS skill_group_history_group_created_idx ON skill_group_history (group_id, created_at DESC);
-- Deleting a user, an item or a version clears its links here, so each is indexed.
CREATE INDEX IF NOT EXISTS skill_group_history_actor_idx ON skill_group_history (actor_user_id) WHERE actor_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS skill_group_history_item_idx ON skill_group_history (item_id) WHERE item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS skill_group_history_from_release_idx ON skill_group_history (from_release_id) WHERE from_release_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS skill_group_history_to_release_idx ON skill_group_history (to_release_id) WHERE to_release_id IS NOT NULL;
