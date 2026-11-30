-- Contributors: people the owner invited by email who may also add skills to the Set (their own saved skills, and
-- library skills) and take out what they added.
ALTER TABLE skill_group_allowed_emails
  ADD COLUMN IF NOT EXISTS can_contribute boolean NOT NULL DEFAULT false;

-- Who added each skill. A contributor's saved skill is shared through the Set because they added it; the owner's own
-- additions, and those from before this, are the owner's.
ALTER TABLE skill_group_items
  ADD COLUMN IF NOT EXISTS added_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS skill_group_items_added_by_idx ON skill_group_items (added_by_user_id) WHERE added_by_user_id IS NOT NULL;

-- The Set's history also says who added and who took out each skill.
ALTER TABLE skill_group_history DROP CONSTRAINT IF EXISTS skill_group_history_event_check;
ALTER TABLE skill_group_history ADD CONSTRAINT skill_group_history_event_check CHECK (
  (event IN ('update_approved', 'update_auto', 'library_linked', 'item_added', 'item_removed')
    AND skill_name IS NOT NULL AND update_policy IS NULL)
  OR (event = 'policy_changed' AND update_policy IN ('review', 'auto', 'frozen') AND skill_name IS NULL)
);
