import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    // The first request in a run also warms up the Workers runtime.
    testTimeout: 60_000,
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
