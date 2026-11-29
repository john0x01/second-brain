// search_notes: keyword and meaning, in parallel, merged. No note is read from GitHub here.
import { fuse, type Hit, type Lane, type Result } from "./fuse";
import { buildFtsQuery } from "./query";

/** How many chunks each lane contributes before fusion. */
export const LANE_SIZE = 50;
/**
 * Meaning results under this cosine similarity are dropped. With bge-m3, unrelated text still
 * scores fairly high, so this only trims noise; it is a starting value to retune on real notes.
 */
export const SEMANTIC_FLOOR = 0.3;

export interface SearchLanes {
  /** Chunks matching an FTS5 expression, best first. */
  keyword(match: string): Promise<Hit[]>;
  /** Chunks closest in meaning to the query, best first. */
  semantic(query: string): Promise<Hit[]>;
}

export class SearchUnavailable extends Error {}

/**
 * Each lane fails on its own: if one is down the other still answers, and `missing` names the
 * lane that didn't contribute. Throws SearchUnavailable only when both fail.
 */
export async function search(lanes: SearchLanes, query: string, limit = 10): Promise<{ results: Result[]; missing: Lane | null }> {
  const match = buildFtsQuery(query);
  const attempt = (lane: Lane, run: () => Promise<Hit[]>) =>
    run().catch((e) => {
      console.error(JSON.stringify({ searchLaneFailed: lane, error: String(e) }));
      return null;
    });
  const [keyword, semantic] = await Promise.all([
    attempt("keyword", () => (match ? lanes.keyword(match) : Promise.resolve([]))),
    attempt("semantic", () => lanes.semantic(query)),
  ]);
  if (keyword === null && semantic === null) throw new SearchUnavailable("Search is unavailable right now. Try again in a moment.");
  return { results: fuse(keyword ?? [], semantic ?? [], limit), missing: keyword === null ? "keyword" : semantic === null ? "semantic" : null };
}
