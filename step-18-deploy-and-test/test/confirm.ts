// Helpers for tests that call a destructive tool: the server asks for a
// confirmation first, so the test's callTool sends the sealed token back on a
// second call, exactly as a client without elicitation would.

export type ToolReply = {
  result?: {
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
  };
};

/** The sealed token in a confirmation prompt's text, if this is one. */
export function confirmationTokenInText(
  text: string | undefined,
): string | undefined {
  if (text === undefined) return undefined;
  return /confirmation_token: (\S+)/.exec(text)?.[1];
}

export function confirmationToken(reply: ToolReply): string | undefined {
  if (reply.result?.isError !== true) return undefined;
  return confirmationTokenInText(
    reply.result.content?.find((item) => item.type === "text")?.text,
  );
}
