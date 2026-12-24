import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { APIError, betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import type { DatabaseSync } from "node:sqlite";
import { fetchClientMetadataResource, isAllowedCimdUrl } from "./cimd-fetch";

// What the auth setup needs from the Worker's environment. Kept as its own
// type (not the whole Env) so the Better Auth CLI can build the same config
// outside the Workers runtime to generate the database schema.
export interface AuthEnv {
  AUTH_DB: D1Database;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
}

// Where Better Auth's own routes live, such as /api/auth/sign-in/email and
// /api/auth/oauth2/token. The issuer in every token is BETTER_AUTH_URL + this.
export const AUTH_BASE_PATH = "/api/auth";

// The pages we serve ourselves (Better Auth has no built-in UI).
export const SIGN_IN_PATH = "/sign-in";
export const SELECT_COMPANY_PATH = "/select-company";
export const CONSENT_PATH = "/consent";

// The claim in each access token that names the company the user chose when
// they connected. Tools read the company only from here, never from input.
export const TENANT_CLAIM = "tenant";

// The MCP endpoint is the "resource" every token is minted for (RFC 8707).
// A token whose audience isn't exactly this URL is rejected, so a token
// issued for another server can't be replayed against ours.
export function mcpResourceUrl(env: Pick<AuthEnv, "BETTER_AUTH_URL">): string {
  return new URL("/mcp", env.BETTER_AUTH_URL).toString();
}

// `database` defaults to the D1 binding. Only the CLI config passes another
// one (an empty in-memory SQLite) so it can work out the schema.
export function createAuth(env: AuthEnv, database: D1Database | DatabaseSync = env.AUTH_DB) {
  // Fail loudly rather than run with a missing or guessable secret: it signs
  // session cookies and the OAuth query strings, and encrypts the token
  // signing keys stored in D1.
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error("BETTER_AUTH_SECRET is missing or shorter than 32 characters. Set it in .dev.vars or with npx cf workers secrets update.");
  }
  const mcpResource = mcpResourceUrl(env);

  // Small helpers that read the organization plugin's tables directly. Plain
  // SQL keeps them readable; the table and column names come from the
  // generated migration in migrations/.
  async function companiesOf(userId: string): Promise<string[]> {
    const { results } = await env.AUTH_DB.prepare(
      `SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt`,
    )
      .bind(userId)
      .all<{ organizationId: string }>();
    return results.map((row) => row.organizationId);
  }
  async function isMember(userId: string, organizationId: string): Promise<boolean> {
    return (await companiesOf(userId)).includes(organizationId);
  }
  // The company a connection acts for: the session's active company if the
  // user still belongs to it, or their only company. Null means they have
  // several and haven't picked one yet.
  async function chosenCompany(userId: string, activeOrganizationId: unknown): Promise<string | null> {
    const companies = await companiesOf(userId);
    if (typeof activeOrganizationId === "string" && companies.includes(activeOrganizationId)) {
      return activeOrganizationId;
    }
    return companies.length === 1 ? (companies[0] ?? null) : null;
  }

  const auth = betterAuth({
    appName: "Stockroom (learn-mcp step 11)",
    // The public URL of this Worker. From .dev.vars locally, from cloudflare.config.ts
    // "vars" when deployed. Used for redirects, cookies and the token issuer.
    baseURL: env.BETTER_AUTH_URL,
    basePath: AUTH_BASE_PATH,
    // Signs cookies and the signed OAuth query strings. A secret: .dev.vars
    // locally, `npx cf workers secrets update BETTER_AUTH_SECRET` in production.
    secret: env.BETTER_AUTH_SECRET,
    // D1 is passed straight in: Better Auth spots a D1 binding and uses its
    // built-in Kysely D1 dialect. D1 holds auth data only (users, sessions,
    // companies, OAuth clients and tokens); business data lives in Neon.
    database,

    // Users sign in with an email and a password. No email service yet, so
    // addresses aren't verified; don't rely on email as proof of identity.
    emailAndPassword: { enabled: true, minPasswordLength: 10 },

    // Better Auth's rate limits (sign-in attempts and so on) are kept in D1,
    // not in memory, because each Worker instance has its own memory.
    rateLimit: { enabled: true, storage: "database" },

    // The JWT plugin's /token route hands a signed-in browser a session JWT
    // signed with the SAME key as our access tokens. Turning it off means a
    // session JWT can never be passed off as an MCP access token.
    disabledPaths: ["/token"],

    advanced: {
      // Behind Cloudflare, the caller's IP is in cf-connecting-ip. Rate limits
      // key on it.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company. On sign-up, create a personal
          // company with the new user as its admin.
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                // Slugs must be unique; the user ID makes this one unique.
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
      session: {
        create: {
          // Start every new session inside the user's oldest company (their
          // personal one), so a returning user has an active company. On
          // sign-up the personal company doesn't exist yet when the session
          // is created; chosenCompany() above covers that case.
          before: async (session) => {
            const [first] = await companiesOf(session.userId);
            return { data: { ...session, activeOrganizationId: first ?? null } };
          },
        },
      },
    },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys at
      // /api/auth/jwks, so a token can be checked without a database call.
      // disableSettingJwtHeader stops it adding a JWT to every session
      // response, which we don't need.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants), members and roles. The user who creates a
      // company is its "admin"; everyone invited later is a "member".
      // requireEmailVerificationOnInvitation: an invitation is accepted only by
      // a signed-in user whose email is verified and matches it. Sign-up here
      // doesn't verify email (no email service), so without it anyone could
      // sign up with the invitee's address and take their seat (TENANCY.md).
      organization({ creatorRole: "admin", requireEmailVerificationOnInvitation: true }),

      // The OAuth 2.1 authorization server for MCP clients. It is built on
      // Better Auth's OAuth provider, so we don't add oauthProvider() too.
      mcp({
        // Tokens are audience-bound to our /mcp endpoint, and this is the
        // `resource` in /.well-known/oauth-protected-resource.
        resource: mcpResource,

        // Our pages. Better Auth redirects there with a signed query string
        // that the page sends back, so nobody can tamper with the request.
        loginPage: SIGN_IN_PATH,
        consentPage: CONSENT_PATH,

        // openid/profile/email identify the user; offline_access lets the
        // client get a refresh token so the user doesn't sign in every hour.
        scopes: ["openid", "profile", "email", "offline_access"],

        // Users always sign in and consent; no machine-to-machine tokens.
        grantTypes: ["authorization_code", "refresh_token"],

        // Where we will send authorization codes. Besides the exact match with
        // the client's registered URIs (Better Auth's default check), the URI
        // must be one of the AI apps' callbacks or a loopback address. Open
        // DCR lets anyone register a client with any redirect URI, so without
        // this a phishing link could get a user's code sent to a stranger.
        validateRedirectUri: (redirectUri, _registered, defaultResult) =>
          defaultResult && isAllowedRedirectUri(redirectUri),

        // A refresh token can be used once. A replayed one is refused.
        refreshTokenReuseInterval: 0,

        // Short-lived access tokens limit the damage if one leaks.
        accessTokenExpiresIn: 60 * 60, // 1 hour

        // Dynamic Client Registration: the older way for an app to register
        // itself. The 2026-07-28 spec prefers CIMD (below) and still allows
        // DCR as a fallback, so it stays on for clients without CIMD. It must
        // be unauthenticated, because an AI app has no account with us yet.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,

        // After sign-in and before consent, a user with more than one company
        // picks the company this connection acts for.
        postLogin: {
          page: SELECT_COMPANY_PATH,
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const companies = await companiesOf(user.id);
            if (companies.length <= 1) return false;
            // Coming back from the picker: carry on only if the picked
            // company really is one of theirs.
            if (isContinuation) {
              return (await chosenCompany(user.id, session.activeOrganizationId)) === null;
            }
            return true;
          },
          // The consent, authorization code and refresh token are all tied to
          // this value: the company chosen when the user connected.
          consentReferenceId: async ({ user, session }) => {
            const company = await chosenCompany(user.id, session.activeOrganizationId);
            if (company === null) {
              throw new APIError("FORBIDDEN", { message: "Pick one of your companies to connect." });
            }
            return company;
          },
        },

        // Put the chosen company in every access token as the `tenant` claim.
        // This runs at every token issue, refresh included, and Better Auth
        // doesn't re-check membership on refresh, so we do: someone removed
        // from the company gets no new token.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user || !referenceId || !(await isMember(user.id, referenceId))) {
            throw new APIError("FORBIDDEN", { message: "You are no longer a member of this company." });
          }
          return { [TENANT_CLAIM]: referenceId };
        },
      }),

      // Client ID Metadata Documents: the spec's preferred way for an app to
      // identify itself. Its client_id is a URL to a JSON document describing
      // it. Installing this plugin makes the server advertise
      // client_id_metadata_document_supported and the "none" auth method,
      // which is what Claude checks before choosing CIMD over DCR.
      cimd({
        fetchClientMetadataResource,
        isMetadataDocumentUrlAllowed: (clientIdUrl) => isAllowedCimdUrl(clientIdUrl),
        // MCP 2026-07-28 rules: the document must have a name and redirect URIs.
        metadataProfile: "mcp-2026-07-28",
        // Re-fetch a cached document at most every 10 minutes.
        metadataRevalidationInterval: "10m",
      }),
    ],
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

// The callback hosts of the AI apps we support. Add a host here to support
// another client (and say why in NOTES.md).
//   Claude:  https://claude.ai/api/mcp/auth_callback
//   ChatGPT: https://chatgpt.com/connector_platform_oauth_redirect
export const REDIRECT_HOSTS: readonly string[] = ["claude.ai", "claude.com", "chatgpt.com"];
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export function isAllowedRedirectUri(redirectUri: string): boolean {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  if (url.protocol === "https:") return REDIRECT_HOSTS.includes(url.hostname);
  // Claude Code and the MCP Inspector sign in through a local callback.
  return url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
}
