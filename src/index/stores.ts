// The two search indexes and the manifest, on their Cloudflare bindings.
import type { IndexJob } from "../env";
import type { Hit } from "../search/fuse";
import { LANE_SIZE, SEMANTIC_FLOOR } from "../search/search";

/** Multilingual, 1024 dimensions. The Vectorize index must be created with the same size. */
export const EMBED_MODEL = "@cf/baai/bge-m3";
const EMBED_BATCH = 32;

export type ManifestRow = { path: string; sha: string; chunks: number };
export type Vector = { id: string; values: number[]; metadata: { path: string; seq: number; text: string } };

export async function embed(ai: Ai, texts: string[]): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const res = (await ai.run(EMBED_MODEL as never, { text: texts.slice(i, i + EMBED_BATCH) } as never)) as unknown as { data: number[][] };
    out.push(...res.data);
  }
  return out;
}

export const manifest = (db: D1Database) => ({
  get: (path: string) => db.prepare("SELECT path, sha, chunks FROM manifest WHERE path = ?").bind(path).first<ManifestRow>(),
  all: async () => (await db.prepare("SELECT path, sha, chunks FROM manifest").all<ManifestRow>()).results,
  async put(row: ManifestRow) {
    await db
      .prepare("INSERT INTO manifest (path, sha, chunks, indexed_at) VALUES (?, ?, ?, ?) ON CONFLICT (path) DO UPDATE SET sha = excluded.sha, chunks = excluded.chunks, indexed_at = excluded.indexed_at")
      .bind(row.path, row.sha, row.chunks, new Date().toISOString())
      .run();
  },
  async remove(path: string) {
    await db.prepare("DELETE FROM manifest WHERE path = ?").bind(path).run();
  },
});

export const keywords = (db: D1Database) => ({
  /** Swaps a note's rows in one batch, so a search never sees half of the old and half of the new. */
  async replace(path: string, chunks: string[]) {
    await db.batch([
      db.prepare("DELETE FROM chunks_fts WHERE path = ?").bind(path),
      ...chunks.map((text, seq) => db.prepare("INSERT INTO chunks_fts (path, seq, text) VALUES (?, ?, ?)").bind(path, seq, text)),
    ]);
  },
  async remove(path: string) {
    await db.prepare("DELETE FROM chunks_fts WHERE path = ?").bind(path).run();
  },
  async search(match: string): Promise<Hit[]> {
    const rows = await db.prepare("SELECT path, seq, text FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT ?").bind(match, LANE_SIZE).all<Hit>();
    return rows.results;
  },
});

export const vectors = (index: VectorizeIndex, ai: Ai) => ({
  async upsert(items: Vector[]) {
    await index.upsert(items);
  },
  async remove(ids: string[]) {
    if (ids.length) await index.deleteByIds(ids);
  },
  async search(query: string): Promise<Hit[]> {
    const [vector] = await embed(ai, [query]);
    const res = await index.query(vector, { topK: LANE_SIZE, returnMetadata: "all" });
    return res.matches
      .filter((m) => m.score >= SEMANTIC_FLOOR && typeof m.metadata?.path === "string")
      .map((m) => ({ path: m.metadata!.path as string, seq: Number(m.metadata!.seq), text: String(m.metadata!.text ?? "") }));
  },
});

/** Queues note paths for indexing. sendBatch takes at most 100 messages. */
export async function enqueue(queue: Queue<IndexJob>, paths: string[]) {
  for (let i = 0; i < paths.length; i += 100) await queue.sendBatch(paths.slice(i, i + 100).map((path) => ({ body: { path } })));
}
