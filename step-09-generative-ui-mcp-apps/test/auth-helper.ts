import { exports } from "cloudflare:workers";

// Signs a new user up and connects them the way Claude or ChatGPT does:
// register a client, start /oauth2/authorize, sign up on our page, allow on
// the consent page, swap the code for an access token. Returns the token and
// the session cookie (so a test can make the user change companies).

const BASE = "https://example.com";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

function fetchWorker(path: string, init: RequestInit = {}): Promise<Response> {
  return exports.default.fetch(new Request(new URL(path, BASE), { redirect: "manual", ...init }));
}

// Better Auth rate-limits sign-ups per IP address (3 in 10 seconds), so each
// test user "comes from" its own made-up address.
function randomIp(): string {
  return `10.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
}

async function postJson(path: string, body: unknown, cookie = "", ip = randomIp()): Promise<Response> {
  return fetchWorker(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", origin: BASE, cookie, "cf-connecting-ip": ip },
    body: JSON.stringify(body),
  });
}

async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  return { verifier, challenge };
}

export interface TestUser {
  email: string;
  userId: string;
  token: string;
  cookie: string;
  // For tests of the refresh grant.
  clientId: string;
  refreshToken: string;
}

export async function connectNewUser(name = "Test User"): Promise<TestUser> {
  const email = `${crypto.randomUUID()}@example.com`;

  const registered = await postJson("/api/auth/oauth2/register", {
    client_name: "Test client",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  const { client_id: clientId } = (await registered.json()) as { client_id: string };

  const { verifier, challenge } = await pkcePair();
  const authorizeQuery = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "openid profile email offline_access",
    state: "test",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  });
  const authorize = await fetchWorker(`/api/auth/oauth2/authorize?${authorizeQuery}`);
  const signInUrl = new URL(authorize.headers.get("location") ?? "", BASE);

  const signedUp = await postJson("/api/auth/sign-up/email", {
    name,
    email,
    password: "correct-horse-battery",
    oauth_query: signInUrl.search.slice(1),
  });
  if (!signedUp.ok) throw new Error(`sign-up failed: ${await signedUp.text()}`);
  const cookie = signedUp.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const consentUrl = new URL(((await signedUp.json()) as { url: string }).url, BASE);

  const consented = await postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: consentUrl.search.slice(1) }, cookie);
  const callback = new URL(((await consented.json()) as { url: string }).url);
  const code = callback.searchParams.get("code") ?? "";

  const tokenResponse = await fetchWorker("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    }),
  });
  const { access_token: token, refresh_token: refreshToken } = (await tokenResponse.json()) as {
    access_token: string;
    refresh_token: string;
  };
  const payload = JSON.parse(atob(token.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { sub: string };
  return { email, userId: payload.sub, token, cookie, clientId, refreshToken };
}

// Swaps a refresh token for a new access token, as a client does when the
// old one expires after an hour.
export function refreshAccessToken(user: TestUser): Promise<Response> {
  return fetchWorker("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: user.refreshToken,
      client_id: user.clientId,
      resource: `${BASE}/mcp`,
    }),
  });
}

// Connects an existing, signed-in user (their session cookie) to one of
// their companies, the way an AI app does when the user is in several: the
// authorize request lands on the company picker, the user picks, then
// consents. Returns an access token that speaks for that company.
export async function connectToCompany(user: TestUser, organizationId: string): Promise<string> {
  return (await connectToCompanyWithRefresh(user, organizationId)).accessToken;
}

// The same, plus the refresh token of this connection, for tests that check
// a refresh is refused once the user has lost the company.
export async function connectToCompanyWithRefresh(
  user: TestUser,
  organizationId: string,
): Promise<{ accessToken: string; refreshToken: string }> {
  const { verifier, challenge } = await pkcePair();
  const authorizeQuery = new URLSearchParams({
    response_type: "code",
    client_id: user.clientId,
    redirect_uri: REDIRECT,
    scope: "openid profile email offline_access",
    state: "test",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  });
  const authorize = await fetchWorker(`/api/auth/oauth2/authorize?${authorizeQuery}`, { headers: { cookie: user.cookie } });
  const picker = new URL(authorize.headers.get("location") ?? "", BASE);
  if (picker.pathname !== "/select-company") throw new Error(`expected the company picker, got ${picker.pathname}`);

  const picked = await postJson("/api/auth/organization/set-active", { organizationId }, user.cookie);
  if (!picked.ok) throw new Error(`set-active failed: ${await picked.text()}`);
  const continued = await postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: picker.search.slice(1) }, user.cookie);
  if (!continued.ok) throw new Error(`continue failed: ${await continued.text()}`);
  let next = new URL(((await continued.json()) as { url: string }).url, BASE);
  if (next.pathname === "/consent") {
    const consented = await postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: next.search.slice(1) }, user.cookie);
    next = new URL(((await consented.json()) as { url: string }).url);
  }
  const code = next.searchParams.get("code") ?? "";
  const tokenResponse = await fetchWorker("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: user.clientId,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    }),
  });
  const { access_token, refresh_token } = (await tokenResponse.json()) as { access_token?: string; refresh_token?: string };
  if (!access_token || !refresh_token) throw new Error("no tokens for the picked company");
  return { accessToken: access_token, refreshToken: refresh_token };
}

// Posts JSON to the Worker as a signed-in browser would (for tests of the
// invitation page's calls).
export function postAsBrowser(path: string, body: unknown, cookie: string): Promise<Response> {
  return postJson(path, body, cookie);
}

export function getAsBrowser(path: string, cookie = ""): Promise<Response> {
  return fetchWorker(path, { headers: { cookie } });
}
