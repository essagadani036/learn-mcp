import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

// The Workers test runtime needs the Hyperdrive local connection string in the
// process environment, and it must not live in this committed file. Load it
// from the git-ignored .dev.vars instead.
try {
  for (const line of readFileSync(".dev.vars", "utf8").split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2];
    }
  }
} catch {
  // No .dev.vars: the database tests will be skipped or the binding will
  // report a clear error.
}


export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Unit tests and CI use the deterministic test embedder and need no
      // Cloudflare login or network: never open remote bindings in tests.
      remoteBindings: false,
      miniflare: {
        bindings: {
          // A test-only HMAC key for sealed confirmations. The real key is a
          // Wrangler secret (see SECURITY.md) and never lives in the repo.
          CONFIRMATION_SECRET:
            "test-only-confirmation-secret-at-least-32-bytes",
        },
      },
    }),
  ],
  test: {
    // The first request in a run also warms up the Workers runtime.
    testTimeout: 60_000,
    // Setup hooks connect to the database too, and the default 10s is too
    // short on a cold Neon compute.
    hookTimeout: 60_000,
    // pg is CommonJS with relative requires, which the Workers test runtime
    // cannot resolve on its own; let Vite pre-bundle it.
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["pg"],
          // The Workers runtime supplies Node's built-in modules
          // (nodejs_compat), so keep them out of the bundle instead of
          // asking the Node-side optimizer to resolve them.
          rolldownOptions: {
            external: [
              /^(node:)?(assert|buffer|crypto|dns|events|fs|net|os|path|stream|string_decoder|tls|util|timers)(\/.*)?$/,
            ],
          },
        },
      },
    },
  },
});
