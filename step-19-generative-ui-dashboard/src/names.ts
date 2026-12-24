// Cloudflare names each queue and Workflow once per account, so the staging and
// production copies of this Worker need their own names: a shared queue would
// let one environment consume the other's messages. Wrangler deploys an
// environment as learn-mcp-step-19-<environment> (see wrangler.jsonc), and
// these helpers build the matching resource names. The config and this file
// must agree.

export const WORKER_BASE_NAME = "learn-mcp-step-19";

/**
 * The suffix Wrangler adds to an environment's Worker name: "" for
 * development (the top level), "-staging" or "-production" otherwise.
 */
export function stageSuffix(environment: string | undefined): string {
  if (!environment || environment === "development") return "";
  return `-${environment}`;
}

/** A per-environment resource name, e.g. learn-mcp-step-19-staging-events. */
export function resourceName(
  env: Pick<Env, "ENVIRONMENT">,
  suffix: string,
): string {
  return `${WORKER_BASE_NAME}${stageSuffix(env.ENVIRONMENT)}-${suffix}`;
}
