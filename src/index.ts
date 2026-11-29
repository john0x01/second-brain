// A remote MCP server for personal Markdown notes.
// A private GitHub repository holds the notes. D1 (keywords) and Vectorize (meaning) are search
// indexes on top, filled by a queue consumer and rebuildable from the repository at any time.
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { env as workerEnv } from "cloudflare:workers";
import { authorize, callback } from "./auth/github";
import type { Env, IndexJob } from "./env";
import { NotesRepo } from "./github";
import { indexPath } from "./index/indexer";
import { repair } from "./index/repair";
import { embed, enqueue, keywords, manifest, vectors } from "./index/stores";
import { createServer } from "./mcp/tools";
import { handleWebhook } from "./webhook";

const PUBLIC_URL = (workerEnv as unknown as Env).PUBLIC_URL.replace(/\/+$/, "");
const DEAD_LETTERS = "second-brain-index-dlq";

const mcp = createMcpHandler(createServer);
const notesRepo = (env: Env) => new NotesRepo(env.NOTES_REPO, env.NOTES_BRANCH || "main", env.GITHUB_TOKEN);

/** Queue retry backoff: 10, 20, 40, 80, 160 seconds. */
export const retryDelay = (attempts: number) => 10 * 2 ** (attempts - 1);

/** Everything that isn't OAuth plumbing or the token-protected /mcp. */
const app = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/authorize") return authorize(request, env);
    if (pathname === "/callback" && request.method === "GET") return callback(request, env);
    if (pathname === "/webhook/github" && request.method === "POST") {
      return handleWebhook(request, { secret: env.WEBHOOK_SECRET, branch: env.NOTES_BRANCH || "main" }, (paths) => enqueue(env.INDEX_JOBS, paths));
    }
    return new Response("Not found", { status: 404 });
  },
};

// The Worker is its own authorization server. /mcp needs an access token; /authorize, /token,
// /register and the discovery documents are handled by the provider; the rest goes to `app`.
const oauth = new OAuthProvider<Env>({
  apiRoute: "/mcp",
  apiHandler: { fetch: (request, env, ctx) => mcp(request, env, ctx) },
  defaultHandler: { fetch: (request, env) => app.fetch(request as Request, env) },
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
  scopesSupported: ["mcp"],
  clientIdMetadataDocumentEnabled: true,
  accessTokenTTL: 3600, // 1 hour
  refreshTokenIdleTTL: 30 * 24 * 3600, // a connection expires after 30 days without use
  resourceMetadata: { resource: `${PUBLIC_URL}/mcp`, authorization_servers: [PUBLIC_URL] },
});

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => oauth.fetch(request, env, ctx),

  async queue(batch: MessageBatch<IndexJob>, env: Env) {
    if (batch.queue === DEAD_LETTERS) {
      // out of retries: the daily repair will try this note again
      for (const message of batch.messages) {
        console.error(JSON.stringify({ alert: "index job failed after retries", job: message.body }));
        message.ack();
      }
      return;
    }
    const deps = { notes: notesRepo(env), manifest: manifest(env.DB), keywords: keywords(env.DB), vectors: vectors(env.VECTORS, env.AI), embed: (texts: string[]) => embed(env.AI, texts) };
    for (const message of batch.messages) {
      try {
        console.log(JSON.stringify({ path: message.body.path, outcome: await indexPath(deps, message.body.path) }));
        message.ack();
      } catch (e) {
        console.error(JSON.stringify({ indexFailed: String(e), attempt: message.attempts, job: message.body }));
        message.retry({ delaySeconds: retryDelay(message.attempts) });
      }
    }
  },

  // daily: re-index whatever drifted, and clear expired OAuth grants and tokens
  async scheduled(_event: ScheduledController, env: Env) {
    const queued = await repair({ tree: () => notesRepo(env).tree(), indexed: () => manifest(env.DB).all(), enqueue: (paths) => enqueue(env.INDEX_JOBS, paths) });
    const purge = await oauth.purgeExpiredData(env).catch((e) => ({ error: String(e) }));
    console.log(JSON.stringify({ repairQueued: queued, oauthPurge: purge }));
  },
} satisfies ExportedHandler<Env, IndexJob>;
