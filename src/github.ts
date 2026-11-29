// The notes repository on GitHub: the only copy of the notes that matters.
// GitHub's own checks replace a lock: a write names the version it replaces, and GitHub
// rejects it when the file has changed since.
import { Buffer } from "node:buffer";

export type NoteFile = { sha: string; content: string };
export type TreeEntry = { path: string; sha: string };
export type WriteResult =
  | { ok: true; commit: string; sha?: string }
  /** exists: creating a note that is already there. conflict: it changed since it was read. missing: nothing to act on. */
  | { ok: false; reason: "exists" | "conflict" | "missing" };

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    detail: string,
  ) {
    super(`GitHub answered ${status}: ${detail}`);
  }
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
const toBase64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const fromBase64 = (data: string) => Buffer.from(data, "base64").toString("utf8");

export class NotesRepo {
  constructor(
    private readonly repo: string,
    private readonly branch: string,
    private readonly token: string,
    // wrapped, because the global fetch can't be called as a method of another object
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private call(method: string, path: string, body?: unknown) {
    return this.fetcher(`https://api.github.com/repos/${this.repo}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "second-brain",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  private async refuse(res: Response): Promise<never> {
    throw new GitHubError(res.status, (await res.text().catch(() => "")).slice(0, 200));
  }

  /** A note's content and blob sha (its version), or null when there is no such file. */
  async read(path: string): Promise<NoteFile | null> {
    const res = await this.call("GET", `/contents/${encodePath(path)}?ref=${encodeURIComponent(this.branch)}`);
    if (res.status === 404) return null;
    if (!res.ok) return this.refuse(res);
    const file = (await res.json()) as { type?: string; sha: string; size: number; content?: string } | unknown[];
    if (Array.isArray(file) || file.type !== "file") return null; // a folder, not a note
    if (file.content || file.size === 0) return { sha: file.sha, content: fromBase64(file.content ?? "") };
    // files over 1 MB come back without content: read the blob instead
    const blob = await this.call("GET", `/git/blobs/${file.sha}`);
    if (!blob.ok) return this.refuse(blob);
    return { sha: file.sha, content: fromBase64(((await blob.json()) as { content: string }).content) };
  }

  /** Creates a note (no sha) or replaces the version named by sha. One commit. */
  async write(path: string, content: string, message: string, sha?: string): Promise<WriteResult> {
    const res = await this.call("PUT", `/contents/${encodePath(path)}`, { message, content: toBase64(content), branch: this.branch, ...(sha ? { sha } : {}) });
    // 409: the sha is stale. 422 without a sha: the file exists already.
    if (res.status === 409 || res.status === 422) return { ok: false, reason: sha ? "conflict" : "exists" };
    if (!res.ok) return this.refuse(res);
    const done = (await res.json()) as { content: { sha: string }; commit: { sha: string } };
    return { ok: true, commit: done.commit.sha, sha: done.content.sha };
  }

  /** Deletes the version named by sha. One commit. */
  async remove(path: string, sha: string, message: string): Promise<WriteResult> {
    const res = await this.call("DELETE", `/contents/${encodePath(path)}`, { message, sha, branch: this.branch });
    if (res.status === 404) return { ok: false, reason: "missing" };
    if (res.status === 409 || res.status === 422) return { ok: false, reason: "conflict" };
    if (!res.ok) return this.refuse(res);
    return { ok: true, commit: ((await res.json()) as { commit: { sha: string } }).commit.sha };
  }

  /**
   * Moves a note in one commit, which the contents API can't do: builds a tree that adds the new
   * path and drops the old one, commits it, and advances the branch only if nothing landed meanwhile.
   */
  async move(from: string, to: string, message: string): Promise<WriteResult> {
    const ref = await this.call("GET", `/git/ref/heads/${encodeURIComponent(this.branch)}`);
    if (!ref.ok) return this.refuse(ref);
    const head = ((await ref.json()) as { object: { sha: string } }).object.sha;
    const [source, target, commit] = await Promise.all([this.read(from), this.read(to), this.call("GET", `/git/commits/${head}`)]);
    if (!source) return { ok: false, reason: "missing" };
    if (target) return { ok: false, reason: "exists" };
    if (!commit.ok) return this.refuse(commit);
    const baseTree = ((await commit.json()) as { tree: { sha: string } }).tree.sha;

    const tree = await this.call("POST", "/git/trees", {
      base_tree: baseTree,
      tree: [
        { path: to, mode: "100644", type: "blob", sha: source.sha },
        { path: from, mode: "100644", type: "blob", sha: null }, // null removes the entry
      ],
    });
    if (!tree.ok) return this.refuse(tree);
    const next = await this.call("POST", "/git/commits", { message, tree: ((await tree.json()) as { sha: string }).sha, parents: [head] });
    if (!next.ok) return this.refuse(next);
    const nextSha = ((await next.json()) as { sha: string }).sha;
    const moved = await this.call("PATCH", `/git/refs/heads/${encodeURIComponent(this.branch)}`, { sha: nextSha, force: false });
    if (moved.status === 409 || moved.status === 422) return { ok: false, reason: "conflict" }; // not a fast-forward
    if (!moved.ok) return this.refuse(moved);
    return { ok: true, commit: nextSha, sha: source.sha };
  }

  /** Every Markdown note on the branch with its blob sha, in one call. */
  async tree(): Promise<TreeEntry[]> {
    const res = await this.call("GET", `/git/trees/${encodeURIComponent(this.branch)}?recursive=1`);
    if (res.status === 404 || res.status === 409) return []; // empty repository
    if (!res.ok) return this.refuse(res);
    const body = (await res.json()) as { tree: { path: string; type: string; sha: string }[]; truncated: boolean };
    // a partial list would make the repair job delete index entries for notes that still exist
    if (body.truncated) throw new Error("The notes repository is too large to list in one call.");
    return body.tree.filter((e) => e.type === "blob" && e.path.endsWith(".md")).map((e) => ({ path: e.path, sha: e.sha }));
  }
}
