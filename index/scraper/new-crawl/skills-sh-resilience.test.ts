import test from "node:test";
import assert from "node:assert/strict";
import { runPeriodicSkillsShSources } from "./build-shadow.js";
import {
  searchSkillsSh,
  SkillsShUnavailableError,
  type SkillsShHit,
} from "../sources/skillssh.js";

function hit(board: "all-time"): SkillsShHit {
  return {
    id: `owner/repo:${board}`,
    path: "skills/example/SKILL.md",
    skill_name_hint: board,
    github_url: "https://github.com/owner/repo",
    author_handle: "owner",
    installs: 100,
    trending_rank: 1,
    trending_source: "skills.sh",
    board,
  };
}

test("the crawl reads the one list skills.sh still serves, and goes on when it is unavailable", async () => {
  const boards: unknown[] = [];
  const ok = await runPeriodicSkillsShSources(async (options = {}) => { boards.push(options.board); return [hit("all-time")]; });
  assert.deepEqual(boards, ["all-time"]);
  assert.deepEqual(ok.map(run => [run.summary.source, run.summary.hitCount, run.warning]), [["skillssh:all-time", 1, null]]);

  const down = await runPeriodicSkillsShSources(async () => { throw new SkillsShUnavailableError("temporary timeout"); });
  assert.deepEqual(down.map(run => [run.summary.hitCount, run.warning]),
    [[0, "skillssh:all-time unavailable; existing library data preserved"]]);
});

test("periodic skills.sh keeps unexpected failures blocking", async () => {
  const search: typeof searchSkillsSh = async () => {
    throw new Error("malformed successful response");
  };

  await assert.rejects(
    runPeriodicSkillsShSources(search),
    /malformed successful response/,
  );
});
