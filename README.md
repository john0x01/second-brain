# second-brain

A remote MCP server that gives every AI client (Claude Code, Claude, ChatGPT) the same Markdown notes. The notes live in a private GitHub repository you own; the server runs on Cloudflare's free plan.

Status: early. It deploys and serves its sign-in endpoints, but the tools have not yet been exercised end to end against a real notes repository.

## How it works

- **Notes** are Markdown files in a private GitHub repository. Every change is a commit, and you can also edit them by hand and push.
- **Search** runs two lanes in parallel and merges them by rank: exact words (D1 full-text search) and meaning (Workers AI embeddings in Vectorize). Search never reads from GitHub.
- **Indexing** happens in the background. A queue consumer is the only writer of both indexes; it is fed by the server's own writes, by a GitHub push webhook, and by a daily repair job that compares the repository with what is indexed.
- **Access** is OAuth 2.1 with GitHub sign-in, limited to one GitHub account.

Your notes are private as long as the repository and your Cloudflare account are: note text is also stored in D1 and Vectorize and is sent to Workers AI for embedding.

## Tools

`list_notes`, `read_note`, `search_notes`, `save_idea`, `write_note`, `edit_note`, `move_note`, `delete_note`

## Layout

```
src/
  index.ts          Worker entry: OAuth wrapper, routes, queue consumer, daily job
  mcp/tools.ts      the MCP tools
  github.ts         the notes repository (GitHub API)
  auth/github.ts    consent page and GitHub sign-in, owner only
  search/           query building, rank fusion, the two-lane search
  index/            indexer, index stores (D1, Vectorize, Workers AI), daily repair
  notes/            path rules, chunking, text edits
  webhook.ts        GitHub push webhook
migrations/         D1 schema
test/               Vitest, running inside the Workers runtime
```

## Develop

```sh
npm install
npm run types      # generates worker-configuration.d.ts
npm run typecheck
npm test
```

## Deploy your own

You need a Cloudflare account, a private GitHub repository for the notes, and Node 22 or later.

1. Create the resources:

   ```sh
   npx wrangler login
   npx wrangler d1 create second-brain
   npx wrangler kv namespace create OAUTH_KV
   npx wrangler vectorize create second-brain --dimensions=1024 --metric=cosine
   npx wrangler queues create second-brain-index
   npx wrangler queues create second-brain-index-dlq
   ```

   Copy `wrangler.jsonc` to `wrangler.local.jsonc` (gitignored, so your own values stay out of the repository) and add the `database_id` and KV `id` that the first two commands print.

2. Create a GitHub OAuth app (Settings, Developer settings, OAuth Apps) with the callback URL `<PUBLIC_URL>/callback`. It is only used to prove who you are.

3. Create a fine-grained personal access token limited to the notes repository, with Contents set to read and write.

4. Fill in `vars` in `wrangler.local.jsonc`: `PUBLIC_URL`, `NOTES_REPO` (`owner/name`), `OWNER_GITHUB_ID` (your numeric id, from `https://api.github.com/users/<you>`) and `GITHUB_CLIENT_ID`. To serve it from your own domain instead of `workers.dev`, set `"workers_dev": false` and add `"routes": [{ "pattern": "notes.example.com", "custom_domain": true }]`.

5. Set the secrets, apply the schema and deploy:

   ```sh
   npx wrangler secret put GITHUB_TOKEN
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put WEBHOOK_SECRET
   npm run migrate
   npm run deploy
   ```

6. In the notes repository, add a webhook for push events to `<PUBLIC_URL>/webhook/github`, content type `application/json`, with the same `WEBHOOK_SECRET`.

7. Connect a client:

   ```sh
   claude mcp add -s user --transport http second-brain <PUBLIC_URL>/mcp
   ```

## Credit

The design is inspired by [second-brain-mcp](https://github.com/YudiG12/second-brain-mcp) by Yudi Ganeko (MIT), which stores notes in Cloudflare Artifacts. This project stores them in GitHub instead so that it fits the free plan.
