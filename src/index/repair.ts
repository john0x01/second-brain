// Daily repair: whatever the queue missed (a lost webhook, a job that ran out of retries) is
// found by comparing the repository with the manifest. The index can lag, but not stay wrong.
import type { TreeEntry } from "../github";

/** Paths whose indexed version differs from the repository: new, changed, or deleted notes. */
export function drift(tree: TreeEntry[], indexed: { path: string; sha: string }[]): string[] {
  const current = new Map(tree.map((e) => [e.path, e.sha]));
  const known = new Map(indexed.map((r) => [r.path, r.sha]));
  const out = new Set<string>();
  for (const [path, sha] of current) if (known.get(path) !== sha) out.add(path);
  for (const path of known.keys()) if (!current.has(path)) out.add(path);
  return [...out].sort();
}

export async function repair(deps: { tree(): Promise<TreeEntry[]>; indexed(): Promise<{ path: string; sha: string }[]>; enqueue(paths: string[]): Promise<void> }): Promise<number> {
  const [tree, indexed] = await Promise.all([deps.tree(), deps.indexed()]);
  const paths = drift(tree, indexed);
  if (paths.length) await deps.enqueue(paths);
  return paths.length;
}
