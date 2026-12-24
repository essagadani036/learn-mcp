import { tracing } from "cloudflare:workers";

// Spans for the parts of a request we wrote ourselves. Cloudflare already
// traces platform calls (a fetch, a KV read, a D1 query); a custom span shows
// our own stages (a tool call, a database transaction, one queue message, one
// Workflow run) in the same trace, so one tool call can be followed from the
// MCP request all the way to Neon, a queue or a Workflow.
//
// Spans carry no arguments, customer data or tokens: only names, counts and
// outcomes, the same rule the audit log follows.

export type SpanAttributes = Record<
  string,
  string | number | boolean | undefined
>;

/**
 * Runs `run` inside one named span.
 *
 * `enterSpan` ends the span when the callback's promise settles, so this
 * wrapper only adds the attributes and turns a thrown error into an error
 * status plus a recorded exception. The error is rethrown unchanged: tracing
 * never changes what the code does.
 *
 * When tracing is off (tests, or a Worker with observability disabled) the
 * callback still runs; the spans are simply not recorded.
 */
export function withSpan<T>(
  name: string,
  attributes: SpanAttributes,
  run: (span: Span) => Promise<T>,
): Promise<T> {
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      const result = await run(span);
      span.setStatus({ code: "ok" });
      return result;
    } catch (error) {
      span.recordException(
        error instanceof Error
          ? error
          : { message: typeof error === "string" ? error : "unknown error" },
      );
      span.setStatus({
        code: "error",
        message: error instanceof Error ? error.message : "unknown error",
      });
      throw error;
    }
  });
}
