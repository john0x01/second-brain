// Sign-in for MCP clients. The Worker is the OAuth 2.1 authorization server; the owner proves who
// they are with "Sign in with GitHub", and only one GitHub account (by numeric id) can finish.
// A consent page comes first and names where access will be sent, because any client can
// register itself and the owner must be able to refuse one they didn't start.
import { AuthorizationError, authorizationErrorRedirect, CimdFetchError, type ConsentDescription } from "@cloudflare/workers-oauth-provider";
import type { Env } from "../env";

type AuthEnv = Pick<Env, "OAUTH_PROVIDER" | "GITHUB_CLIENT_ID" | "GITHUB_CLIENT_SECRET" | "OWNER_GITHUB_ID">;

const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plain = (message: string, status: number) => new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
const redirect = (headers: Headers, to?: string) => {
  if (to) headers.set("Location", to);
  return new Response(null, { status: 302, headers });
};

function consentPage(d: ConsentDescription, handle: string, headers: Headers) {
  const who = d.clientDomain ? `Published by <strong>${escapeHtml(d.clientDomain)}</strong>.` : "This app registered itself, so its name is not verified.";
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Connect ${escapeHtml(d.clientName)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5}button{font-size:1rem;padding:.5rem 1rem;margin-right:.5rem}</style>
<h1>Connect ${escapeHtml(d.clientName)} to your notes?</h1>
<p>${who} Access to your notes will be sent to <strong>${escapeHtml(new URL(d.redirectUri).host)}</strong>.</p>
<p>Continue only if you just started connecting this app. Next, you'll sign in with GitHub to prove it's you.</p>
<form method="post"><input type="hidden" name="handle" value="${escapeHtml(handle)}">
<button name="decision" value="approve">Continue with GitHub</button><button name="decision" value="deny">Cancel</button></form>`,
    { headers },
  );
}

async function pkceChallenge(verifier: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** GET /authorize shows the consent page; POST /authorize sends the owner to GitHub. */
export async function authorize(request: Request, env: AuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const consent = await oauth.beginConsent(authRequest);
      return consentPage(await oauth.describeConsent(authRequest), consent.handle, consent.headers);
    }
    if (request.method !== "POST") return plain("Method not allowed", 405);

    const form = await request.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") return redirect((await oauth.denyConsent(request, handle)).headers);

    // consent is never remembered: every connection asks again
    const approved = await oauth.approveConsent(request, handle);
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
    const github = new URL("https://github.com/login/oauth/authorize");
    github.search = new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      redirect_uri: new URL("/callback", request.url).toString(),
      state,
      scope: "", // identity only: this sign-in grants no access to repositories
      code_challenge: await pkceChallenge(verifier),
      code_challenge_method: "S256",
      allow_signup: "false",
    }).toString();
    return redirect(headers, github.toString());
  } catch (e) {
    if (e instanceof AuthorizationError) return e.redirectTo ? Response.redirect(e.redirectTo, 302) : plain(e.description || "Invalid authorization request.", 400);
    if (e instanceof CimdFetchError) return plain("This app could not be verified: its metadata document couldn't be fetched.", 400);
    throw e;
  }
}

/** GET /callback: GitHub sends the owner back. Only the owner's account completes the grant. */
export async function callback(request: Request, env: AuthEnv, fetcher: typeof fetch = (input, init) => fetch(input, init)): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  let resumed;
  try {
    // refused without this browser's binding cookie, so a GitHub code can't be replayed elsewhere
    resumed = await oauth.finishUpstream<{ verifier: string }>(request);
  } catch (e) {
    if (e instanceof AuthorizationError) return plain("This sign-in link expired or was opened in another browser. Start again from your app.", 400);
    throw e;
  }
  const { request: authRequest, data, headers } = resumed;
  const params = new URL(request.url).searchParams;
  const code = params.get("code");
  // cancelled or failed at GitHub: tell the client, which shows its own message
  if (params.get("error") || !code) return redirect(headers, authorizationErrorRedirect(authRequest, "access_denied"));

  const json = async <T>(res: Response) => (res.ok ? ((await res.json().catch(() => null)) as T | null) : null);
  const token = await fetcher("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code, redirect_uri: new URL("/callback", request.url).toString(), code_verifier: data.verifier }),
  }).then((res) => json<{ access_token?: string; error?: string }>(res));
  if (!token?.access_token) return plain(`GitHub sign-in failed (${token?.error ?? "no token"}). Start again from your app.`, 400);

  // the GitHub token is used for this one check and never stored or logged
  const user = await fetcher("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${token.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "second-brain" },
  }).then((res) => json<{ id: number; login: string }>(res));
  if (!user) return plain("Couldn't read your GitHub account. Start again from your app.", 502);
  if (String(user.id) !== env.OWNER_GITHUB_ID) {
    console.warn(JSON.stringify({ auth: "refused", githubId: user.id }));
    return plain("These notes belong to someone else.", 403);
  }

  const { redirectTo } = await oauth.completeAuthorization({
    request: authRequest,
    userId: String(user.id),
    metadata: { login: user.login },
    scope: authRequest.scope,
    props: { githubId: String(user.id) },
  });
  return redirect(headers, redirectTo);
}
