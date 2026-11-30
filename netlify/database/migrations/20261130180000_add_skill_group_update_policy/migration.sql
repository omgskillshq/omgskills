-- How a Set takes new versions of its skills: the owner reviews each one (the default), they go in on their own
-- once ready, or the Set stays at the versions it has.
ALTER TABLE skill_groups
  ADD COLUMN IF NOT EXISTS update_policy text NOT NULL DEFAULT 'review';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'skill_groups_update_policy_check') THEN
    ALTER TABLE skill_groups
      ADD CONSTRAINT skill_groups_update_policy_check CHECK (update_policy IN ('review', 'auto', 'frozen'));
  END IF;
END $$;

-- The background pass that moves auto Sets forward reads only those.
CREATE INDEX IF NOT EXISTS skill_groups_auto_update_idx ON skill_groups (id) WHERE update_policy = 'auto';
