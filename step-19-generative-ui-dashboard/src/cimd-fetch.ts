import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// Client ID Metadata Documents: an MCP client such as ChatGPT identifies
// itself with the URL of a JSON document it publishes. The CIMD plugin fetches
// that URL, so the fetch must be careful: only HTTPS, only public hosts, and no
// redirects (a redirect could point at an internal address after the first
// check).
//
// Workers fetch resolves names itself and blocks private addresses, so this
// wrapper adds the checks the plugin asks of the runtime boundary: a strict
// scheme and host check, and manual redirects. A 304 Not Modified is returned
// unchanged, because the plugin revalidates a cached document with
// If-None-Match and treats 304 as "still current".

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^0\./,
  /^\[?::1\]?$/,
  /^\[?f[cd][0-9a-f]{2}:/i,
  /^\[?fe80:/i,
];

export function isPublicHost(hostname: string): boolean {
  return !PRIVATE_HOST_PATTERNS.some((pattern) => pattern.test(hostname));
}

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (
  input,
  init,
) => {
  const url = new URL(
    typeof input === "string" || input instanceof URL
      ? input.toString()
      : input.url,
  );

  if (url.protocol !== "https:") {
    throw new Error("Client metadata documents must be served over HTTPS.");
  }

  if (!isPublicHost(url.hostname)) {
    throw new Error(
      `Refusing to fetch client metadata from a private host (${url.hostname}).`,
    );
  }

  const response = await fetch(url, { ...init, redirect: "manual" });

  if (REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel();
    throw new Error(
      `Refusing to follow a ${response.status} redirect from ${url.href}.`,
    );
  }

  return response;
};
