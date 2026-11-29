import { describe, expect, it } from "vitest";
import type { NoteFile } from "../src/github";
import { indexPath, vectorIds, type IndexDeps } from "../src/index/indexer";
import { drift } from "../src/index/repair";
import type { ManifestRow } from "../src/index/stores";

/** In-memory stand-ins for GitHub, D1, Vectorize and Workers AI. */
function world(notes: Record<string, NoteFile> = {}) {
  const manifest = new Map<string, ManifestRow>();
  const keywords = new Map<string, string[]>();
  const vectors = new Map<string, string>(); // id -> text
  let embedded = 0;
  const deps: IndexDeps = {
    notes: { read: async (path) => notes[path] ?? null },
    manifest: {
      get: async (path) => manifest.get(path) ?? null,
      put: async (row) => void manifest.set(row.path, row),
      remove: async (path) => void manifest.delete(path),
    },
    keywords: { replace: async (path, chunks) => void keywords.set(path, chunks), remove: async (path) => void keywords.delete(path) },
    vectors: {
      upsert: async (items) => items.forEach((v) => vectors.set(v.id, v.metadata.text)),
      remove: async (ids) => ids.forEach((id) => vectors.delete(id)),
    },
    embed: async (texts) => ((embedded += texts.length), texts.map(() => [0])),
  };
  return { deps, notes, manifest, keywords, vectors, embedded: () => embedded };
}

const long = (paragraphs: number) => Array.from({ length: paragraphs }, (_, i) => `Paragraph ${i} ${"x".repeat(900)}`).join("\n\n");

describe("indexPath", () => {
  it("indexes a new note into both indexes and records it", async () => {
    const w = world({ "a.md": { sha: "s1", content: long(3) } });
    expect(await indexPath(w.deps, "a.md")).toBe("indexed");
    expect(w.keywords.get("a.md")).toHaveLength(3);
    expect([...w.vectors.keys()].sort()).toEqual(await vectorIds("a.md", 3));
    expect(w.manifest.get("a.md")).toEqual({ path: "a.md", sha: "s1", chunks: 3 });
  });

  it("does not embed an unchanged note again", async () => {
    const w = world({ "a.md": { sha: "s1", content: "hello" } });
    await indexPath(w.deps, "a.md");
    expect(await indexPath(w.deps, "a.md")).toBe("unchanged");
    expect(w.embedded()).toBe(1);
  });

  it("drops the vectors a shortened note no longer has", async () => {
    const w = world({ "a.md": { sha: "s1", content: long(3) } });
    await indexPath(w.deps, "a.md");
    w.notes["a.md"] = { sha: "s2", content: "short now" };
    expect(await indexPath(w.deps, "a.md")).toBe("indexed");
    expect([...w.vectors.keys()]).toEqual(await vectorIds("a.md", 1));
    expect(w.manifest.get("a.md")?.chunks).toBe(1);
  });

  it("removes a deleted note from both indexes and the manifest", async () => {
    const w = world({ "a.md": { sha: "s1", content: long(2) } });
    await indexPath(w.deps, "a.md");
    delete w.notes["a.md"];
    expect(await indexPath(w.deps, "a.md")).toBe("removed");
    expect([w.keywords.size, w.vectors.size, w.manifest.size]).toEqual([0, 0, 0]);
  });

  it("leaves the manifest untouched when embedding fails, so the retry redoes the work", async () => {
    const w = world({ "a.md": { sha: "s1", content: "hello" } });
    w.deps.embed = async () => {
      throw new Error("AI is down");
    };
    await expect(indexPath(w.deps, "a.md")).rejects.toThrow("AI is down");
    expect(w.manifest.size).toBe(0);
  });
});

describe("drift", () => {
  it("finds new, changed and deleted notes, and nothing else", () => {
    const tree = [
      { path: "same.md", sha: "1" },
      { path: "changed.md", sha: "2b" },
      { path: "new.md", sha: "3" },
    ];
    const indexed = [
      { path: "same.md", sha: "1" },
      { path: "changed.md", sha: "2a" },
      { path: "deleted.md", sha: "4" },
    ];
    expect(drift(tree, indexed)).toEqual(["changed.md", "deleted.md", "new.md"]);
  });
});
