import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside workerd with local bindings. The Worker is configured here, not from
// wrangler.jsonc, so tests never load real secrets and never reach remote resources.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      main: "./src/index.ts",
      config: false,
      miniflare: {
        compatibilityDate: "2026-06-11",
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
        kvNamespaces: ["OAUTH_KV"],
        d1Databases: ["DB"],
        queueProducers: { INDEX_JOBS: "second-brain-index" },
        bindings: {
          PUBLIC_URL: "https://example.com",
          NOTES_REPO: "owner/notes",
          NOTES_BRANCH: "main",
          OWNER_GITHUB_ID: "42",
          GITHUB_CLIENT_ID: "test-client",
          GITHUB_CLIENT_SECRET: "test-secret",
          GITHUB_TOKEN: "test-token",
          WEBHOOK_SECRET: "test-webhook",
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
});
