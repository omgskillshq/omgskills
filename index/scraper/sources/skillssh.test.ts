import test from "node:test";
import assert from "node:assert/strict";
import {
  canKeepLastGoodSkillsShData,
  fetchSkillsShInstallTotals,
  fetchSkillsShAllTime,
  fetchSkillsShBoard,
  isSkillsShUnavailableError,
  searchSkillsSh,
  SkillsShUnavailableError,
} from "./skillssh.js";
import { octokit } from "../client.js";

function skill(source: string, skillId: string, installs: number) {
  return { source, skillId, name: skillId, installs };
}

test("raw source board keeps non-GitHub entries and only GitHub repos that exist", async () => {
  const originalFetch = globalThis.fetch, originalGet = octokit.rest.repos.get;
  const rows = [skill("uizze.sh", "ui-taste", 20_000), skill("raw-fake/kit", "hono", 9_000), skill("raw-new/repo", "new", 100)];
  let calls = 0;
  globalThis.fetch = (async input => { calls++; assert.equal(String(input), "https://skills.sh/api/skills/trending/0");
    return Response.json({ total: 3, skills: rows }); }) as typeof fetch;
  octokit.rest.repos.get = (async ({ owner, repo }: { owner: string; repo: string }) => {
    if (owner === "raw-fake") throw Object.assign(new Error("Not Found"), { status: 404 });
    return { data: { full_name: `${owner}/${repo}`, stargazers_count: 0, pushed_at: "2026-12-01T00:00:00Z", topics: [] } };
  }) as unknown as typeof originalGet;
  try {
    const board = await fetchSkillsShBoard({ topLimit: 50 });
    assert.deepEqual(board.entries, [rows[0], rows[2]]); assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; octokit.rest.repos.get = originalGet; }
});

for (const board of ["trending", "all-time", "hot"] as const) {
  for (const scenario of [
    { topLimit: 200, crawlAll: false, expectedCount: 200, pages: [0] },
    { topLimit: 205, crawlAll: false, expectedCount: 205, pages: [0, 1] },
    { topLimit: 1, crawlAll: true, expectedCount: 450, pages: [0, 1, 2] },
  ]) {
    test(`skills.sh ${board} reads zero-based pages for limit=${scenario.topLimit}, crawlAll=${scenario.crawlAll}`, async () => {
      const originalFetch = globalThis.fetch;
      const originalGet = octokit.rest.repos.get;
      const pages: number[] = [];
      const rows = Array.from({ length: 450 }, (_, index) =>
        skill(`pagination/${board}`, `skill-${index}`, 10_000 - index),
      );
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        const match = url.pathname.match(new RegExp(`^/api/skills/${board}/(\\d+)$`));
        assert.ok(match, `unexpected fetch: ${url}`);
        const page = Number(match[1]);
        assert.ok(scenario.pages.includes(page), `unexpected page: ${page}`);
        pages.push(page);
        return Response.json({
          total: rows.length,
          page,
          hasMore: (page + 1) * 200 < rows.length,
          skills: rows.slice(page * 200, (page + 1) * 200),
        });
      }) as typeof fetch;
      octokit.rest.repos.get = (async () => ({ data: {
        full_name: `pagination/${board}`,
        stargazers_count: 100,
        pushed_at: "2026-10-27T00:00:00Z",
        topics: [],
      } })) as unknown as typeof octokit.rest.repos.get;

      try {
        const hits = await searchSkillsSh({ board, ...scenario, pageConcurrency: 2, pageRetryBaseDelayMs: 0 });
        assert.deepEqual(pages.sort((a, b) => a - b), scenario.pages);
        assert.deepEqual(hits.map(hit => hit.id), rows.slice(0, scenario.expectedCount)
          .map(row => `${row.source}:${row.skillId}`));
        assert.deepEqual(hits.map(hit => hit.trending_rank),
          Array.from({ length: scenario.expectedCount }, (_, index) => index + 1));
        if (board === "all-time" && !scenario.crawlAll) {
          pages.length = 0;
          octokit.rest.repos.get = (async () => {
            throw new Error("install totals must not call GitHub");
          }) as unknown as typeof octokit.rest.repos.get;
          const totals = await fetchSkillsShInstallTotals({ topLimit: scenario.topLimit, pageRetryBaseDelayMs: 0 });
          assert.deepEqual(pages.sort((a, b) => a - b), scenario.pages);
          assert.deepEqual([...totals], rows.slice(0, scenario.expectedCount)
            .map(row => [`${row.source}:${row.skillId}`, row.installs]));
        }
      } finally {
        globalThis.fetch = originalFetch;
        octokit.rest.repos.get = originalGet;
      }
    });
  }
}

test("skills.sh preserves board rank install metadata and stable source label", async () => {
  const originalFetch = globalThis.fetch;
  const originalGet = octokit.rest.repos.get;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/skills/hot/0")) {
      return new Response(JSON.stringify({ total: 2, page: 0, hasMore: false, skills: [
        skill("owner/one", "alpha", 30),
        skill("owner/two", "beta", 20),
      ] }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  octokit.rest.repos.get = (async ({ owner, repo }: { owner: string; repo: string }) => ({
    data: {
      stargazers_count: repo === "one" ? 100 : 50,
      full_name: `${owner}/${repo}`,
      pushed_at: "2026-07-01T00:00:00Z",
      updated_at: "2026-07-01T00:00:00Z",
      topics: [owner, repo],
    },
  })) as unknown as typeof octokit.rest.repos.get;

  try {
    const hits = await searchSkillsSh({ board: "hot", topLimit: 2, pageConcurrency: 1, repoConcurrency: 1 });
    assert.deepEqual(hits.map((hit) => ({ id: hit.id, board: hit.board, rank: hit.trending_rank, installs: hit.installs, source: hit.trending_source })), [
      { id: "owner/one:alpha", board: "hot", rank: 1, installs: 30, source: "skills.sh" },
      { id: "owner/two:beta", board: "hot", rank: 2, installs: 20, source: "skills.sh" },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    octokit.rest.repos.get = originalGet;
  }
});

test("skills.sh all-time respects configured top limit", async () => {
  const originalFetch = globalThis.fetch;
  const originalGet = octokit.rest.repos.get;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/skills/all-time/0")) {
      return new Response(JSON.stringify({ total: 3, page: 0, hasMore: false, skills: [
        skill("owner/one", "alpha", 30),
        skill("owner/two", "beta", 20),
        skill("owner/three", "gamma", 10),
      ] }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  octokit.rest.repos.get = (async () => ({
    data: {
      stargazers_count: 100,
      full_name: "owner/repo",
      pushed_at: "2026-07-01T00:00:00Z",
      updated_at: "2026-07-01T00:00:00Z",
      topics: [],
    },
  })) as unknown as typeof octokit.rest.repos.get;

  try {
    const hits = await searchSkillsSh({ board: "all-time", topLimit: 2, pageConcurrency: 1, repoConcurrency: 1 });
    assert.deepEqual(hits.map((hit) => hit.id), ["owner/one:alpha", "owner/two:beta"]);
    assert.deepEqual(hits.map((hit) => hit.board), ["all-time", "all-time"]);
  } finally {
    globalThis.fetch = originalFetch;
    octokit.rest.repos.get = originalGet;
  }
});

test("skills.sh canonicalizes redirected repos from GitHub metadata", async () => {
  const originalFetch = globalThis.fetch;
  const originalGet = octokit.rest.repos.get;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/skills/all-time/0")) {
      return new Response(JSON.stringify({ total: 1, page: 0, hasMore: false, skills: [
        skill("alias/repo", "alpha", 30),
      ] }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  octokit.rest.repos.get = (async () => ({
    data: {
      full_name: "canonical/repo",
      stargazers_count: 100,
      pushed_at: "2026-07-01T00:00:00Z",
      updated_at: "2026-07-01T00:00:00Z",
      topics: [],
    },
  })) as unknown as typeof octokit.rest.repos.get;

  try {
    const hits = await searchSkillsSh({ board: "all-time", topLimit: 1, pageConcurrency: 1, repoConcurrency: 1 });
    assert.deepEqual(hits.map((hit) => ({
      id: hit.id,
      github_url: hit.github_url,
      author_handle: hit.author_handle,
    })), [
      {
        id: "canonical/repo:alpha",
        github_url: "https://github.com/canonical/repo",
        author_handle: "canonical",
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    octokit.rest.repos.get = originalGet;
  }
});

test("skills.sh collapses alias and canonical rows after metadata resolution", async () => {
  const originalFetch = globalThis.fetch;
  const originalGet = octokit.rest.repos.get;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/skills/all-time/0")) {
      return new Response(JSON.stringify({ total: 2, page: 0, hasMore: false, skills: [
        skill("alias/repo", "alpha", 30),
        skill("canonical/repo", "alpha", 10),
      ] }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  octokit.rest.repos.get = (async ({ owner, repo }: { owner: string; repo: string }) => ({
    data: {
      full_name: owner === "alias" ? "canonical/repo" : `${owner}/${repo}`,
      stargazers_count: 100,
      pushed_at: "2026-07-01T00:00:00Z",
      updated_at: "2026-07-01T00:00:00Z",
      topics: [],
    },
  })) as unknown as typeof octokit.rest.repos.get;

  try {
    const hits = await searchSkillsSh({ board: "all-time", topLimit: 2, pageConcurrency: 1, repoConcurrency: 1 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.id, "canonical/repo:alpha");
    assert.equal(hits[0]?.installs, 30);
  } finally {
    globalThis.fetch = originalFetch;
    octokit.rest.repos.get = originalGet;
  }
});

test("skills.sh retries temporary server errors", async () => {
  const originalFetch = globalThis.fetch;
  const originalGet = octokit.rest.repos.get;
  let attempts = 0;
  globalThis.fetch = (async () => {
    attempts += 1;
    if (attempts < 3) return new Response("temporary", { status: 500 });
    return new Response(JSON.stringify({
      total: 1,
      page: 0,
      hasMore: false,
      skills: [skill("retry/server", "alpha", 30)],
    }), { status: 200 });
  }) as typeof fetch;
  octokit.rest.repos.get = (async () => ({
    data: {
      full_name: "retry/server",
      stargazers_count: 100,
      pushed_at: "2026-07-01T00:00:00Z",
      updated_at: "2026-07-01T00:00:00Z",
      topics: [],
    },
  })) as unknown as typeof octokit.rest.repos.get;

  try {
    const hits = await searchSkillsSh({
      board: "all-time",
      topLimit: 1,
      pageConcurrency: 1,
      repoConcurrency: 1,
      pageRetryBaseDelayMs: 0,
    });
    assert.equal(attempts, 3);
    assert.equal(hits[0]?.id, "retry/server:alpha");
  } finally {
    globalThis.fetch = originalFetch;
    octokit.rest.repos.get = originalGet;
  }
});

test("skills.sh retries temporary network errors", async () => {
  const originalFetch = globalThis.fetch;
  const originalGet = octokit.rest.repos.get;
  let attempts = 0;
  globalThis.fetch = (async () => {
    attempts += 1;
    if (attempts === 1) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({
      total: 1,
      page: 0,
      hasMore: false,
      skills: [skill("retry/network", "alpha", 30)],
    }), { status: 200 });
  }) as typeof fetch;
  octokit.rest.repos.get = (async () => ({
    data: {
      full_name: "retry/network",
      stargazers_count: 100,
      pushed_at: "2026-07-01T00:00:00Z",
      updated_at: "2026-07-01T00:00:00Z",
      topics: [],
    },
  })) as unknown as typeof octokit.rest.repos.get;

  try {
    const hits = await searchSkillsSh({
      board: "all-time",
      topLimit: 1,
      pageConcurrency: 1,
      repoConcurrency: 1,
      pageRetryBaseDelayMs: 0,
    });
    assert.equal(attempts, 2);
    assert.equal(hits[0]?.id, "retry/network:alpha");
  } finally {
    globalThis.fetch = originalFetch;
    octokit.rest.repos.get = originalGet;
  }
});

test("skills.sh does not retry permanent client errors", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (async () => {
    attempts += 1;
    return new Response("missing", { status: 404 });
  }) as typeof fetch;

  try {
    await assert.rejects(
      searchSkillsSh({
        board: "all-time",
        topLimit: 1,
        pageConcurrency: 1,
        repoConcurrency: 1,
        pageRetryBaseDelayMs: 0,
      }),
      /skills\.sh page 0 failed \(404\)/,
    );
    assert.equal(attempts, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("skills.sh bounds timed-out page requests and marks the source unavailable", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    attempts += 1;
    assert.ok(init?.signal, "skills.sh request must include a timeout signal");
    throw new DOMException("request timed out", "TimeoutError");
  }) as typeof fetch;

  try {
    await assert.rejects(
      searchSkillsSh({
        board: "all-time",
        topLimit: 1,
        pageConcurrency: 1,
        repoConcurrency: 1,
        pageRetryBaseDelayMs: 0,
        requestTimeoutMs: 1,
      }),
      (error) => isSkillsShUnavailableError(error),
    );
    assert.equal(attempts, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("skills.sh availability failures can reuse only a real last-good dataset", () => {
  const unavailable = new SkillsShUnavailableError("unavailable");
  assert.equal(canKeepLastGoodSkillsShData(unavailable, 10), true);
  assert.equal(canKeepLastGoodSkillsShData(unavailable, 0), false);
  assert.equal(canKeepLastGoodSkillsShData(new Error("bad response shape"), 10), false);
});

test("skills.sh marks exhausted server retries as unavailable", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = (async () => {
    attempts += 1;
    return new Response("temporary", { status: 503 });
  }) as typeof fetch;

  try {
    await assert.rejects(
      searchSkillsSh({
        board: "all-time",
        topLimit: 1,
        pageConcurrency: 1,
        repoConcurrency: 1,
        pageRetryBaseDelayMs: 0,
      }),
      (error) => isSkillsShUnavailableError(error),
    );
    assert.equal(attempts, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("skills.sh keeps malformed successful responses fatal", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("not-json", { status: 200 })) as typeof fetch;

  try {
    await assert.rejects(
      searchSkillsSh({
        board: "all-time",
        topLimit: 1,
        pageConcurrency: 1,
        repoConcurrency: 1,
        pageRetryBaseDelayMs: 0,
      }),
      (error) => !isSkillsShUnavailableError(error),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("skills.sh install totals read only all-time board pages and key by lowercased id", async () => {
  const originalFetch = globalThis.fetch;
  const originalGet = octokit.rest.repos.get;
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input); urls.push(url);
    if (url.endsWith("/api/skills/all-time/0")) {
      return new Response(JSON.stringify({ total: 4, page: 0, hasMore: false, skills: [
        skill("Owner/Repo", "Alpha", 1_200_000),
        skill("owner/repo", "alpha", 900),
        skill("other/repo", "beta", 50),
        skill("not a repo", "gamma", 10),
      ] }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  octokit.rest.repos.get = (async () => { throw new Error("install totals must not call GitHub"); }) as unknown as typeof octokit.rest.repos.get;

  try {
    const totals = await fetchSkillsShInstallTotals({ topLimit: 10, pageConcurrency: 1 });
    assert.deepEqual([...totals.entries()], [["owner/repo:alpha", 1_200_000], ["other/repo:beta", 50]]);
    assert.ok(urls.every((url) => url.includes("/api/skills/all-time/")));
  } finally {
    globalThis.fetch = originalFetch;
    octokit.rest.repos.get = originalGet;
  }
});

test("skills.sh install totals reuse cached canonical repo identity", async () => {
  const originalFetch = globalThis.fetch;
  const originalGet = octokit.rest.repos.get;
  let board: "trending" | "all-time" = "trending";
  globalThis.fetch = (async () => new Response(JSON.stringify({
    total: 1,
    page: 0,
    hasMore: false,
    skills: [skill("redirect-test/old-repo", "alpha", board === "trending" ? 25 : 5_000)],
  }), { status: 200 })) as typeof fetch;
  octokit.rest.repos.get = (async () => ({
    data: {
      full_name: "redirect-test/new-repo",
      stargazers_count: 100,
      pushed_at: "2026-07-01T00:00:00Z",
      updated_at: "2026-07-01T00:00:00Z",
      topics: [],
    },
  })) as unknown as typeof octokit.rest.repos.get;

  try {
    const hits = await searchSkillsSh({ board, topLimit: 1, pageConcurrency: 1, repoConcurrency: 1 });
    board = "all-time";
    const totals = await fetchSkillsShInstallTotals({ topLimit: 1, pageConcurrency: 1 });

    assert.equal(hits[0]?.id, "redirect-test/new-repo:alpha");
    assert.equal(totals.get("redirect-test/new-repo:alpha"), 5_000);
  } finally {
    globalThis.fetch = originalFetch;
    octokit.rest.repos.get = originalGet;
  }
});

/** Serves `rows` in pages of 200 and records the pages read. */
async function withBoard<T>(rows: ReturnType<typeof skill>[], run: (pages: number[]) => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  const originalGet = octokit.rest.repos.get;
  // Every repo exists on GitHub unless its owner starts with "fake-".
  octokit.rest.repos.get = (async ({ owner, repo }: { owner: string; repo: string }) => {
    if (owner.startsWith("fake-")) throw Object.assign(new Error("Not Found"), { status: 404 });
    return { data: { full_name: `${owner}/${repo}`, stargazers_count: 1, pushed_at: "2026-12-01T00:00:00Z", topics: [] } };
  }) as unknown as typeof octokit.rest.repos.get;
  const pages: number[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const page = Number(String(input).split("/").at(-1));
    pages.push(page);
    return Response.json({ total: rows.length, page, skills: rows.slice(page * 200, (page + 1) * 200) });
  }) as typeof fetch;
  try { return await run(pages); } finally { globalThis.fetch = originalFetch; octokit.rest.repos.get = originalGet; }
}
const spam = (count: number) => Array.from({ length: count }, (_, n) => skill(`kit-${n}.surge.sh`, "react", 90_000));
const real = (count: number) => Array.from({ length: count }, (_, n) => skill("owner/repo", `skill-${n}`, 9_000 - n));
const isSpam = (entry: { source: string }) => entry.source.endsWith(".surge.sh");

test("a board topped by one host's spam is read past it, without the spam", async () => {
  // The Dec 2026 shape: 1,172 *.surge.sh entries first, then GitHub skills with a few other sites.
  const rows = [...spam(1172), skill("uizze.sh", "taste", 9_500), ...real(900)];
  await withBoard(rows, async pages => {
    const { entries } = await fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 });
    assert.deepEqual(pages.sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(entries.filter(entry => entry.source === "owner/repo").length, 500);
    assert.equal(entries.some(isSpam), false);
    assert.equal(entries[0]?.source, "uizze.sh");
  });
});

test("a smaller flood is dropped too, while a site with a normal share stays", async () => {
  // Dec 12-13: 60-66 surge.sh entries reached the public list. feishu.cn normally has 25-28.
  const feishu = Array.from({ length: 28 }, (_, n) => skill("open.feishu.cn", `feishu-${n}`, 9_900));
  await withBoard([...spam(60), ...feishu, ...real(900)], async () => {
    const { entries } = await fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 });
    assert.equal(entries.some(isSpam), false);
    assert.equal(entries.filter(entry => entry.source === "open.feishu.cn").length, 28);
    assert.equal(entries.length, 528);
  });
});

test("a board still flooded at the page cap counts as unavailable", async () => {
  await withBoard([...spam(9_000), ...real(900)], async pages => {
    await assert.rejects(fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 }),
      error => isSkillsShUnavailableError(error) && /flooded: only 0 real GitHub skills in its first 23 pages/.test(String(error)));
    assert.equal(pages.length, 23);
  });
  // Also when the whole board is spam and there is no further page.
  await withBoard(spam(300), async () => {
    await assert.rejects(fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 }), isSkillsShUnavailableError);
  });
});

test("a short but clean board is not called flooded", async () => {
  await withBoard([skill("uizze.sh", "taste", 10), ...real(40)], async () => {
    assert.equal((await fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 })).entries.length, 41);
  });
});

test("spam spread over many hosts cannot fill the list", async () => {
  const spread = Array.from({ length: 1172 }, (_, n) => skill(`kit-${n}.spam${n % 24}.com`, "react", 90_000));
  await withBoard([...spread, ...real(900)], async () => {
    const { entries } = await fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 });
    assert.equal(entries.length, 500);
    assert.ok(entries.every(entry => entry.source === "owner/repo"));
  });
});

test("a flooded all-time board still covers as many GitHub skills as asked for", async () => {
  // A trending skill missing from this list is marked new, so spam must not shrink it.
  await withBoard([...spam(1172), ...real(3_500)], async () => {
    const entries = await fetchSkillsShAllTime({ pageRetryBaseDelayMs: 0 });
    assert.equal(entries.length, 3_000);
    assert.equal(entries.some(isSpam), false);
  });
});

test("a board read past its spam to fewer than half the real skills keeps the last good list", async () => {
  await withBoard([...spam(4_400), ...real(900)], async () => {
    await assert.rejects(fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 }), isSkillsShUnavailableError);
  });
});

test("a rate limit is waited out for as long as skills.sh asks", async () => {
  const originalFetch = globalThis.fetch;
  const originalGet = octokit.rest.repos.get;
  octokit.rest.repos.get = (async () => ({ data: { full_name: "owner/repo", stargazers_count: 1,
    pushed_at: "2026-12-01T00:00:00Z", topics: [] } })) as unknown as typeof octokit.rest.repos.get;
  const originalSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  let attempts = 0;
  globalThis.fetch = (async () => ++attempts === 1
    ? new Response("slow down", { status: 429, headers: { "retry-after": "60" } })
    : Response.json({ total: 1, skills: real(1) })) as typeof fetch;
  globalThis.setTimeout = ((run: () => void, delay: number) => {
    delays.push(delay);
    return originalSetTimeout(run, 0);
  }) as typeof setTimeout;
  try {
    assert.equal((await fetchSkillsShBoard({ topLimit: 1 })).entries.length, 1);
    assert.deepEqual(delays, [60_000]);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    octokit.rest.repos.get = originalGet;
  }
});

test("only skills GitHub failed to answer for count as failed lookups", async () => {
  let failed = -1;
  const rows = [skill("lookup-old/r", "a", 3), skill("lookup-new/r", "a", 2), skill("lookup-down/r", "b", 1),
    skill("fake-gone/kit", "c", 1), skill("uizze.sh", "d", 1)];
  await withBoard(rows, async () => {
    const withinBoard = octokit.rest.repos.get;
    octokit.rest.repos.get = (async (args: { owner: string; repo: string }) => {
      if (args.owner === "lookup-down") throw Object.assign(new Error("Bad credentials"), { status: 401 });
      if (args.owner === "lookup-old") return { data: { full_name: `lookup-new/${args.repo}`, stargazers_count: 1,
        pushed_at: "2026-07-01T00:00:00Z", topics: [] } };
      return (withinBoard as unknown as (a: typeof args) => Promise<unknown>)(args);
    }) as unknown as typeof octokit.rest.repos.get;
    const hits = await searchSkillsSh({ board: "all-time", pageRetryBaseDelayMs: 0, onFailedLookups: count => { failed = count; } });
    assert.deepEqual(hits.map(hit => hit.id), ["lookup-new/r:a"]);
  });
  // The renamed and repeated rows and the repo that doesn't exist are not failures; the 401 is.
  assert.equal(failed, 1);
});

test("fake GitHub repos at the top of a board are read past and left out", async () => {
  // The Dec 21 shape: 538 of the first 599 GitHub rows came from 46 repos that don't exist.
  const fakes = Array.from({ length: 1100 }, (_, n) => skill(`fake-${n % 46}/react-nextjs-kit`, `skill-${n}`, 50_000));
  await withBoard([...fakes, skill("uizze.sh", "taste", 9_500), ...real(900)], async pages => {
    const { entries } = await fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 });
    assert.equal(entries.filter(entry => entry.source === "owner/repo").length, 500);
    assert.equal(entries.some(entry => entry.source.startsWith("fake-")), false);
    assert.equal(entries[0]?.source, "uizze.sh");
    assert.deepEqual(pages.sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

test("at the page cap, a list with half the asked-for real skills is used", async () => {
  // Dec 21: fake repos 23 pages deep left 387-404 real skills in reach.
  const fakes = Array.from({ length: 4_100 }, (_, n) => skill(`fake-${n % 300}/kit`, `skill-${n}`, 5_000));
  await withBoard([...fakes, ...real(250), ...fakes], async () => {
    assert.equal((await fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 })).entries.length, 250);
  });
  await withBoard([...fakes, ...real(249), ...fakes], async () => {
    await assert.rejects(fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 }), isSkillsShUnavailableError);
  });
});

test("repos GitHub blocked count as missing; many failed lookups stop the job", async () => {
  const rows = [...Array.from({ length: 30 }, (_, n) => skill(`blocked-${n}/kit`, `s-${n}`, 9_000)), ...real(40)];
  await withBoard(rows, async () => {
    const withinBoard = octokit.rest.repos.get;
    octokit.rest.repos.get = (async (args: { owner: string; repo: string }) => {
      if (args.owner.startsWith("blocked-")) throw Object.assign(new Error("Repository access blocked"), { status: 403 });
      return (withinBoard as unknown as (a: typeof args) => Promise<unknown>)(args);
    }) as unknown as typeof octokit.rest.repos.get;
    assert.equal((await fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 })).entries.length, 40);
  });
  await withBoard([...Array.from({ length: 30 }, (_, n) => skill(`quota-${n}/kit`, `s-${n}`, 9_000)), ...real(40)], async () => {
    const withinBoard = octokit.rest.repos.get;
    octokit.rest.repos.get = (async (args: { owner: string; repo: string }) => {
      if (args.owner.startsWith("quota-")) throw Object.assign(new Error("API rate limit exceeded"), { status: 403 });
      return (withinBoard as unknown as (a: typeof args) => Promise<unknown>)(args);
    }) as unknown as typeof octokit.rest.repos.get;
    await assert.rejects(fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 }),
      error => !isSkillsShUnavailableError(error) && /GitHub lookups failed for 30 of 31 repos/.test(String(error)));
  });
});

test("failed lookups add up over the whole board, and their skills are left out", async () => {
  // One failure on each extra page stays under the limit page by page, but not in total.
  const pageOf = (n: number) => [skill(`down-${n}/kit`, `d-${n}`, 5_000), ...Array.from({ length: 199 }, (_, i) =>
    skill(`fake-${n}-${i % 4}/kit`, `f-${n}-${i}`, 5_000))];
  await withBoard([...real(150), ...Array.from({ length: 22 }, (_, n) => pageOf(n)).flat()], async () => {
    const withinBoard = octokit.rest.repos.get;
    octokit.rest.repos.get = (async (args: { owner: string; repo: string }) => {
      if (args.owner.startsWith("down-")) throw Object.assign(new Error("API rate limit exceeded"), { status: 403 });
      return (withinBoard as unknown as (a: typeof args) => Promise<unknown>)(args);
    }) as unknown as typeof octokit.rest.repos.get;
    // Page 0: 1 failed of 6 repos, page 1: 1 of 9; together 2 of 11.
    await assert.rejects(fetchSkillsShBoard({ topLimit: 200, pageRetryBaseDelayMs: 0 }), /GitHub lookups failed for 2 of 11 repos/);
  });
  await withBoard([skill("down-x/kit", "d", 9_000), ...real(40)], async () => {
    const withinBoard = octokit.rest.repos.get;
    octokit.rest.repos.get = (async (args: { owner: string; repo: string }) => {
      if (args.owner === "down-x") throw Object.assign(new Error("Server Error"), { status: 502 });
      return (withinBoard as unknown as (a: typeof args) => Promise<unknown>)(args);
    }) as unknown as typeof octokit.rest.repos.get;
    const { entries } = await fetchSkillsShBoard({ topLimit: 500, pageRetryBaseDelayMs: 0 });
    assert.equal(entries.some(entry => entry.source === "down-x/kit"), false);
  });
});

test("a flooded all-time board needs every asked-for skill, even at the page cap", async () => {
  // 35 pages in reach hold 2,000 real skills: enough for trending's rule, not for all-time's 3,000.
  await withBoard([...spam(5_000), ...real(4_000)], async () => {
    await assert.rejects(fetchSkillsShAllTime({ pageRetryBaseDelayMs: 0 }), isSkillsShUnavailableError);
  });
});
