import { AUTH_BASE_PATH } from "./config";

// CORS for the PUBLIC OAuth endpoints only.
//
// Claude and ChatGPT call these from their servers, where CORS doesn't
// apply. Some MCP clients run in a browser instead (the MCP Inspector, web
// IDEs), and a browser refuses to read a cross-site response without these
// headers. These endpoints never use cookies: discovery and the signing keys
// are public, and the token and registration endpoints authenticate with what
// is in the request body. So "any origin, no credentials" is safe here.
//
// Every other /api/auth route (sign-in, sign-up, consent, switching company)
// runs on the session cookie, so it gets NO CORS headers: only our own pages,
// on our own origin, can call it. Better Auth also checks the Origin header
// on those routes, which stops cross-site form posts (CSRF).
const PUBLIC_OAUTH_PATHS = new Set([
  `${AUTH_BASE_PATH}/oauth2/token`,
  `${AUTH_BASE_PATH}/oauth2/register`,
  `${AUTH_BASE_PATH}/oauth2/revoke`,
  `${AUTH_BASE_PATH}/jwks`,
]);

export function isPublicOAuthPath(pathname: string): boolean {
  return pathname.startsWith("/.well-known/") || PUBLIC_OAUTH_PATHS.has(pathname);
}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
  "access-control-max-age": "86400",
};

// Answers a browser's preflight (OPTIONS) request.
export function corsPreflight(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

// Adds the CORS headers to a real response.
export function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
