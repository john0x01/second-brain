// Merges the keyword list and the meaning list into one ranking (reciprocal rank fusion).
// Fusion uses positions, not scores: BM25 and cosine similarity are on different scales.

export type Hit = { path: string; seq: number; text: string };
export type Lane = "keyword" | "semantic";
export type Result = { path: string; text: string; score: number; matched: Lane | "both" };

/** Dampens the gap between neighbouring ranks; 60 is the value from the original RRF paper. */
export const RRF_K = 60;

/**
 * Each chunk scores the sum of 1 / (k + rank) over the lists it appears in. A note takes its best
 * chunk's score and text (a sum would favour long notes), and says which lanes found it.
 */
export function fuse(keyword: Hit[], semantic: Hit[], limit: number, k = RRF_K): Result[] {
  const chunks = new Map<string, { hit: Hit; score: number }>();
  const lanes = new Map<string, Set<Lane>>();
  const add = (hits: Hit[], lane: Lane) =>
    hits.forEach((hit, i) => {
      const key = `${hit.path}\u0000${hit.seq}`;
      const entry = chunks.get(key) ?? { hit, score: 0 };
      entry.score += 1 / (k + i + 1);
      chunks.set(key, entry);
      lanes.set(hit.path, (lanes.get(hit.path) ?? new Set<Lane>()).add(lane));
    });
  add(keyword, "keyword");
  add(semantic, "semantic");

  const best = new Map<string, { hit: Hit; score: number }>();
  for (const entry of chunks.values()) {
    const current = best.get(entry.hit.path);
    if (!current || entry.score > current.score) best.set(entry.hit.path, entry);
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score || a.hit.path.localeCompare(b.hit.path))
    .slice(0, limit)
    .map(({ hit, score }) => {
      const found = lanes.get(hit.path)!;
      return { path: hit.path, text: hit.text, score, matched: found.size === 2 ? "both" : [...found][0] };
    });
}
