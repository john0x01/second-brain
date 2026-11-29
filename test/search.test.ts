import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { keywords } from "../src/index/stores";
import { fuse, type Hit } from "../src/search/fuse";
import { buildFtsQuery, terms } from "../src/search/query";
import { search, SearchUnavailable } from "../src/search/search";

const hit = (path: string, seq = 0): Hit => ({ path, seq, text: `${path}#${seq}` });

describe("buildFtsQuery", () => {
  it("keeps the meaningful words of a sentence, joined with OR", () => {
    expect(buildFtsQuery("What did I decide about the Acme proposal?")).toBe('"decide"* OR "acme"* OR "proposal"*');
  });
  it("ignores accents, case and repeats", () => {
    expect(terms("Decisão DECISAO decisão")).toEqual(["decisao"]);
  });
  it("can't be broken by FTS5 syntax in the input", () => {
    expect(buildFtsQuery('acme" OR NEAR(x) -- *')).toBe('"acme"* OR "near"*');
  });
  it("returns null when nothing searchable is left", () => {
    expect(buildFtsQuery("the of it ?")).toBeNull();
  });
});

describe("fuse", () => {
  it("ranks a chunk found by both lanes above a first place in one", () => {
    // A: keyword 1, semantic 3. B: keyword 2. C: semantic 1.
    const results = fuse([hit("a.md"), hit("b.md")], [hit("c.md"), hit("d.md"), hit("a.md")], 3);
    expect(results.map((r) => [r.path, r.matched])).toEqual([
      ["a.md", "both"],
      ["c.md", "semantic"],
      ["b.md", "keyword"],
    ]);
    expect(results[0].score).toBeCloseTo(1 / 61 + 1 / 63);
  });
  it("gives a note its best chunk, not the sum of its chunks", () => {
    const results = fuse([hit("long.md", 0), hit("long.md", 1), hit("long.md", 2), hit("short.md")], [hit("short.md")], 10);
    expect(results[0].path).toBe("short.md");
    expect(results.find((r) => r.path === "long.md")).toMatchObject({ text: "long.md#0", score: 1 / 61 });
  });
});

describe("search", () => {
  const lanes = { keyword: async () => [hit("k.md")], semantic: async () => [hit("s.md")] };
  const down = async (): Promise<Hit[]> => {
    throw new Error("down");
  };
  it("merges both lanes", async () => {
    const { results, missing } = await search(lanes, "acme");
    expect(results.map((r) => r.path).sort()).toEqual(["k.md", "s.md"]);
    expect(missing).toBeNull();
  });
  it("still answers when one lane is down, and says which", async () => {
    expect(await search({ ...lanes, semantic: down }, "acme")).toMatchObject({ results: [{ path: "k.md" }], missing: "semantic" });
    expect(await search({ ...lanes, keyword: down }, "acme")).toMatchObject({ results: [{ path: "s.md" }], missing: "keyword" });
  });
  it("fails only when both lanes are down", async () => {
    await expect(search({ keyword: down, semantic: down }, "acme")).rejects.toBeInstanceOf(SearchUnavailable);
  });
});

describe("keyword index in D1", () => {
  const db = (env as unknown as { DB: D1Database }).DB;
  const index = keywords(db);
  const find = async (query: string) => (await index.search(buildFtsQuery(query)!)).map((h) => h.path);

  beforeAll(async () => {
    await applyD1Migrations(db, (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS);
    await index.replace("decisions/bank.md", ["Decisão: abrir conta no banco Acmecorp.", "Motivo: tarifas menores."]);
    await index.replace("projects/trains.md", ["Notes about the railway timetable project."]);
  });

  it("matches without accents or case", async () => {
    expect(await find("DECISAO")).toEqual(["decisions/bank.md"]);
  });
  it("matches by word prefix", async () => {
    expect(await find("rail")).toEqual(["projects/trains.md"]);
    expect(await find("acme")).toEqual(["decisions/bank.md"]);
  });
  it("replaces a note's rows instead of adding to them", async () => {
    await index.replace("projects/trains.md", ["Now about buses."]);
    expect(await find("railway")).toEqual([]);
    expect(await find("buses")).toEqual(["projects/trains.md"]);
  });
});
