-- Sets update automatically by default: new versions reach people on their own, and only a version the safety scan
-- flags (or couldn't fully read) waits for the owner. Sets on "review" switch to automatic, each with a history line
-- (no person: omgskills made the change). Frozen Sets stay frozen. Favorites keep "review": they don't take
-- automatic updates.
ALTER TABLE skill_groups ALTER COLUMN update_policy SET DEFAULT 'auto';

WITH switched AS (
  UPDATE skill_groups SET update_policy = 'auto'
  WHERE update_policy = 'review' AND NOT is_favorites
  RETURNING id
)
INSERT INTO skill_group_history (group_id, event, update_policy)
SELECT id, 'policy_changed', 'auto' FROM switched;
