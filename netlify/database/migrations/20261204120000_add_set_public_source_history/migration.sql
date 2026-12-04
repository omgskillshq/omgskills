-- The Set's history also says when a skill added from the owner's Mac, which couldn't sync, started installing from
-- its public GitHub folder (one the library lists reads as switched to the library's version, as before).
ALTER TABLE skill_group_history DROP CONSTRAINT IF EXISTS skill_group_history_event_check;
ALTER TABLE skill_group_history ADD CONSTRAINT skill_group_history_event_check CHECK (
  (event IN ('update_approved', 'update_auto', 'library_linked', 'public_linked', 'item_added', 'item_removed')
    AND skill_name IS NOT NULL AND update_policy IS NULL)
  OR (event = 'policy_changed' AND update_policy IN ('review', 'auto', 'frozen') AND skill_name IS NULL)
);
