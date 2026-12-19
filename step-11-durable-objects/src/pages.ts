// The pages the OAuth flow hands to the browser: a sign-in and sign-up page,
// a consent screen, and the invitation acceptance page. They are plain HTML
// with no build step, served by the Worker itself. Better Auth's mcp() plugin
// sends users here with a signed `oauth_query`, and continues the
// authorization request once a session exists (the forms carry the query in a
// hidden field). Styling stays inline and self-contained so these pages work
// before any widget bundle loads.

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// JSON sitting inside an inline <script> must not be able to close the tag.
function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

const LOGO_MARK = `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <path d="M4.5 7.5 12 3.75l7.5 3.75L12 11.25 4.5 7.5Z" fill="currentColor"/>
  <path d="m4.5 12 7.5 3.75L19.5 12M4.5 16.5 12 20.25l7.5-3.75" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const CHECK_ICON = `<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
  <path fill-rule="evenodd" d="M16.704 5.29a1 1 0 0 1 .006 1.414l-7.5 7.6a1 1 0 0 1-1.42.004l-3.5-3.5a1 1 0 1 1 1.414-1.414l2.786 2.786 6.8-6.89a1 1 0 0 1 1.414 0Z" clip-rule="evenodd"/>
</svg>`;

const SHIELD_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M12 3 5 5.8v5.4c0 4.4 2.9 8.2 7 9.8 4.1-1.6 7-5.4 7-9.8V5.8L12 3Z"/>
  <path d="m9.2 11.8 2 2 3.6-3.7"/>
</svg>`;

const STYLES = `
  :root {
    color-scheme: light dark;
    --bg: #f2f5fb;
    --surface: #ffffff;
    --surface-soft: #f7f9fd;
    --ink: #0f172a;
    --muted: #526077;
    --line: #dce5f1;
    --line-strong: #c3d0e2;
    --brand-solid: #1d4ed8;
    --brand-solid-hover: #1e40af;
    --brand-soft: #eff6ff;
    --accent: #c2410c;
    --accent-soft: #fff7ed;
    --danger: #b42318;
    --danger-bg: #fef3f2;
    --success: #067647;
    --success-bg: #ecfdf3;
    --ring: #2563eb;
    --radius-lg: 24px;
    --radius-md: 12px;
    --radius-sm: 10px;
    --shadow-card: 0 28px 64px -30px rgba(15, 23, 42, 0.35), 0 2px 8px rgba(15, 23, 42, 0.05);
    --font-sans: "Plus Jakarta Sans", "Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
  }

  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #070d18;
      --surface: #0f1a2e;
      --surface-soft: #14213a;
      --ink: #f1f5fb;
      --muted: #a4b3c9;
      --line: #24344f;
      --line-strong: #364b6d;
      --brand-solid: #2563eb;
      --brand-solid-hover: #3b82f6;
      --brand-soft: rgba(37, 99, 235, 0.16);
      --accent: #fdba74;
      --accent-soft: rgba(234, 88, 12, 0.16);
      --danger: #fca5a5;
      --danger-bg: rgba(180, 35, 24, 0.22);
      --success: #6ee7b7;
      --success-bg: rgba(6, 118, 71, 0.22);
      --ring: #60a5fa;
      --shadow-card: 0 28px 64px -30px rgba(0, 0, 0, 0.75), 0 2px 8px rgba(0, 0, 0, 0.25);
    }
  }

  *, *::before, *::after { box-sizing: border-box; }
  html, body { min-height: 100%; }
  body {
    margin: 0;
    min-height: 100vh;
    background:
      radial-gradient(circle at 10% 8%, rgba(37, 99, 235, 0.14), transparent 30rem),
      radial-gradient(circle at 92% 92%, rgba(234, 88, 12, 0.1), transparent 28rem),
      var(--bg);
    color: var(--ink);
    font-family: var(--font-sans);
    font-size: 16px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  a { color: inherit; }
  button, input { font: inherit; }
  svg { display: block; }

  .auth-shell {
    display: grid;
    grid-template-columns: minmax(0, 0.94fr) minmax(0, 1.06fr);
    min-height: 100vh;
  }

  .brand-panel {
    position: relative;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 40px;
    overflow: hidden;
    padding: clamp(28px, 5vw, 64px);
    background:
      radial-gradient(900px 420px at 100% 0%, rgba(96, 165, 250, 0.38), transparent 62%),
      radial-gradient(560px 380px at 0% 100%, rgba(234, 88, 12, 0.24), transparent 68%),
      linear-gradient(155deg, #0a1c45 0%, #0f2d6b 55%, #17409a 100%);
    color: #eff6ff;
  }
  .brand-panel::after {
    content: "";
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(rgba(255, 255, 255, 0.055) 1px, transparent 1px),
      linear-gradient(90deg, rgba(255, 255, 255, 0.055) 1px, transparent 1px);
    background-size: 44px 44px;
    mask-image: linear-gradient(to bottom, rgba(0, 0, 0, 0.85), transparent 86%);
    -webkit-mask-image: linear-gradient(to bottom, rgba(0, 0, 0, 0.85), transparent 86%);
    pointer-events: none;
  }
  .brand-panel > * { position: relative; z-index: 1; }

  .brand {
    display: inline-flex;
    align-items: center;
    gap: 11px;
    width: fit-content;
    color: #ffffff;
    text-decoration: none;
    font-size: 1.08rem;
    font-weight: 700;
    letter-spacing: -0.02em;
  }
  .brand-mark {
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: 12px;
    background: linear-gradient(135deg, #ffffff, #dbeafe);
    color: #0f2d6b;
    box-shadow: 0 8px 22px rgba(2, 8, 23, 0.28);
  }
  .brand-mark svg { width: 21px; height: 21px; }
  .brand-tag {
    padding: 3px 8px;
    border: 1px solid rgba(191, 219, 254, 0.35);
    border-radius: 999px;
    color: #bfdbfe;
    font-size: 0.68rem;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .brand-copy { max-width: 35rem; }
  .brand-eyebrow {
    margin: 0 0 14px;
    color: #93c5fd;
    font-size: 0.74rem;
    font-weight: 700;
    letter-spacing: 0.15em;
    text-transform: uppercase;
  }
  .brand-title {
    margin: 0 0 16px;
    font-size: clamp(2rem, 3.8vw, 3.3rem);
    font-weight: 700;
    line-height: 1.06;
    letter-spacing: -0.045em;
    text-wrap: balance;
  }
  .brand-lede {
    max-width: 32rem;
    margin: 0;
    color: #dbeafe;
    font-size: 1.02rem;
    line-height: 1.65;
  }
  .brand-points {
    display: grid;
    gap: 12px;
    max-width: 30rem;
    margin: 28px 0 0;
    padding: 0;
    list-style: none;
  }
  .brand-points li {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    color: #eff6ff;
    font-size: 0.92rem;
    line-height: 1.45;
  }
  .brand-points svg {
    flex: none;
    width: 18px;
    height: 18px;
    margin-top: 2px;
    color: #93c5fd;
  }
  .brand-foot {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: #bfdbfe;
    font-size: 0.78rem;
  }
  .brand-foot svg { flex: none; width: 16px; height: 16px; }

  .auth-main {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: clamp(22px, 4vw, 56px);
  }
  .auth-card {
    width: 100%;
    max-width: 29.5rem;
    padding: clamp(22px, 3.4vw, 38px);
    border: 1px solid var(--line);
    border-radius: var(--radius-lg);
    background: var(--surface);
    box-shadow: var(--shadow-card);
  }
  .auth-eyebrow {
    margin: 0 0 8px;
    color: var(--accent);
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.14em;
    text-transform: uppercase;
  }
  .auth-title {
    margin: 0 0 8px;
    font-size: clamp(1.5rem, 2.5vw, 2rem);
    font-weight: 700;
    line-height: 1.16;
    letter-spacing: -0.03em;
    text-wrap: balance;
  }
  .auth-lede {
    margin: 0 0 24px;
    color: var(--muted);
    font-size: 0.94rem;
    line-height: 1.6;
  }

  .auth-tabs { position: relative; display: flex; flex-direction: column; gap: 18px; }
  .tab-radio {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
    pointer-events: none;
  }
  .tab-list {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
    padding: 4px;
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    background: var(--surface-soft);
  }
  .tab-label {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 40px;
    padding: 8px 10px;
    border-radius: 9px;
    color: var(--muted);
    font-size: 0.88rem;
    font-weight: 600;
    text-align: center;
    cursor: pointer;
    transition: background 0.18s ease, color 0.18s ease, box-shadow 0.18s ease;
  }
  .tab-label:hover { color: var(--ink); }
  #auth-mode-signin:checked ~ .tab-list label[for="auth-mode-signin"],
  #auth-mode-signup:checked ~ .tab-list label[for="auth-mode-signup"] {
    background: var(--surface);
    color: var(--ink);
    box-shadow: 0 1px 5px rgba(15, 23, 42, 0.12);
  }
  #auth-mode-signin:focus-visible ~ .tab-list label[for="auth-mode-signin"],
  #auth-mode-signup:focus-visible ~ .tab-list label[for="auth-mode-signup"] {
    outline: 2px solid var(--ring);
    outline-offset: 2px;
  }
  #auth-mode-signin:checked ~ .tab-panels .panel-signup,
  #auth-mode-signup:checked ~ .tab-panels .panel-signin { display: none; }

  .auth-form { display: flex; flex-direction: column; gap: 15px; }
  .field { display: flex; flex-direction: column; gap: 6px; }
  .field label { color: var(--ink); font-size: 0.84rem; font-weight: 600; }
  .input {
    width: 100%;
    min-height: 46px;
    padding: 11px 13px;
    border: 1px solid var(--line-strong);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--ink);
    font-size: 0.95rem;
    line-height: 1.4;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  .input::placeholder { color: var(--muted); opacity: 0.66; }
  .input:hover { border-color: var(--muted); }
  .input:focus {
    outline: none;
    border-color: var(--brand-solid);
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--brand-solid) 18%, transparent);
  }
  .field-hint { margin: 0; color: var(--muted); font-size: 0.77rem; line-height: 1.45; }
  .field-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    min-height: 46px;
    padding: 11px 18px;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    font-size: 0.94rem;
    font-weight: 650;
    line-height: 1.2;
    text-align: center;
    text-decoration: none;
    cursor: pointer;
    transition: transform 0.12s ease, background 0.16s ease, border-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease;
  }
  .btn:active:not(:disabled) { transform: translateY(1px); }
  .btn:focus-visible, .brand:focus-visible { outline: 2px solid var(--ring); outline-offset: 3px; }
  .btn:disabled { opacity: 0.6; cursor: not-allowed; }
  .btn-block { width: 100%; }
  .btn-primary {
    background: var(--brand-solid);
    color: #ffffff;
    box-shadow: 0 12px 24px -14px rgba(29, 78, 216, 0.8);
  }
  .btn-primary:hover:not(:disabled) { background: var(--brand-solid-hover); }
  .btn-secondary {
    border-color: var(--line-strong);
    background: var(--surface);
    color: var(--ink);
  }
  .btn-secondary:hover:not(:disabled) { border-color: var(--muted); background: var(--surface-soft); }
  .btn-ghost { background: transparent; color: var(--muted); }
  .btn-ghost:hover:not(:disabled) { background: var(--surface-soft); color: var(--ink); }
  .button-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }

  .notice {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    margin: 0 0 18px;
    padding: 12px 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    background: var(--surface-soft);
    color: var(--muted);
    font-size: 0.87rem;
    line-height: 1.5;
  }
  .notice svg { flex: none; width: 18px; height: 18px; margin-top: 1px; }
  .notice strong { color: var(--ink); font-weight: 600; }
  .notice-error {
    border-color: color-mix(in srgb, var(--danger) 32%, var(--line));
    background: var(--danger-bg);
    color: var(--danger);
  }
  .notice-error strong { color: inherit; }
  .notice-success {
    border-color: color-mix(in srgb, var(--success) 32%, var(--line));
    background: var(--success-bg);
    color: var(--success);
  }
  .notice-success strong { color: inherit; }
  .notice-accent {
    border-color: color-mix(in srgb, var(--accent) 24%, var(--line));
    background: var(--accent-soft);
  }

  .divider {
    display: flex;
    align-items: center;
    gap: 12px;
    margin: 4px 0;
    color: var(--muted);
    font-size: 0.7rem;
    font-weight: 600;
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }
  .divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: var(--line); }
  .status { min-height: 20px; margin: 0; color: var(--muted); font-size: 0.85rem; line-height: 1.45; }
  .status.is-error { color: var(--danger); }

  .auth-foot {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 22px 0 0;
    padding-top: 18px;
    border-top: 1px solid var(--line);
    color: var(--muted);
    font-size: 0.78rem;
    line-height: 1.5;
  }
  .auth-foot svg { flex: none; width: 16px; height: 16px; margin-top: 1px; color: var(--brand-solid); }

  .consent-details {
    display: grid;
    gap: 10px;
    margin: 0 0 22px;
    padding: 0;
    list-style: none;
  }
  .consent-details li {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 11px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    background: var(--surface-soft);
    color: var(--ink);
    font-size: 0.88rem;
    line-height: 1.45;
  }
  .consent-details svg { flex: none; width: 18px; height: 18px; margin-top: 1px; color: var(--brand-solid); }
  .consent-actions { display: flex; flex-direction: column; gap: 12px; }
  .consent-actions .button-row { width: 100%; }

  .invite-summary {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0 0 20px;
    padding: 13px 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius-md);
    background: var(--surface-soft);
    font-size: 0.88rem;
  }
  .invite-summary span { color: var(--muted); font-size: 0.76rem; text-transform: uppercase; letter-spacing: 0.08em; font-weight: 600; }
  .invite-summary strong { font-weight: 600; overflow-wrap: anywhere; }

  @media (max-width: 900px) {
    .auth-shell { grid-template-columns: 1fr; }
    .brand-panel { gap: 28px; padding: 26px 22px 30px; }
    .brand-title { font-size: clamp(1.8rem, 7vw, 2.5rem); }
    .brand-points { display: none; }
    .brand-foot { margin-top: 4px; }
    .auth-main { align-items: flex-start; padding: 20px 16px 36px; }
    .auth-card { max-width: 32rem; }
  }
  @media (max-width: 440px) {
    .field-row, .button-row { grid-template-columns: 1fr; }
    .tab-label { font-size: 0.84rem; }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; }
  }
`;

const BRAND_PANEL = `<aside class="brand-panel">
  <a class="brand" href="/login" aria-label="Stockroom home">
    <span class="brand-mark">${LOGO_MARK}</span>
    <span>Stockroom</span>
    <span class="brand-tag">Sales assistant</span>
  </a>
  <div class="brand-copy">
    <p class="brand-eyebrow">Stockroom access</p>
    <h1 class="brand-title">Your sales data, ready when you are.</h1>
    <p class="brand-lede">Connect Claude or ChatGPT to review orders, spot trends and create new orders for your company — without moving data between tools.</p>
    <ul class="brand-points">
      <li>${CHECK_ICON}<span>Sign in once and let your AI assistant work with your company&rsquo;s sales data.</span></li>
      <li>${CHECK_ICON}<span>Every company&rsquo;s records stay separate, protected by company-scoped access.</span></li>
      <li>${CHECK_ICON}<span>Approve access explicitly before an app can act on your behalf.</span></li>
    </ul>
  </div>
  <p class="brand-foot">${SHIELD_ICON}<span>Secure OAuth connection &middot; Company-scoped data</span></p>
</aside>`;

type AuthPageOptions = {
  title: string;
  eyebrow?: string;
  heading: string;
  lede?: string;
  content: string;
  foot?: string;
  wide?: boolean;
};

function authPage(options: AuthPageOptions): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#0f2d6b">
<title>${escapeHtml(options.title)} &middot; Stockroom</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>${STYLES}</style>
</head>
<body>
<div class="auth-shell">
${BRAND_PANEL}
<main class="auth-main">
  <section class="auth-card" aria-labelledby="auth-title">
    ${options.eyebrow ? `<p class="auth-eyebrow">${escapeHtml(options.eyebrow)}</p>` : ""}
    <h2 class="auth-title" id="auth-title">${options.heading}</h2>
    ${options.lede ? `<p class="auth-lede">${options.lede}</p>` : ""}
    ${options.content}
    <p class="auth-foot">${SHIELD_ICON}<span>${options.foot ?? "You control which app can access your Stockroom account. You can remove access at any time."}</span></p>
  </section>
</main>
</div>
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

function passwordField(id: string, autoComplete: "current-password" | "new-password"): string {
  return `<div class="field">
    <label for="${id}">Password</label>
    <input class="input" id="${id}" name="password" type="password" autocomplete="${autoComplete}" minlength="8" required>
  </div>`;
}

export function loginPage(request: Request): Response {
  const oauthQuery = signedQuery(request);

  if (oauthQuery === "") {
    return authPage({
      title: "Sign in",
      eyebrow: "Stockroom access",
      heading: "Open this page from your app",
      lede: "This sign-in page is opened by Claude, ChatGPT or another app while you connect it to Stockroom.",
      content: `<div class="notice notice-accent">
        <span aria-hidden="true">${SHIELD_ICON}</span>
        <span><strong>No app request found.</strong> Start the connection from your app&rsquo;s connectors or MCP settings so Stockroom can send you back when you finish.</span>
      </div>`,
    });
  }

  const hidden = `<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">`;

  return authPage({
    title: "Sign in",
    eyebrow: "Welcome to Stockroom",
    heading: "Sign in or create your account",
    lede: "Connect your company to the app that sent you here. New accounts get their own company automatically.",
    content: `<div class="auth-tabs">
      <input class="tab-radio" type="radio" name="auth-mode" id="auth-mode-signin" checked>
      <input class="tab-radio" type="radio" name="auth-mode" id="auth-mode-signup">
      <div class="tab-list" role="tablist" aria-label="Account access">
        <label class="tab-label" for="auth-mode-signin" role="tab">Sign in</label>
        <label class="tab-label" for="auth-mode-signup" role="tab">Create account</label>
      </div>
      <div class="tab-panels">
        <div class="panel-signin" role="tabpanel" aria-label="Sign in">
          <form class="auth-form" method="post" action="/api/auth/sign-in/email">
            ${hidden}
            <div class="field">
              <label for="signin-email">Work email</label>
              <input class="input" id="signin-email" name="email" type="email" autocomplete="email" placeholder="you@company.com" required>
            </div>
            ${passwordField("signin-password", "current-password")}
            <button class="btn btn-primary btn-block" type="submit">Sign in and continue</button>
          </form>
        </div>
        <div class="panel-signup" role="tabpanel" aria-label="Create account">
          <form class="auth-form" method="post" action="/api/auth/sign-up/email">
            ${hidden}
            <div class="field">
              <label for="signup-name">Your name</label>
              <input class="input" id="signup-name" name="name" type="text" autocomplete="name" placeholder="Your full name" required>
            </div>
            <div class="field">
              <label for="signup-company">Company name</label>
              <input class="input" id="signup-company" name="companyName" type="text" autocomplete="organization" maxlength="120" placeholder="e.g. Karachi Traders">
              <p class="field-hint">This becomes your company in Stockroom. Leave it blank to use your name.</p>
            </div>
            <div class="field">
              <label for="signup-email">Work email</label>
              <input class="input" id="signup-email" name="email" type="email" autocomplete="email" placeholder="you@company.com" required>
            </div>
            ${passwordField("signup-password", "new-password")}
            <p class="field-hint">Use at least 8 characters. You will be the company admin and can invite teammates later.</p>
            <button class="btn btn-primary btn-block" type="submit">Create account and continue</button>
          </form>
        </div>
      </div>
    </div>`,
  });
}

export function consentPage(request: Request): Response {
  const oauthQuery = signedQuery(request);

  return authPage({
    title: "Allow access",
    eyebrow: "Permission request",
    heading: "Allow this app to use your Stockroom account?",
    lede: "The app will act as you in your company using the account you just signed in with.",
    content: `<div class="notice notice-accent">
        <span aria-hidden="true">${SHIELD_ICON}</span>
        <span><strong>Only approve apps you recognise.</strong> You can revoke access later by disconnecting the app.</span>
      </div>
      <ul class="consent-details">
        <li>${CHECK_ICON}<span>Read your company&rsquo;s orders, sales summaries and product catalog.</span></li>
        <li>${CHECK_ICON}<span>Register customers and create orders in your company when you ask.</span></li>
        <li>${CHECK_ICON}<span>Save drafts and update company settings you already have permission to change.</span></li>
      </ul>
      <div class="consent-actions">
        <div class="button-row">
          <button class="btn btn-secondary" id="deny" type="button">Cancel</button>
          <button class="btn btn-primary" id="allow" type="button">Allow access</button>
        </div>
        <p class="status" id="status" role="status" aria-live="polite"></p>
      </div>
      <script>
        (function () {
          const oauthQuery = ${jsonForScript(oauthQuery)};
          const status = document.getElementById("status");
          const allow = document.getElementById("allow");
          const deny = document.getElementById("deny");

          async function decide(accept) {
            allow.disabled = true;
            deny.disabled = true;
            status.classList.remove("is-error");
            status.textContent = "Working\\u2026";
            try {
              const response = await fetch("/api/auth/oauth2/consent", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ accept, oauth_query: oauthQuery }),
              });
              const result = await response.json().catch(() => ({}));
              if (!response.ok) {
                status.classList.add("is-error");
                status.textContent = result.message || result.error_description || "Something went wrong. Try again.";
                allow.disabled = false;
                deny.disabled = false;
                return;
              }
              if (result.url) {
                window.location.assign(result.url);
                return;
              }
              status.classList.add("is-error");
              status.textContent = "No redirect came back. Close this page and start again from the app.";
            } catch (error) {
              status.classList.add("is-error");
              status.textContent = "Could not reach Stockroom. Check your connection and try again.";
            }
            allow.disabled = false;
            deny.disabled = false;
          }

          allow.addEventListener("click", () => decide(true));
          deny.addEventListener("click", () => decide(false));
        })();
      </script>`,
  });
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
  const errorNotice = view.error
    ? `<div class="notice notice-error" role="alert">
        <span aria-hidden="true">${SHIELD_ICON}</span>
        <span><strong>Could not continue.</strong> ${escapeHtml(view.error)}</span>
      </div>`
    : "";

  if (view.accepted) {
    return authPage({
      title: "Invitation accepted",
      eyebrow: "Invitation accepted",
      heading: `Welcome to ${escapeHtml(view.organizationName)}`,
      lede: `You joined as <strong>${escapeHtml(view.role)}</strong>. You can close this page and return to your app.`,
      content: `<div class="notice notice-success" role="status">
          <span aria-hidden="true">${CHECK_ICON}</span>
          <span><strong>You are in.</strong> Reconnect the app if it does not refresh on its own.</span>
        </div>`,
    });
  }

  if (view.sessionEmail === null) {
    return authPage({
      title: "Accept invitation",
      eyebrow: "Company invitation",
      heading: `Join ${escapeHtml(view.organizationName)}`,
      lede: `This invitation is for <strong>${escapeHtml(view.email)}</strong>. Sign in, or create an account with that email, to accept it.`,
      content: `${errorNotice}
        <div class="auth-tabs">
          <input class="tab-radio" type="radio" name="invite-mode" id="invite-mode-signin" checked>
          <input class="tab-radio" type="radio" name="invite-mode" id="invite-mode-signup">
          <div class="tab-list" role="tablist" aria-label="Account access">
            <label class="tab-label" for="invite-mode-signin" role="tab">Sign in</label>
            <label class="tab-label" for="invite-mode-signup" role="tab">Create account</label>
          </div>
          <div class="tab-panels">
            <div class="panel-signin" role="tabpanel" aria-label="Sign in">
              <form class="auth-form" id="signin">
                <div class="field">
                  <label for="invite-signin-email">Email</label>
                  <input class="input" id="invite-signin-email" name="email" type="email" autocomplete="email" value="${escapeHtml(view.email)}" required>
                </div>
                ${passwordField("invite-signin-password", "current-password")}
                <button class="btn btn-primary btn-block" type="submit">Sign in to accept</button>
              </form>
            </div>
            <div class="panel-signup" role="tabpanel" aria-label="Create account">
              <form class="auth-form" id="signup">
                <div class="field">
                  <label for="invite-signup-name">Your name</label>
                  <input class="input" id="invite-signup-name" name="name" type="text" autocomplete="name" placeholder="Your full name" required>
                </div>
                <div class="field">
                  <label for="invite-signup-email">Email</label>
                  <input class="input" id="invite-signup-email" name="email" type="email" autocomplete="email" value="${escapeHtml(view.email)}" required>
                </div>
                ${passwordField("invite-signup-password", "new-password")}
                <p class="field-hint">Use at least 8 characters. Use the invited email so the invitation can be matched.</p>
                <button class="btn btn-primary btn-block" type="submit">Create account and continue</button>
              </form>
            </div>
          </div>
        </div>
        <p class="status" id="status" role="status" aria-live="polite"></p>
        <script>
          (function () {
            const status = document.getElementById("status");

            async function post(form, path, busyLabel) {
              const button = form.querySelector('button[type="submit"]');
              const idleLabel = button.textContent;
              button.disabled = true;
              button.textContent = busyLabel;
              status.classList.remove("is-error");
              status.textContent = "";
              try {
                const data = Object.fromEntries(new FormData(form));
                const response = await fetch(path, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(data),
                });
                if (response.ok) {
                  window.location.reload();
                  return;
                }
                const body = await response.json().catch(() => ({}));
                status.classList.add("is-error");
                status.textContent = body.message || "That did not work. Check the details and try again.";
              } catch (error) {
                status.classList.add("is-error");
                status.textContent = "Could not reach Stockroom. Check your connection and try again.";
              }
              button.disabled = false;
              button.textContent = idleLabel;
            }

            document.getElementById("signin").addEventListener("submit", (event) => {
              event.preventDefault();
              post(event.target, "/api/auth/sign-in/email", "Signing in\\u2026");
            });
            document.getElementById("signup").addEventListener("submit", (event) => {
              event.preventDefault();
              post(event.target, "/api/auth/sign-up/email", "Creating account\\u2026");
            });
          })();
        </script>`,
    });
  }

  if (view.sessionEmail.toLowerCase() !== view.email.toLowerCase()) {
    return authPage({
      title: "Accept invitation",
      eyebrow: "Wrong account",
      heading: `This invitation is for ${escapeHtml(view.email)}`,
      lede: `You are signed in as <strong>${escapeHtml(view.sessionEmail)}</strong>. Invitations can only be accepted by the invited email address.`,
      content: `${errorNotice}
        <div class="notice notice-accent">
          <span aria-hidden="true">${SHIELD_ICON}</span>
          <span>Sign out, then sign in with <strong>${escapeHtml(view.email)}</strong> and open this invitation link again. Or ask a company admin to invite your current address instead.</span>
        </div>
        <button class="btn btn-secondary btn-block" id="switch-account" type="button">Sign out and switch account</button>
        <p class="status" id="status" role="status" aria-live="polite"></p>
        <script>
          (function () {
            const status = document.getElementById("status");
            const button = document.getElementById("switch-account");
            button.addEventListener("click", async () => {
              button.disabled = true;
              button.textContent = "Signing out\\u2026";
              status.classList.remove("is-error");
              status.textContent = "";
              try {
                const response = await fetch("/api/auth/sign-out", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: "{}",
                });
                if (response.ok) {
                  window.location.reload();
                  return;
                }
                status.classList.add("is-error");
                status.textContent = "Could not sign out. Close the app, sign out there, and open this link again.";
              } catch (error) {
                status.classList.add("is-error");
                status.textContent = "Could not reach Stockroom. Check your connection and try again.";
              }
              button.disabled = false;
              button.textContent = "Sign out and switch account";
            });
          })();
        </script>`,
    });
  }

  return authPage({
    title: "Accept invitation",
    eyebrow: "Company invitation",
    heading: `Join ${escapeHtml(view.organizationName)}?`,
    lede: "Review the invitation and accept it to add this company to your account.",
    content: `${errorNotice}
      <div class="invite-summary">
        <span>Company</span>
        <strong>${escapeHtml(view.organizationName)}</strong>
        <span style="margin-top: 10px;">Your role</span>
        <strong>${escapeHtml(view.role)}</strong>
        <span style="margin-top: 10px;">Signed in as</span>
        <strong>${escapeHtml(view.sessionEmail)}</strong>
      </div>
      <form method="post" action="/accept-invitation?id=${id}">
        <input type="hidden" name="accept" value="1">
        <button class="btn btn-primary btn-block" type="submit">Accept invitation</button>
      </form>`,
  });
}
