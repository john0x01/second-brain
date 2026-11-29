// Brings both indexes in line with one note. The queue consumer is the only caller, so the
// indexes have a single writer. A job carries just a path: the indexer reads the current state,
// which makes repeated or out-of-order jobs harmless.
import type { NoteFile } from "../github";
import { chunk } from "../notes/text";
import type { ManifestRow, Vector } from "./stores";

export interface IndexDeps {
  notes: { read(path: string): Promise<NoteFile | null> };
  manifest: { get(path: string): Promise<ManifestRow | null>; put(row: ManifestRow): Promise<void>; remove(path: string): Promise<void> };
  keywords: { replace(path: string, chunks: string[]): Promise<void>; remove(path: string): Promise<void> };
  vectors: { upsert(items: Vector[]): Promise<void>; remove(ids: string[]): Promise<void> };
  embed(texts: string[]): Promise<number[][]>;
}

export type Outcome = "indexed" | "unchanged" | "removed" | "absent";

/** Vector ids are <hash of the path>-<chunk number>: stable, and short enough for Vectorize's id limit. */
export async function vectorIds(path: string, count: number, from = 0): Promise<string[]> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path));
  const prefix = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  return Array.from({ length: Math.max(0, count - from) }, (_, i) => `${prefix}-${from + i}`);
}

export async function indexPath(deps: IndexDeps, path: string): Promise<Outcome> {
  const [note, known] = await Promise.all([deps.notes.read(path), deps.manifest.get(path)]);

  if (!note) {
    // deleted or moved away: drop it from both indexes
    await deps.keywords.remove(path);
    if (!known) return "absent";
    await deps.vectors.remove(await vectorIds(path, known.chunks));
    await deps.manifest.remove(path);
    return "removed";
  }
  if (known?.sha === note.sha) return "unchanged"; // nothing to embed again

  const chunks = chunk(note.content);
  const embeddings = chunks.length ? await deps.embed(chunks) : [];
  if (embeddings.length !== chunks.length) throw new Error(`Expected ${chunks.length} embeddings for ${path}, got ${embeddings.length}.`);
  const ids = await vectorIds(path, chunks.length);

  await deps.keywords.replace(path, chunks);
  if (chunks.length) await deps.vectors.upsert(chunks.map((text, seq) => ({ id: ids[seq], values: embeddings[seq], metadata: { path, seq, text } })));
  // a note that got shorter leaves vectors past its new end
  if (known && known.chunks > chunks.length) await deps.vectors.remove(await vectorIds(path, known.chunks, chunks.length));
  // the manifest is written last: if anything above fails, the retry does the work again
  await deps.manifest.put({ path, sha: note.sha, chunks: chunks.length });
  return "indexed";
}
