// GitHub push webhook: notes edited outside the MCP tools (by hand, pushed with git) get indexed too.

/** Checks GitHub's X-Hub-Signature-256 header: HMAC-SHA256 of the raw body with the shared secret. */
export async function verifySignature(secret: string, body: string, header: string | null): Promise<boolean> {
  const hex = header?.startsWith("sha256=") ? header.slice(7) : "";
  if (!secret || !/^[0-9a-f]{64}$/i.test(hex)) return false;
  const signature = new Uint8Array(hex.match(/../g)!.map((b) => parseInt(b, 16)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(body)); // constant time
}

type Push = { ref?: string; commits?: { added?: string[]; modified?: string[]; removed?: string[] }[] };

/** Markdown paths touched by a push to the notes branch. Deleted paths count: the indexer removes them. */
export function changedNotes(push: Push, branch: string): string[] {
  if (push.ref !== `refs/heads/${branch}`) return [];
  const paths = new Set<string>();
  for (const c of push.commits ?? []) for (const p of [...(c.added ?? []), ...(c.modified ?? []), ...(c.removed ?? [])]) if (p.endsWith(".md")) paths.add(p);
  return [...paths].sort();
}

export async function handleWebhook(request: Request, config: { secret: string; branch: string }, enqueue: (paths: string[]) => Promise<void>): Promise<Response> {
  const body = await request.text();
  // 404, not 401: an unsigned caller learns nothing about what is here
  if (!(await verifySignature(config.secret, body, request.headers.get("X-Hub-Signature-256")))) return new Response("Not found", { status: 404 });
  if (request.headers.get("X-GitHub-Event") !== "push") return new Response("Ignored", { status: 202 });
  let push: Push;
  try {
    push = JSON.parse(body) as Push;
  } catch {
    return new Response("Bad payload", { status: 400 });
  }
  // very large pushes arrive with a shortened commit list; the daily repair covers the rest
  const paths = changedNotes(push, config.branch);
  if (paths.length) await enqueue(paths);
  return Response.json({ queued: paths.length }, { status: 202 });
}
