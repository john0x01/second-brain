# second-brain

A remote MCP server that exposes one set of Markdown notes to any MCP client (Claude Code, Claude, ChatGPT). Notes are files in a private GitHub repository. The server is a single Cloudflare Worker and fits the free plan.

## Architecture

![System overview](docs/architecture.svg)

| Component | Role |
|---|---|
| Worker | Serves `/mcp`, the OAuth endpoints and the GitHub webhook. Also the queue consumer and the daily cron. |
| GitHub repository | Source of truth.                        |
| D1 | `chunks_fts` (FTS5 keyword index) and `manifest` (path, blob sha, chunk count). |
| Vectorize | One 1024-d vector per chunk, with the chunk's path, sequence number and text as metadata. |
| Workers AI | `@cf/baai/bge-m3` embeddings, for indexing and for search queries. |
| Queue | Note paths waiting to be indexed. Single consumer, 5 retries, then a dead-letter queue. |
| KV | OAuth clients, grants and tokens. |

D1 and Vectorize are derived data. They can be dropped and rebuilt from the repository.

### Tools

| Tool | GitHub API calls | On conflict |
|---|---|---|
| `list_notes` | 1 (recursive tree) | |
| `read_note` | 1 (contents); returns the blob sha as `version` | |
| `search_notes` | 0 | |
| `save_idea` | 1 (create `ideas/YYYY-MM-DD-slug.md`) | Name taken: retries with `-2` … `-20` |
| `write_note` | 1 (create, or replace `expected_version`) | Rejected |
| `edit_note` | 2 (read, replace that sha) | Re-reads and reapplies, up to 3 times |
| `delete_note` | 2 (read, delete that sha) | Rejected |
| `move_note` | 7 (ref, commit, both paths, tree, commit, ref update without force) | Rejected |

Paths must be relative, end in `.md`, be at most 200 characters, and have no segment starting with a dot.

### Writes

A write sends the blob sha it is replacing, and GitHub rejects it if the file has changed.

```mermaid
sequenceDiagram
    participant C as MCP client
    participant W as Worker
    participant G as GitHub
    participant Q as Queue
    C->>W: write_note(path, content, expected_version)
    W->>G: PUT contents, sha = expected_version
    alt sha is current
        G-->>W: 200, commit
        W->>Q: { path }
        W-->>C: saved
    else file changed since it was read
        G-->>W: 409
        W-->>C: error, read again
    end
```

If the enqueue fails, the write still succeeds. The daily cron picks the note up.

### Indexing

Three things enqueue a path:

- a successful write through a tool;
- a GitHub push webhook (HMAC-verified), for every `.md` file added, modified or removed on the notes branch;
- the daily cron, for every path whose blob sha in the repository differs from the manifest, in either direction.

A job is only `{ path }`. The consumer reads current state, so duplicate and out-of-order jobs are harmless.

```mermaid
flowchart TD
    J["job { path }"] --> R["read note from GitHub and its manifest row"]
    R --> X{"note exists?"}
    X -- no --> D["delete its FTS rows, vectors and manifest row"]
    X -- yes --> S{"blob sha = manifest sha?"}
    S -- yes --> U["skip"]
    S -- no --> K["chunk: whole paragraphs, up to 1200 chars"]
    K --> E["embed with bge-m3, 32 chunks per call"]
    E --> F["replace rows in chunks_fts, one batch"]
    F --> V["upsert vectors, delete ids past the new end"]
    V --> M["write manifest row"]
```

The manifest row is written last, so a failure at any earlier step is redone on retry. Retries back off at 10, 20, 40, 80 and 160 seconds. A job that exhausts them goes to the dead-letter queue, is logged and dropped; the next cron run enqueues the note again.

### Search

![Search](docs/search.svg)

- **Keyword lane.** The query is lowercased and stripped of accents. Terms shorter than 3 characters and English or Portuguese stopwords are dropped. Up to 16 terms are sent as quoted prefixes joined with `OR`, e.g. `"decide"* OR "acme"* OR "proposal"*`. Only letters and digits survive, so input can't alter the FTS5 syntax.
- **Semantic lane.** The query is embedded and matched against Vectorize by cosine similarity. Matches scoring under 0.30 are dropped.
- **Fusion.** Reciprocal rank fusion over chunks, k = 60. A note takes the score of its best chunk. Each result is labelled `keyword`, `semantic` or `both` and carries the first 400 characters of that chunk.

Either lane can fail independently; the result says which one is missing. The tool errors only if both fail. Search makes no GitHub calls, so its cost doesn't grow with the number of notes.

The lane size (50), the similarity floor (0.30) and k (60) are starting values, not tuned.

### Sign-in

The Worker is its own OAuth 2.1 authorization server ([`workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)). GitHub is used only to identify the user.

```mermaid
sequenceDiagram
    participant C as MCP client
    participant B as Browser
    participant W as Worker
    participant G as GitHub
    C->>W: discovery, POST /register
    C->>B: open /authorize (PKCE)
    B->>W: GET /authorize
    W-->>B: consent page (client name, redirect host)
    B->>W: POST /authorize (approve)
    W-->>B: 302 to GitHub, empty scope
    B->>G: sign in
    G-->>B: 302 /callback?code
    B->>W: GET /callback
    W->>G: exchange code, GET /user
    Note over W: user.id must equal OWNER_GITHUB_ID, else 403
    W-->>B: 302 to client with authorization code
    C->>W: POST /token
    C->>W: /mcp with bearer token
```

Access tokens last 1 hour. A grant expires after 30 days without use. The GitHub user token is used for the id check and not stored. Access to the notes repository is a separate credential: a token scoped to that repository, stored as a Worker secret.

### Consistency

- Indexing is asynchronous. Expected lag, not yet measured here: seconds for keyword search, a minute or two for semantic search.
- A missed webhook or a dropped job is corrected by the daily cron, so the index can be up to a day stale.
- Note text is stored in three places: the GitHub repository, D1 and Vectorize. It is also sent to Workers AI for embedding.

## Layout

```
src/
  index.ts          Worker entry: OAuth wrapper, routes, queue consumer, cron
  mcp/tools.ts      MCP tools
  github.ts         notes repository (GitHub API)
  auth/github.ts    consent page, GitHub sign-in, owner check
  search/           FTS5 query building, rank fusion, two-lane search
  index/            indexer, index stores (D1, Vectorize, Workers AI), daily repair
  notes/            path rules, chunking, text edits
  webhook.ts        GitHub push webhook
migrations/         D1 schema
test/               Vitest, running inside workerd
docs/               diagrams
```

## Develop

```sh
npm install
npm run types      # generates worker-configuration.d.ts
npm run typecheck
npm test
```

## Deploy your own

Requirements: a Cloudflare account (free plan), a private GitHub repository for the notes, Node 22+.

1. Create the Cloudflare resources.

   ```sh
   npx wrangler login
   npx wrangler d1 create second-brain
   npx wrangler kv namespace create OAUTH_KV
   npx wrangler vectorize create second-brain --dimensions=1024 --metric=cosine
   npx wrangler queues create second-brain-index
   npx wrangler queues create second-brain-index-dlq
   ```

2. Copy `wrangler.jsonc` to `wrangler.local.jsonc`. The copy is gitignored and is what `npm run deploy` uses. In it:

   - add `database_id` to the D1 binding and `id` to the KV binding, from the output of step 1;
   - set `PUBLIC_URL` to the Worker's URL, `https://second-brain.<subdomain>.workers.dev` or your own hostname;
   - set `NOTES_REPO` to `owner/name` and `NOTES_BRANCH` if it isn't `main`;
   - set `OWNER_GITHUB_ID` to your numeric GitHub id (`https://api.github.com/users/<login>`).

   To use a custom domain on a zone in the same account, set `"workers_dev": false` and add `"routes": [{ "pattern": "notes.example.com", "custom_domain": true }]`. The deploy creates the DNS record.

3. Create a GitHub OAuth app (Settings → Developer settings → OAuth Apps) with callback URL `<PUBLIC_URL>/callback`. Put its client ID in `GITHUB_CLIENT_ID`.

4. Create a fine-grained personal access token restricted to the notes repository, with Contents: read and write.

5. Apply the schema and deploy.

   ```sh
   npm run migrate
   npm run deploy
   ```

6. Set the secrets. `WEBHOOK_SECRET` is any random string, e.g. `openssl rand -hex 32`.

   ```sh
   npx wrangler secret put GITHUB_TOKEN          # token from step 4
   npx wrangler secret put GITHUB_CLIENT_SECRET  # from the OAuth app
   npx wrangler secret put WEBHOOK_SECRET
   ```

7. In the notes repository, add a webhook: payload URL `<PUBLIC_URL>/webhook/github`, content type `application/json`, the same `WEBHOOK_SECRET`, push events only. GitHub's ping delivery should return 202.

8. Connect a client.

   ```sh
   claude mcp add -s user --transport http second-brain <PUBLIC_URL>/mcp
   ```

   For Claude or ChatGPT, add a custom connector with the same URL.

## Credit

Based on the design of [second-brain-mcp](https://github.com/YudiG12/second-brain-mcp) by Yudi Ganeko (MIT), which stores notes in Cloudflare Artifacts and requires the paid plan. This project stores them in GitHub instead.
