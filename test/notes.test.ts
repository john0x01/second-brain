import { describe, expect, it } from "vitest";
import { NotesRepo } from "../src/github";
import { checkPath, ideaPath, slug, UserError } from "../src/notes/paths";
import { chunk, replaceOnce } from "../src/notes/text";
import { changedNotes, handleWebhook, verifySignature } from "../src/webhook";

describe("checkPath", () => {
  it("accepts Markdown paths inside the repository", () => {
    expect(checkPath(" projects/trains.md ")).toBe("projects/trains.md");
    expect(checkPath("./ideas/x.md")).toBe("ideas/x.md");
  });
  it.each(["", "notes.txt", "/etc/x.md", "../x.md", "a/../x.md", "a//x.md", ".github/x.md", "a\\x.md", "a/.hidden.md", `${"a".repeat(200)}.md`])("refuses %j", (path) => {
    expect(() => checkPath(path)).toThrow(UserError);
  });
});

describe("ideaPath", () => {
  const day = new Date("2026-11-29T15:00:00Z");
  it("names an idea by date and title", () => {
    expect(ideaPath("Decisão: Acme!", day)).toBe("ideas/2026-11-29-decisao-acme.md");
    expect(ideaPath("Decisão: Acme!", day, 2)).toBe("ideas/2026-11-29-decisao-acme-2.md");
  });
  it("falls back when the title has nothing usable", () => {
    expect(slug("!!!")).toBe("note");
  });
});

describe("chunk", () => {
  it("packs whole paragraphs up to the size", () => {
    expect(chunk("aaa\n\nbbb\n\nccc", 9)).toEqual(["aaa\n\nbbb", "ccc"]);
  });
  it("cuts a paragraph that is longer than the size", () => {
    expect(chunk("x".repeat(25), 10)).toEqual(["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
  });
  it("returns nothing for an empty note", () => {
    expect(chunk(" \n\n ")).toEqual([]);
  });
});

describe("replaceOnce", () => {
  it("replaces the single occurrence", () => {
    expect(replaceOnce("due Monday", "Monday", "Friday")).toBe("due Friday");
  });
  it("refuses a passage that is absent or appears twice", () => {
    expect(() => replaceOnce("due Monday", "Tuesday", "x")).toThrow(UserError);
    expect(() => replaceOnce("a a", "a", "x")).toThrow(UserError);
  });
});

describe("NotesRepo", () => {
  /** A fake GitHub that records calls and answers from a script. */
  const github = (answers: Record<string, { status: number; body?: unknown }>) => {
    const calls: { method: string; path: string; body: any }[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input).replace("https://api.github.com/repos/owner/notes", "");
      calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const answer = answers[`${init?.method ?? "GET"} ${path}`] ?? { status: 404 };
      return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status });
    }) as typeof fetch;
    return { repo: new NotesRepo("owner/notes", "main", "token", fetcher), calls };
  };
  const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

  it("reads a note with its version, decoding UTF-8", async () => {
    const { repo } = github({ "GET /contents/ideas/caf%C3%A9.md?ref=main": { status: 200, body: { type: "file", sha: "abc", size: 9, content: b64("Decisão ✓") } } });
    expect(await repo.read("ideas/café.md")).toEqual({ sha: "abc", content: "Decisão ✓" });
    expect(await repo.read("missing.md")).toBeNull();
  });

  it("sends the version it replaces, and reports a stale one as a conflict", async () => {
    const { repo, calls } = github({ "PUT /contents/a.md": { status: 409 } });
    expect(await repo.write("a.md", "new", "Update", "old-sha")).toEqual({ ok: false, reason: "conflict" });
    expect(calls[0].body).toMatchObject({ sha: "old-sha", branch: "main", content: b64("new") });
  });

  it("reports creating over an existing note as exists", async () => {
    const { repo } = github({ "PUT /contents/a.md": { status: 422 } });
    expect(await repo.write("a.md", "new", "Create")).toEqual({ ok: false, reason: "exists" });
  });

  it("lists only Markdown files, and refuses a partial list", async () => {
    const tree = [
      { path: "a.md", type: "blob", sha: "1" },
      { path: "img.png", type: "blob", sha: "2" },
      { path: "docs.md", type: "tree", sha: "3" },
    ];
    expect(await github({ "GET /git/trees/main?recursive=1": { status: 200, body: { tree, truncated: false } } }).repo.tree()).toEqual([{ path: "a.md", sha: "1" }]);
    await expect(github({ "GET /git/trees/main?recursive=1": { status: 200, body: { tree, truncated: true } } }).repo.tree()).rejects.toThrow("too large");
  });
});

describe("webhook", () => {
  const sign = async (secret: string, body: string) => {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
    return `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  };
  const push = JSON.stringify({ ref: "refs/heads/main", commits: [{ added: ["a.md", "img.png"], modified: ["b.md"], removed: ["c.md"] }, { modified: ["a.md"] }] });

  it("accepts only a correct signature", async () => {
    expect(await verifySignature("secret", push, await sign("secret", push))).toBe(true);
    expect(await verifySignature("secret", push, await sign("other", push))).toBe(false);
    expect(await verifySignature("secret", push, null)).toBe(false);
    // an unset secret must not accept anything, even a well-formed header
    expect(await verifySignature("", push, await sign("secret", push))).toBe(false);
  });

  it("collects the Markdown paths of a push to the notes branch", () => {
    expect(changedNotes(JSON.parse(push), "main")).toEqual(["a.md", "b.md", "c.md"]);
    expect(changedNotes(JSON.parse(push), "other")).toEqual([]);
  });

  it("queues the paths of a signed push and hides itself from unsigned callers", async () => {
    const queued: string[] = [];
    const enqueue = async (paths: string[]) => void queued.push(...paths);
    const request = (signature: string) => new Request("https://x/webhook/github", { method: "POST", body: push, headers: { "X-Hub-Signature-256": signature, "X-GitHub-Event": "push" } });
    expect((await handleWebhook(request("sha256=bad"), { secret: "secret", branch: "main" }, enqueue)).status).toBe(404);
    expect(queued).toEqual([]);
    expect((await handleWebhook(request(await sign("secret", push)), { secret: "secret", branch: "main" }, enqueue)).status).toBe(202);
    expect(queued).toEqual(["a.md", "b.md", "c.md"]);
  });
});
