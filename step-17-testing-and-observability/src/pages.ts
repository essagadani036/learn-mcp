// The two pages the OAuth flow hands to the browser: a sign-in form and a
// consent screen. They are plain HTML with no build step, served by the Worker
// itself. Better Auth's mcp() plugin sends users here with a signed
// `oauth_query`, and continues the authorization request once a session exists
// (the sign-in form carries the query in its body).

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STYLES = `
  :root { color-scheme: light dark; }
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; }
  form, .consent { display: flex; flex-direction: column; gap: .75rem; margin-top: 1.5rem; }
  fieldset { border: 1px solid color-mix(in srgb, currentColor 25%, transparent); border-radius: .5rem; padding: 1rem; }
  legend { padding: 0 .35rem; font-weight: 600; }
  label { display: flex; flex-direction: column; gap: .25rem; font-size: .9rem; }
  input { font: inherit; padding: .5rem; border-radius: .35rem; border: 1px solid color-mix(in srgb, currentColor 35%, transparent); }
  button { font: inherit; padding: .6rem; border-radius: .35rem; border: 0; cursor: pointer; background: #4f46e5; color: white; }
  button.secondary { background: transparent; color: inherit; border: 1px solid currentColor; }
  .hint { font-size: .85rem; opacity: .75; }
  #status { min-height: 1.2em; font-size: .9rem; }
`;

function page(title: string, body: string): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLES}</style>
</head>
<body>
${body}
</body>
</html>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

function signedQuery(request: Request): string {
  // The OAuth flow hands the page the signed authorization query as the
  // page's own search parameters (there is no client SDK here to repackage it
  // as `oauth_query`), so forward all of them. This page adds none of its own.
  return new URL(request.url).search.replace(/^\?/, "");
}

export function loginPage(request: Request): Response {
  const oauthQuery = signedQuery(request);
  const hidden = `<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">`;

  return page(
    "Sign in",
    `<h1>Sign in to Stockroom notes</h1>
<p class="hint">Connect your account to continue with the app that sent you here.</p>
${
  oauthQuery === ""
    ? '<p>This page is opened by an app during sign-in. Open it from the app you are connecting.</p>'
    : `
<form method="post" action="/api/auth/sign-in/email">
  <fieldset>
    <legend>I already have an account</legend>
    ${hidden}
    <label>Email <input type="email" name="email" autocomplete="email" required></label>
    <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
    <button type="submit">Sign in</button>
  </fieldset>
</form>
<form method="post" action="/api/auth/sign-up/email">
  <fieldset>
    <legend>Create an account</legend>
    ${hidden}
    <label>Name <input type="text" name="name" autocomplete="name" required></label>
    <label>Email <input type="email" name="email" autocomplete="email" required></label>
    <label>Password <input type="password" name="password" autocomplete="new-password" minlength="8" required></label>
    <button type="submit">Create account</button>
  </fieldset>
</form>`
}`,
  );
}

export function consentPage(request: Request): Response {
  const oauthQuery = signedQuery(request);

  return page(
    "Allow access",
    `<h1>Allow this app to use your notes?</h1>
<p class="hint">The app will act as you: it can list, read, create and delete your notes in your company, through the signed-in session you just created.</p>
<div class="consent">
  <button id="allow" type="button">Allow</button>
  <button id="deny" class="secondary" type="button">Cancel</button>
  <p id="status"></p>
</div>
<script>
  const oauthQuery = ${JSON.stringify(oauthQuery)};
  const status = document.getElementById("status");

  async function decide(accept) {
    status.textContent = "Working…";
    const response = await fetch("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accept, oauth_query: oauthQuery }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      status.textContent = result.message || result.error_description || "Something went wrong. Try again.";
      return;
    }
    if (result.url) {
      window.location.assign(result.url);
    } else {
      status.textContent = "No redirect came back. Close this page and start again from the app.";
    }
  }

  document.getElementById("allow").addEventListener("click", () => decide(true));
  document.getElementById("deny").addEventListener("click", () => decide(false));
</script>`,
  );
}

export type InvitationView = {
  invitationId: string;
  email: string;
  role: string;
  organizationName: string;
  sessionEmail: string | null;
  accepted: boolean;
  error?: string;
};

export function invitationPage(view: InvitationView): Response {
  const id = encodeURIComponent(view.invitationId);

  if (view.accepted) {
    return page(
      "Invitation accepted",
      `<h1>Welcome to ${escapeHtml(view.organizationName)}</h1>
<p>You joined as <strong>${escapeHtml(view.role)}</strong>. You can close this page and reconnect the app.</p>`,
    );
  }

  const error = view.error
    ? `<p role="alert"><strong>${escapeHtml(view.error)}</strong></p>`
    : "";

  if (view.sessionEmail === null) {
    return page(
      "Accept invitation",
      `<h1>Join ${escapeHtml(view.organizationName)}</h1>
<p class="hint">This invitation is for <strong>${escapeHtml(view.email)}</strong>. Sign in (or create an account) with that email first.</p>
${error}
<form id="signin">
  <fieldset>
    <legend>Sign in</legend>
    <label>Email <input type="email" name="email" autocomplete="email" required></label>
    <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
    <button type="submit">Sign in</button>
  </fieldset>
</form>
<form id="signup">
  <fieldset>
    <legend>Create an account</legend>
    <label>Name <input type="text" name="name" autocomplete="name" required></label>
    <label>Email <input type="email" name="email" autocomplete="email" required></label>
    <label>Password <input type="password" name="password" autocomplete="new-password" minlength="8" required></label>
    <button type="submit">Create account</button>
  </fieldset>
</form>
<p id="status"></p>
<script>
  const status = document.getElementById("status");
  async function post(form, path) {
    const data = Object.fromEntries(new FormData(form));
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
    if (response.ok) {
      window.location.reload();
    } else {
      const body = await response.json().catch(() => ({}));
      status.textContent = body.message || "That did not work. Check the details and try again.";
    }
  }
  document.getElementById("signin").addEventListener("submit", (event) => {
    event.preventDefault();
    post(event.target, "/api/auth/sign-in/email");
  });
  document.getElementById("signup").addEventListener("submit", (event) => {
    event.preventDefault();
    post(event.target, "/api/auth/sign-up/email");
  });
</script>`,
    );
  }

  if (view.sessionEmail.toLowerCase() !== view.email.toLowerCase()) {
    return page(
      "Accept invitation",
      `<h1>Join ${escapeHtml(view.organizationName)}</h1>
<p>This invitation is for <strong>${escapeHtml(view.email)}</strong>, but you are signed in as <strong>${escapeHtml(view.sessionEmail)}</strong>.</p>
<p>Sign out, then sign in with the invited email, or ask an admin to invite this address instead.</p>`,
    );
  }

  return page(
    "Accept invitation",
    `<h1>Join ${escapeHtml(view.organizationName)}?</h1>
<p class="hint">You are signed in as <strong>${escapeHtml(view.sessionEmail)}</strong> and will join as <strong>${escapeHtml(view.role)}</strong>.</p>
${error}
<form method="post" action="/accept-invitation?id=${id}">
  <input type="hidden" name="accept" value="1">
  <button type="submit">Accept invitation</button>
</form>`,
  );
}
