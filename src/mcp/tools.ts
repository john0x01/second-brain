// The MCP tools: everything an AI client can do with the notes.
import { McpServer } from "@modelcontextprotocol/server";
import { env as workerEnv } from "cloudflare:workers";
import { z } from "zod";
import type { Env } from "../env";
import { GitHubError, NotesRepo, type WriteResult } from "../github";
import { enqueue, keywords, vectors } from "../index/stores";
import { checkPath, ideaPath, UserError } from "../notes/paths";
import { replaceOnce } from "../notes/text";
import { search, SearchUnavailable } from "../search/search";

const E = workerEnv as unknown as Env;
const repo = () => new NotesRepo(E.NOTES_REPO, E.NOTES_BRANCH || "main", E.GITHUB_TOKEN);

type ToolResult = { content: { type: "text"; text: string }[]; isError?: true };
const text = (...blocks: string[]): ToolResult => ({ content: blocks.map((t) => ({ type: "text", text: t })) });
/** A tool error the client sees as one, so the agent knows nothing was done. */
const fail = (message: string): ToolResult => ({ ...text(message), isError: true });

/** Runs a tool body, turning expected failures into tool errors instead of protocol errors. */
const tool =
  <A>(run: (args: A) => Promise<ToolResult>) =>
  async (args: A): Promise<ToolResult> => {
    try {
      return await run(args);
    } catch (e) {
      if (e instanceof UserError || e instanceof SearchUnavailable) return fail(e.message);
      console.error(JSON.stringify({ toolFailed: String(e) }));
      if (e instanceof GitHubError) return fail(`The notes repository refused the request (${e.message}). Nothing was changed.`);
      return fail("Something went wrong on the server. Check the note with read_note before retrying.");
    }
  };

/** Reports a write and queues the changed notes for indexing. A failed enqueue doesn't fail the write: the daily repair catches it. */
async function report(result: WriteResult, paths: string[], done: string, problems: Partial<Record<"exists" | "conflict" | "missing", string>>): Promise<ToolResult> {
  if (!result.ok) return fail(problems[result.reason] ?? `Nothing was changed (${result.reason}).`);
  await enqueue(E.INDEX_JOBS, paths).catch((e) => console.error(JSON.stringify({ enqueueFailed: String(e), paths })));
  return text(`${done} (${result.commit.slice(0, 7)}). Search reflects it within a couple of minutes.`);
}

// Hints for clients: which calls are safe to run in parallel or retry, and which deserve a
// confirmation. A server declares them and a client can't verify them, so they are not a security control.
const READ = { readOnlyHint: true, openWorldHint: false };
const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const OVERWRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

export function createServer() {
  const server = new McpServer({ name: "second-brain", version: "0.1.0" });

  server.registerTool(
    "list_notes",
    { annotations: READ, description: "Lists the Markdown notes by path. Pass a prefix to list one folder, e.g. projects/.", inputSchema: { prefix: z.string().optional() } },
    tool(async ({ prefix }) => {
      const paths = (await repo().tree()).map((e) => e.path).filter((p) => p.startsWith(prefix ?? "")).sort();
      return text(paths.join("\n") || "No notes.");
    }),
  );

  server.registerTool(
    "read_note",
    { annotations: READ, description: "Reads a whole note by path. Also returns its version, which write_note needs to overwrite it.", inputSchema: { path: z.string() } },
    tool(async ({ path }) => {
      const p = checkPath(path);
      const note = await repo().read(p);
      if (!note) return fail(`Note not found: ${p}`);
      // the version goes in its own block, so an agent rewriting the note doesn't copy it into the content
      return text(note.content, `version: ${note.sha}`);
    }),
  );

  server.registerTool(
    "search_notes",
    {
      annotations: READ,
      description: "Searches the notes by exact words (names, acronyms, terms) and by meaning, in one ranked list. Each result says how it matched: keyword, semantic or both. Ignores accents and case; words match by prefix.",
      inputSchema: { query: z.string(), limit: z.number().int().min(1).max(20).optional() },
    },
    tool(async ({ query, limit }) => {
      const { results, missing } = await search({ keyword: keywords(E.DB).search, semantic: vectors(E.VECTORS, E.AI).search }, query, limit ?? 10);
      const body = results.map((r) => `${r.path} (${r.matched})\n${r.text.slice(0, 400)}`).join("\n\n---\n\n") || "Nothing found.";
      const note = missing ? `\n\n(${missing} search is unavailable right now: these are ${missing === "keyword" ? "semantic" : "keyword"} results only)` : "";
      return text(body + note);
    }),
  );

  server.registerTool(
    "save_idea",
    { annotations: CREATE, description: "Saves a new idea as ideas/YYYY-MM-DD-title.md. Never overwrites an existing note.", inputSchema: { title: z.string(), content: z.string() } },
    tool(async ({ title, content }) => {
      const today = new Date();
      // the same title twice in a day gets -2, -3...
      for (let attempt = 1; attempt <= 20; attempt++) {
        const path = ideaPath(title, today, attempt);
        const result = await repo().write(path, `# ${title}\n\n${content}\n`, `Save idea: ${path}`);
        if (!result.ok && result.reason === "exists") continue;
        return report(result, [path], `Saved: ${path}`, {});
      }
      return fail(`Too many ideas named "${title}" today; nothing was saved. Use a different title.`);
    }),
  );

  server.registerTool(
    "write_note",
    {
      annotations: OVERWRITE,
      description: "Creates a note, or overwrites a whole one. To overwrite, pass expected_version: the version read_note returned. If the note changed since, nothing is saved: read it again and redo the change. To change part of a note, prefer edit_note.",
      inputSchema: { path: z.string(), content: z.string(), expected_version: z.string().optional() },
    },
    tool(async ({ path, content, expected_version }) => {
      const p = checkPath(path);
      const result = await repo().write(p, content, `${expected_version ? "Update" : "Create"}: ${p}`, expected_version);
      return report(result, [p], `Saved: ${p}`, {
        exists: `${p} already exists; nothing was saved. Read it with read_note and pass its version as expected_version to overwrite it.`,
        conflict: `${p} changed since that version (or the version is wrong); nothing was saved. Read it again and redo the change.`,
      });
    }),
  );

  server.registerTool(
    "edit_note",
    {
      annotations: OVERWRITE,
      description: "Replaces an exact passage of a note with another. old_text must appear exactly once; an empty new_text deletes it. Use read_note first to copy the passage exactly.",
      inputSchema: { path: z.string(), old_text: z.string(), new_text: z.string() },
    },
    tool(async ({ path, old_text, new_text }) => {
      const p = checkPath(path);
      // if another write lands between the read and the write, apply the edit to the new version
      for (let attempt = 1; attempt <= 3; attempt++) {
        const note = await repo().read(p);
        if (!note) return fail(`Note not found: ${p}`);
        const result = await repo().write(p, replaceOnce(note.content, old_text, new_text), `Edit: ${p}`, note.sha);
        if (!result.ok && result.reason === "conflict") continue;
        return report(result, [p], `Edited: ${p}`, {});
      }
      return fail(`${p} keeps changing; nothing was saved. Try again.`);
    }),
  );

  server.registerTool(
    "delete_note",
    { annotations: DELETE, description: "Deletes a note. It stays recoverable in the repository's Git history.", inputSchema: { path: z.string() } },
    tool(async ({ path }) => {
      const p = checkPath(path);
      const note = await repo().read(p);
      if (!note) return fail(`Note not found: ${p}`);
      return report(await repo().remove(p, note.sha, `Delete: ${p}`), [p], `Deleted: ${p}`, {
        missing: `Note not found: ${p}`,
        conflict: `${p} changed while it was being deleted; nothing was deleted. Try again.`,
      });
    }),
  );

  server.registerTool(
    "move_note",
    { annotations: OVERWRITE, description: "Moves or renames a note in one commit. Refuses to replace an existing note.", inputSchema: { from: z.string(), to: z.string() } },
    tool(async ({ from, to }) => {
      const a = checkPath(from);
      const b = checkPath(to);
      if (a === b) return fail("from and to are the same path.");
      return report(await repo().move(a, b, `Move: ${a} -> ${b}`), [a, b], `Moved: ${a} -> ${b}`, {
        missing: `Note not found: ${a}`,
        exists: `${b} already exists; nothing was moved.`,
        conflict: "The notes changed while moving; nothing was moved. Try again.",
      });
    }),
  );

  return server;
}
