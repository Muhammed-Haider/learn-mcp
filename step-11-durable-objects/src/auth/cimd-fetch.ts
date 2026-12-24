import type { CimdOptions } from "@better-auth/cimd";

type ClientMetadataResourceFetch = CimdOptions["fetchClientMetadataResource"];

// How our auth server fetches a Client ID Metadata Document (CIMD).
//
// With CIMD, an AI app's client_id is an HTTPS URL, such as
// https://chatgpt.com/oauth/client.json, and our server downloads that URL to
// learn the app's name and redirect URIs. Fetching a URL that a stranger
// chose is risky (server-side request forgery), so Better Auth asks the app to
// supply the fetcher. Its own fetcher is Node-only, so this is the Workers one.
//
// The main guard is the allowlist below: we only fetch documents from the
// hosts of the AI apps we support. On top of that, this fetcher:
// - accepts only https URLs;
// - never follows a redirect, and refuses one outright (301, 302, 303, 307,
//   308): a document that "moves" could send us to any host. We ask fetch for
//   redirect: "manual" so it hands the 3xx back instead of following it
//   (redirect: "error" throws on Workers), then throw. A 304 Not Modified is
//   not a redirect, so it passes through: Better Auth revalidates a cached
//   document with If-None-Match, and 304 means "your copy is still good";
// - gives up after 5 seconds;
// - refuses bodies over 64 KB, so a huge document can't tie up the Worker.
//
// Workers' fetch can't reach private networks, which covers most of the
// "resolve once, block private addresses" rule Better Auth's docs describe.

export const CIMD_ALLOWED_HOSTS: readonly string[] = [
  "chatgpt.com", // ChatGPT: https://chatgpt.com/oauth/client.json
  "claude.ai", // Claude: Anthropic hosts its client metadata on claude.ai
];

const TIMEOUT_MS = 5_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_BYTES = 64 * 1024;

// Used by cimd({ isMetadataDocumentUrlAllowed }) before anything is fetched.
export function isAllowedCimdUrl(clientIdUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(clientIdUrl);
  } catch {
    return false;
  }
  return url.protocol === "https:" && CIMD_ALLOWED_HOSTS.includes(url.hostname);
}

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:") {
    throw new Error(`Refusing to fetch client metadata over ${url.protocol}`);
  }
  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    throw new Error(`Refusing to ${method} client metadata`);
  }

  // Stop on our timeout or on Better Auth's own abort signal, whichever first.
  const signals = [AbortSignal.timeout(TIMEOUT_MS)];
  if (init?.signal) signals.push(init.signal);

  const response = await fetch(url, {
    method,
    headers: init?.headers,
    redirect: "manual",
    signal: AbortSignal.any(signals),
  });

  if (REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel();
    throw new Error(`Refusing to follow a ${response.status} redirect for client metadata`);
  }

  // 304s and errors carry no document worth reading: hand them back.
  if (response.status !== 200 || method === "HEAD" || response.body === null) {
    return response;
  }

  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_BYTES) {
    await response.body.cancel();
    throw new Error("Client metadata document is too large");
  }

  // Read the body ourselves so a server that lies about its length still stops at the cap.
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new Error("Client metadata document is too large");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Response(body, { status: response.status, headers: response.headers });
};
