import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

/** One message per note path that may have changed. The indexer reads the current state itself. */
export type IndexJob = { path: string };

export interface Env {
  AI: Ai;
  VECTORS: VectorizeIndex;
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  INDEX_JOBS: Queue<IndexJob>;
  OAUTH_PROVIDER: OAuthHelpers;

  /** Where this Worker is reachable, e.g. https://second-brain.<you>.workers.dev */
  PUBLIC_URL: string;
  /** The private notes repository, as owner/name. */
  NOTES_REPO: string;
  NOTES_BRANCH: string;
  /** Numeric GitHub user id of the only person allowed to sign in. */
  OWNER_GITHUB_ID: string;
  GITHUB_CLIENT_ID: string;

  // secrets
  GITHUB_CLIENT_SECRET: string;
  /** Token with Contents read/write on the notes repository only. */
  GITHUB_TOKEN: string;
  WEBHOOK_SECRET: string;
}
