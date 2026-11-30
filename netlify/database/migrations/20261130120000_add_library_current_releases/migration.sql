-- A library skill's current version: the release that adding it today pins, as last seen (when someone adds it, or
-- by the hourly library check). A Set item pinned to a version with different files is offered this one as an
-- update. One row per library source; it moves back too when the library goes back to an earlier version.

CREATE TABLE library_current_releases (
  source_id uuid PRIMARY KEY REFERENCES skill_sources(id) ON DELETE RESTRICT,
  release_id uuid NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT library_current_releases_release_fk
    FOREIGN KEY (release_id, source_id) REFERENCES skill_releases(id, source_id) ON DELETE RESTRICT
);

-- Until now the newest release was the current one.
INSERT INTO library_current_releases (source_id, release_id)
SELECT DISTINCT ON (release.source_id) release.source_id, release.id
FROM skill_releases release
JOIN skill_sources source ON source.id = release.source_id AND source.kind = 'catalog'
ORDER BY release.source_id, release.created_at DESC, release.id DESC;
