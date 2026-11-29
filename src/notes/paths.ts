// Which paths a tool may touch, and how new notes are named.

/** A mistake the caller can fix; its message is shown to the AI client as is. */
export class UserError extends Error {}

const MAX_PATH = 200;

/** Returns the cleaned path of a Markdown note inside the repository, or throws a UserError. */
export function checkPath(input: string): string {
  const path = input.trim().replace(/^\.\//, "");
  const bad = (why: string) => new UserError(`Invalid note path "${input}": ${why}.`);
  if (!path) throw bad("it is empty");
  if (path.length > MAX_PATH) throw bad(`it is longer than ${MAX_PATH} characters`);
  if (!path.endsWith(".md")) throw bad("notes end in .md");
  if (path.startsWith("/") || path.includes("\\")) throw bad("use a relative path with forward slashes");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) throw bad("it has control characters");
  for (const part of path.split("/")) {
    if (!part) throw bad("it has an empty folder name");
    if (part.startsWith(".")) throw bad("names can't start with a dot"); // also rules out . and ..
  }
  return path;
}

/** Lowercase ASCII words joined by dashes: "Decisão: Acme!" becomes "decisao-acme". */
export function slug(title: string): string {
  const s = title
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return s || "note";
}

/** ideas/YYYY-MM-DD-slug.md, with -2, -3... when the same title was already used that day. */
export function ideaPath(title: string, day: Date, attempt = 1): string {
  const date = day.toISOString().slice(0, 10);
  return `ideas/${date}-${slug(title)}${attempt > 1 ? `-${attempt}` : ""}.md`;
}
