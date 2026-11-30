-- Sets update automatically: new versions reach people on their own, and only a version the safety scan flags (or
-- couldn't fully check) waits for the owner. Sets on "review" switch to automatic, each with a history line (no
-- person: omgskills made the change), unless the owner chose the setting themselves. Frozen Sets stay frozen.
-- Favorites keep "review": they don't take automatic updates.
-- The column's default stays 'review' (what Favorites need, and safe while older code is still running); the app
-- names 'auto' when it makes a Set.
WITH switched AS (
  UPDATE skill_groups SET update_policy = 'auto'
  WHERE update_policy = 'review' AND NOT is_favorites
    AND NOT EXISTS (
      SELECT 1 FROM skill_group_history chosen
      WHERE chosen.group_id = skill_groups.id AND chosen.event = 'policy_changed' AND chosen.actor_user_id IS NOT NULL
    )
  RETURNING id
)
INSERT INTO skill_group_history (group_id, event, update_policy)
SELECT id, 'policy_changed', 'auto' FROM switched;
