import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// The Worker as a whole: what an unauthenticated caller can and can't reach.
const worker = (exports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const get = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://example.com${path}`, init));

describe("worker", () => {
  it("refuses /mcp without an access token and points to the sign-in", async () => {
    const res = await get("/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("resource_metadata");
  });

  it("publishes the OAuth discovery documents", async () => {
    const server = (await (await get("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(server).toMatchObject({ authorization_endpoint: "https://example.com/authorize", token_endpoint: "https://example.com/token" });
    const resource = (await (await get("/.well-known/oauth-protected-resource/mcp")).json()) as Record<string, unknown>;
    expect(resource).toMatchObject({ resource: "https://example.com/mcp" });
  });

  it("answers 404 for anything else", async () => {
    expect((await get("/")).status).toBe(404);
    expect((await get("/webhook/github", { method: "POST", body: "{}" })).status).toBe(404);
  });
});
