import { AUTH_BASE_PATH, type Auth, SIGN_IN_PATH } from "./config";

// The three small pages of the sign-in flow. Better Auth has no built-in UI:
// its authorize endpoint redirects to these pages with a signed query string
// (client_id, scope, ..., sig), and each page sends that string back as
// `oauth_query`, so Better Auth can carry on with exactly the request it
// signed. The pages' JavaScript is one static file (PAGE_SCRIPT) so the
// Content-Security-Policy can forbid inline scripts.

export const PAGE_SCRIPT_PATH = "/auth-pages.js";

// Escape text before putting it in HTML. Names and client details come from
// users and from AI apps' metadata documents, so never trust them.
function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Stockroom</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } label { display: block; margin: .75rem 0 .25rem; }
  input[type=email], input[type=password], input[type=text] { width: 100%; padding: .5rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .5rem 1rem; } .muted { color: #59636e; font-size: .9rem; }
  .error { color: #b42318; min-height: 1.5em; } fieldset { border: 0; padding: 0; }
</style></head>
<body>${body}<p class="error" id="error" role="alert"></p>
<script src="${PAGE_SCRIPT_PATH}"></script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Only our own script runs, and no other site can frame these pages
      // (framing the consent page would let a site trick a click on Allow).
      "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

// GET /sign-in: sign in, or create an account, with email and password.
export function signInPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
<p class="muted">An AI app wants to connect to your Stockroom sales data.</p>
<form id="sign-in-form" data-page="sign-in">
  <fieldset id="name-field" hidden><label for="name">Your name</label><input id="name" name="name" type="text" autocomplete="name" maxlength="100"></fieldset>
  <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required>
  <label for="password">Password (at least 10 characters)</label><input id="password" name="password" type="password" autocomplete="current-password" minlength="10" required>
  <button type="submit" id="submit">Sign in</button>
</form>
<p class="muted"><a href="#" id="toggle-mode">New here? Create an account</a></p>`,
  );
}

// GET /select-company: shown after sign-in to users in more than one company.
export async function selectCompanyPage(auth: Auth, request: Request): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return redirectToSignIn(request);
  const companies = await auth.api.listOrganizations({ headers: request.headers });
  const active = session.session.activeOrganizationId;
  const options = companies
    .map(
      (c, i) =>
        `<label><input type="radio" name="company" value="${esc(c.id)}"${
          c.id === active || (!active && i === 0) ? " checked" : ""
        }> ${esc(c.name)}</label>`,
    )
    .join("\n");
  return page(
    "Choose a company",
    `<h1>Which company is this connection for?</h1>
<p class="muted">The AI app will only see this company's data. To use another company, connect again.</p>
<form id="company-form" data-page="select-company">${options}<button type="submit">Continue</button></form>`,
  );
}

// GET /consent: what the app is asking for, and Allow or Deny.
export async function consentPage(auth: Auth, request: Request): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return redirectToSignIn(request);
  const query = new URL(request.url).searchParams;
  const clientId = query.get("client_id") ?? "";
  const scopes = (query.get("scope") ?? "").split(" ").filter(Boolean);

  // An app's name and logo are claims it makes about itself, so show where
  // the app really comes from too: the host of its client ID (for CIMD) or
  // of its redirect URI.
  let clientName = "An AI app";
  let redirectHost = "";
  try {
    const client = await auth.api.getOAuthClientPublic({ query: { client_id: clientId }, headers: request.headers });
    if (client.client_name) clientName = client.client_name;
    const firstRedirect = client.redirect_uris?.[0];
    if (firstRedirect) redirectHost = new URL(firstRedirect).host;
  } catch {
    return page("Unknown app", `<h1>Unknown app</h1><p>This sign-in link isn't valid. Start connecting again from your AI app.</p>`);
  }
  let clientIdHost = "";
  try {
    clientIdHost = new URL(clientId).host;
  } catch {
    // A DCR client ID is an opaque string, not a URL.
  }

  const companies = await auth.api.listOrganizations({ headers: request.headers });
  const company = companies.find((c) => c.id === session.session.activeOrganizationId);

  return page(
    "Allow access",
    `<h1>Allow ${esc(clientName)} to use Stockroom?</h1>
<p>It will act as <strong>${esc(session.user.email)}</strong> in <strong>${esc(company?.name ?? "your company")}</strong>.</p>
<p class="muted">App identity: ${esc(clientIdHost || "registered app")}${redirectHost ? `, returns to ${esc(redirectHost)}` : ""}.<br>
Requested: ${esc(scopes.join(", ") || "basic access")}.</p>
<form id="consent-form" data-page="consent">
  <button type="submit" name="decision" value="allow">Allow</button>
  <button type="submit" name="decision" value="deny">Deny</button>
</form>`,
  );
}

// Lost the session (for example cookies cleared): start from the sign-in page
// with the same signed query.
function redirectToSignIn(request: Request): Response {
  const url = new URL(request.url);
  return Response.redirect(new URL(`${SIGN_IN_PATH}${url.search}`, url).toString(), 302);
}

// The pages' JavaScript. Each form posts JSON to Better Auth with the signed
// query from the address bar, then goes wherever Better Auth says next (the
// picker, the consent page, or back to the AI app with a code).
export function pageScript(): Response {
  const js = `"use strict";
const base = ${JSON.stringify(AUTH_BASE_PATH)};
const oauthQuery = location.search.slice(1);
const errorBox = document.getElementById("error");
async function post(path, body, withQuery = true) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(withQuery ? { ...body, oauth_query: oauthQuery } : body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error_description || "Something went wrong. Try again.");
  return data;
}
function go(data) {
  if (data && data.url) location.assign(data.url);
  else errorBox.textContent = "Signed in, but the app didn't say where to go next. Start connecting again from your AI app.";
}
function handle(form, run) {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.textContent = "";
    try { go(await run(event)); } catch (err) { errorBox.textContent = err.message; }
  });
}

const signIn = document.querySelector("[data-page=sign-in]");
if (signIn) {
  let creating = false;
  document.getElementById("toggle-mode").addEventListener("click", (event) => {
    event.preventDefault();
    creating = !creating;
    document.getElementById("name-field").hidden = !creating;
    document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
    event.target.textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
  });
  handle(signIn, () => {
    const email = signIn.email.value, password = signIn.password.value;
    return creating
      ? post("/sign-up/email", { name: signIn.name.value || email, email, password })
      : post("/sign-in/email", { email, password });
  });
}

const picker = document.querySelector("[data-page=select-company]");
if (picker) {
  handle(picker, async () => {
    const chosen = picker.querySelector("input[name=company]:checked");
    if (!chosen) throw new Error("Pick a company.");
    // No oauth_query here: this call only switches the session's company.
    await post("/organization/set-active", { organizationId: chosen.value }, false);
    return post("/oauth2/continue", { postLogin: true });
  });
}

const consent = document.querySelector("[data-page=consent]");
if (consent) {
  handle(consent, (event) => post("/oauth2/consent", { accept: event.submitter.value === "allow" }));
}
`;
  return new Response(js, {
    headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" },
  });
}
