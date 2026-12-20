// The games list's two materializations (src/los/losDO.ts): games.ord, the
// numbered pager's index, and games.roster, the copy of each game's
// game_players rows the list views read instead. Both are derived data the
// upload and the rebase keep up to date, so what is pinned here is that they
// never disagree with what they were derived from — losCost.workers.test.ts
// pins what they save.

import { SELF, env, runInDurableObject } from "cloudflare:test";
import { fetchAs } from "./adminFetch";
import { beforeEach, describe, expect, it } from "vitest";
import { lavaReplay } from "./losFixtures";

const call = fetchAs((url, init) => SELF.fetch(url, init));
const BASE = "https://lavaos.test";
const HOUR_MS = 60 * 60 * 1000;
const T0 = Date.now() - 10 * 24 * HOUR_MS; // relative: fixed dates lapse every player

type Priv = {
  sql: SqlStorage;
  migrateColumns(): ReadonlySet<string>;
  ensurePlayerIndexes(): void;
  ensureDerived(added: ReadonlySet<string>): void;
};
const inDO = <T>(fn: (p: Priv) => T | Promise<T>) =>
  runInDurableObject(env.LOS.get(env.LOS.idFromName("singleton")), (i) => fn(i as unknown as Priv));

/** Game `n` (id g<100+n>): n hours after T0, the same 16 players shuffled per game. */
const game = (n: number, winner = Math.abs(n % 2)) =>
  lavaReplay({
    id: `g${100 + n}`,
    startTime: new Date(T0 + n * HOUR_MS).toISOString(),
    winner,
    teams: [
      Array.from({ length: 8 }, (_, i) => 100 + ((((n * 3 + i) % 16) + 16) % 16)),
      Array.from({ length: 8 }, (_, i) => 100 + ((((n * 3 + 8 + i) % 16) + 16) % 16)),
    ] as [number[], number[]],
  });

async function upload(games: unknown): Promise<any> {
  const res = await call(`${BASE}/api/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(games),
  });
  expect(res.status).toBe(200);
  return res.json();
}

async function getJson(path: string): Promise<any> {
  const res = await call(`${BASE}${path}`);
  expect(res.status).toBe(200);
  return res.json();
}

/** Every game id, newest first, read through the numbered pager. */
async function pagedIds(limit: number): Promise<string[]> {
  const out: string[] = [];
  for (let page = 1; ; page++) {
    const body = await getJson(`/api/games?page=${page}&limit=${limit}`);
    out.push(...body.games.map((g: any) => g.id));
    if (body.games.length < limit) return out;
  }
}

/** The same list through the keyset cursor, which never touches games.ord. */
async function keysetIds(): Promise<string[]> {
  const out: string[] = [];
  let next = "";
  for (;;) {
    const body = await getJson(`/api/games?limit=7${next}`);
    out.push(...body.games.map((g: any) => g.id));
    if (!body.next) return out;
    next = `&afterTime=${encodeURIComponent(body.next.afterTime)}&afterId=${body.next.afterId}`;
  }
}

/** Every page that draws a roster, as the API serves it now. */
async function rosterViews(ids: string[]) {
  return {
    list: (await getJson(`/api/games?page=1&limit=100&includePrivate=true`)).games,
    detail: await Promise.all(ids.map((id) => getJson(`/api/games/${id}?includePrivate=true`))),
    player: (await getJson(`/api/players/105/games?limit=100&includePrivate=true`)).games,
  };
}

/** The same pages served from game_players, with every roster copy dropped. */
async function rosterViewsFromGamePlayers(ids: string[]) {
  const saved = await inDO((p) => [...p.sql.exec(`SELECT id, roster FROM games`)]);
  await inDO((p) => p.sql.exec(`UPDATE games SET roster = NULL`));
  const views = await rosterViews(ids);
  await inDO((p) => {
    for (const r of saved) p.sql.exec(`UPDATE games SET roster = ? WHERE id = ?`, r.roster, r.id);
  });
  return views;
}

beforeEach(async () => {
  await call(`${BASE}/api/reset?confirm=true`, { method: "POST" });
});

describe("games list", () => {
  it("pages in (start_time, id) order however the games arrived", async () => {
    // In order, then a batch out of order, then late arrivals that land in
    // the middle and at the very start of the list.
    await upload([0, 2, 4, 6, 8, 10, 12, 14, 16, 18].map((n) => game(n)));
    await upload([30, 22, 26].map((n) => game(n)));
    await upload([game(5)]);
    const r = await upload([game(1), game(-3)]);
    expect(r.skipped).toEqual([]);
    await upload([game(20)]);

    const want = [30, 26, 22, 20, 18, 16, 14, 12, 10, 8, 6, 5, 4, 2, 1, 0, -3].map(
      (n) => `g${100 + n}`,
    );
    expect((await getJson(`/api/games?page=1&limit=100`)).games.map((g: any) => g.id)).toEqual(want);
    expect(await keysetIds()).toEqual(want);
    for (const limit of [1, 4, 5, 100]) expect(await pagedIds(limit)).toEqual(want);
    // A page past the end is empty, not the start of the list again.
    expect((await getJson(`/api/games?page=99&limit=5`)).games).toEqual([]);

    // games.ord itself: 1..N with no gaps or repeats.
    const ords = await inDO((p) => [...p.sql.exec(`SELECT ord FROM games ORDER BY start_time, id`)].map((r) => r.ord));
    expect(ords).toEqual(want.map((_, i) => i + 1));
  });

  it("serves the roster copy exactly as game_players would, after uploads and a rebase", async () => {
    await upload([0, 1, 2, 4].map((n) => game(n)));
    await upload([game(3)]); // late: stored "uploaded too late", no transitions
    const ids = ["g100", "g101", "g102", "g103", "g104"];
    expect(await rosterViews(ids)).toEqual(await rosterViewsFromGamePlayers(ids));

    // The rebase rewrites every transition from g103 on, so every copy from
    // there must follow — the late game now rated, the ones after it re-rated.
    const before = (await getJson(`/api/games/g104`)).teams;
    const res = await call(`${BASE}/api/games/g103/rebase`, { method: "POST" });
    expect(res.status).toBe(200);
    expect((await getJson(`/api/games/g103`)).ignored).toBe(false);
    expect((await getJson(`/api/games/g104`)).teams).not.toEqual(before);
    expect(await rosterViews(ids)).toEqual(await rosterViewsFromGamePlayers(ids));
  });

  it("derives both columns for a store from before them", async () => {
    await upload([0, 3, 1, 2].map((n) => game(n)));
    const ids = ["g100", "g101", "g102", "g103"];
    const want = await rosterViews(ids);
    const order = await pagedIds(3);

    // The old shape: no ord, no roster, no index over them.
    await inDO((p) => {
      p.sql.exec(`DROP INDEX idx_games_ord`);
      p.sql.exec(`ALTER TABLE games DROP COLUMN ord`);
      p.sql.exec(`ALTER TABLE games DROP COLUMN roster`);
    });
    // What the constructor runs on the first start after the deploy.
    await inDO((p) => {
      const added = p.migrateColumns();
      expect([...added].sort()).toEqual(["ord", "roster"]);
      p.ensurePlayerIndexes();
      p.ensureDerived(added);
    });

    expect(await inDO((p) => [...p.sql.exec(`SELECT 1 FROM games WHERE ord IS NULL OR roster IS NULL`)].length)).toBe(0);
    expect(await pagedIds(3)).toEqual(order);
    expect(await rosterViews(ids)).toEqual(want);
  });
});
