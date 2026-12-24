// The dashboard eval: does the model compose the right screen for an intent?
//
// Each of the 20 prompts in evals/dashboard-intents.json names the tool, the
// arguments and the widget the user should see. The script reads the tool
// definitions from the server's tools/list (never hard-coded), asks the Claude
// API which tool to call for each prompt, and checks three things:
//
//   tool    the expected tool was chosen
//   args    its arguments match the expected ones (partial match)
//   widget  the chosen tool is linked to the expected MCP Apps widget
//
// Nothing executes, so no orders are written. The widget check reads the
// tool's `_meta.ui.resourceUri`, so it proves the intent would reach the right
// screen without rendering it; how the widget looks is still checked by hand in
// Claude and ChatGPT.
//
// Usage (from the step folder):
//   npm run eval:dashboard                 run, writes evals/results-dashboard.md
//   npm run eval:dashboard -- --dry-run    validate the file, send nothing
//   npm run eval:dashboard -- --min-pass-rate=0.85
//
// Needs in .dev.vars (see .dev.vars.example): MCP_URL, MCP_ACCESS_TOKEN and
// ANTHROPIC_API_KEY.

import { readFileSync, writeFileSync } from "node:fs";

const EVAL_FILE = "evals/dashboard-intents.json";
const RESULT_FILE = "evals/results-dashboard.md";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2026-10-21";
const MCP_PROTOCOL_VERSION = "2026-07-28";
const MAX_TOKENS = 1024;
const PROMPT_COUNT = 20;

type Expected = {
  tool: string;
  args?: Record<string, unknown>;
  widget?: string;
};

type EvalPrompt = {
  id: string;
  persona: string;
  prompt: string;
  read_only?: boolean;
  expected: Expected;
};

type EvalSet = {
  description: string;
  model: string;
  prompts: EvalPrompt[];
};

type McpTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  _meta?: { ui?: { resourceUri?: string } };
};

type ToolCall = { name: string; input: Record<string, unknown> };

type Outcome = {
  prompt: EvalPrompt;
  chosen?: ToolCall;
  toolOk: boolean;
  argsOk: boolean;
  widgetOk: boolean;
  error?: string;
};

function loadEvalSet(): EvalSet {
  const parsed = JSON.parse(readFileSync(EVAL_FILE, "utf8")) as EvalSet;
  if (!Array.isArray(parsed.prompts) || parsed.prompts.length !== PROMPT_COUNT) {
    throw new Error(
      `${EVAL_FILE} must have exactly ${PROMPT_COUNT} prompts (found ${parsed.prompts?.length ?? 0}).`,
    );
  }
  const ids = new Set<string>();
  for (const prompt of parsed.prompts) {
    if (ids.has(prompt.id)) throw new Error(`Duplicate eval id: ${prompt.id}`);
    ids.add(prompt.id);
    if (!prompt.prompt || !prompt.expected?.tool) {
      throw new Error(`Eval ${prompt.id} needs a prompt and an expected tool.`);
    }
  }
  return parsed;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set. Put it in .dev.vars (see .dev.vars.example) or the environment.`,
    );
  }
  return value;
}

/** Reads an MCP Streamable HTTP reply, which is JSON or server-sent events. */
function parseMcpBody(body: string, contentType: string | null): unknown {
  if (contentType?.includes("application/json")) return JSON.parse(body);
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = JSON.parse(line.slice("data:".length).trim()) as {
      result?: unknown;
      error?: unknown;
    };
    if (data.result !== undefined || data.error !== undefined) return data;
  }
  throw new Error(`No JSON-RPC message in the server's reply: ${body.slice(0, 300)}`);
}

/** The server's tool list, read over MCP, including each tool's widget link. */
async function fetchTools(url: string, token: string): Promise<McpTool[]> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": {
            name: "dashboard-evals",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  const body = await response.text();
  if (!response.ok) {
    throw new Error(
      `tools/list failed (${response.status}). Is MCP_URL the /mcp URL and MCP_ACCESS_TOKEN a valid token?\n${body.slice(0, 500)}`,
    );
  }

  const message = parseMcpBody(body, response.headers.get("content-type")) as {
    result?: { tools?: McpTool[] };
    error?: { message?: string };
  };
  if (message.error) throw new Error(`tools/list error: ${message.error.message}`);
  return message.result?.tools ?? [];
}

async function askClaude(
  body: Record<string, unknown>,
  apiKey: string,
): Promise<unknown[]> {
  const response = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    body: JSON.stringify(body),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Claude API error (${response.status}): ${text.slice(0, 500)}`);
  }
  return (JSON.parse(text) as { content?: unknown[] }).content ?? [];
}

function toolCalls(content: unknown[]): ToolCall[] {
  return content.flatMap((block) => {
    const record = block as { type?: string; name?: string; input?: unknown };
    if (record.type !== "tool_use" || typeof record.name !== "string") return [];
    return [
      {
        name: record.name,
        input: (record.input ?? {}) as Record<string, unknown>,
      },
    ];
  });
}

/**
 * Partial matching for expected arguments: objects match key by key, arrays
 * element by element, and `{ "$contains": "text" }` matches a string that
 * contains it. An eval names only the arguments that matter.
 */
function matches(actual: unknown, expected: unknown): boolean {
  if (
    typeof expected === "object" &&
    expected !== null &&
    !Array.isArray(expected) &&
    "$contains" in expected
  ) {
    return (
      typeof actual === "string" &&
      actual.includes(String((expected as { $contains: unknown }).$contains))
    );
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.every((item, index) => matches(actual[index], item))
    );
  }
  if (typeof expected === "object" && expected !== null) {
    if (typeof actual !== "object" || actual === null) return false;
    return Object.entries(expected).every(([key, value]) =>
      matches((actual as Record<string, unknown>)[key], value),
    );
  }
  return actual === expected;
}

function widgetOf(tools: McpTool[], toolName: string | undefined): string | undefined {
  if (toolName === undefined) return undefined;
  return tools.find((tool) => tool.name === toolName)?._meta?.ui?.resourceUri;
}

function judge(
  prompt: EvalPrompt,
  chosen: ToolCall | undefined,
  tools: McpTool[],
): Outcome {
  const toolOk = chosen?.name === prompt.expected.tool;
  const argsOk =
    toolOk &&
    (prompt.expected.args === undefined ||
      matches(chosen?.input ?? {}, prompt.expected.args));
  const widgetOk =
    prompt.expected.widget === undefined ||
    widgetOf(tools, chosen?.name) === prompt.expected.widget;
  return { prompt, chosen, toolOk, argsOk, widgetOk };
}

function describeArgs(args: Record<string, unknown> | undefined): string {
  if (args === undefined) return "–";
  const json = JSON.stringify(args);
  return json.length > 80 ? `${json.slice(0, 77)}...` : json;
}

function row(outcome: Outcome): string {
  const { prompt, chosen, toolOk, argsOk, widgetOk } = outcome;
  const result = outcome.error
    ? `error: ${outcome.error}`
    : toolOk && argsOk && widgetOk
      ? "pass"
      : "fail";
  return `| ${prompt.id} | ${prompt.persona} | ${prompt.prompt.replaceAll("|", "\\|")} | ${prompt.expected.tool} | ${chosen?.name ?? "–"} | ${describeArgs(chosen?.input)} | ${prompt.expected.widget ?? "–"} | ${result} |`;
}

function countPasses(outcomes: Outcome[]): number {
  return outcomes.filter(
    (outcome) => outcome.toolOk && outcome.argsOk && outcome.widgetOk,
  ).length;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const minPassRateArg = args
    .find((arg) => arg.startsWith("--min-pass-rate="))
    ?.slice("--min-pass-rate=".length);
  const minPassRate =
    minPassRateArg === undefined ? undefined : Number(minPassRateArg);
  if (
    minPassRate !== undefined &&
    (!Number.isFinite(minPassRate) || minPassRate < 0 || minPassRate > 1)
  ) {
    throw new Error("--min-pass-rate must be a number from 0 to 1, e.g. 0.85");
  }

  const evalSet = loadEvalSet();

  if (dryRun) {
    console.log(`${evalSet.prompts.length} prompts in ${EVAL_FILE}:`);
    for (const prompt of evalSet.prompts) {
      console.log(
        `  ${prompt.id.padEnd(6)} ${prompt.expected.tool.padEnd(20)} ${(prompt.expected.widget ?? "no widget").padEnd(30)} ${prompt.prompt.slice(0, 60)}`,
      );
    }
    console.log("\nDry run: nothing was sent.");
    return;
  }

  const model = process.env.ANTHROPIC_MODEL ?? evalSet.model;
  const apiKey = required("ANTHROPIC_API_KEY");
  const mcpUrl = required("MCP_URL");
  const mcpToken = required("MCP_ACCESS_TOKEN");

  const tools = await fetchTools(mcpUrl, mcpToken);
  console.log(`Read ${tools.length} tool definitions from ${mcpUrl}.`);

  const known = new Set(tools.map((tool) => tool.name));
  for (const prompt of evalSet.prompts) {
    if (!known.has(prompt.expected.tool)) {
      console.warn(
        `Warning: ${prompt.id} expects "${prompt.expected.tool}", which the server does not list.`,
      );
    }
  }

  const definitions = tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? "",
    input_schema: tool.inputSchema ?? { type: "object", properties: {} },
  }));

  const outcomes: Outcome[] = [];
  for (const prompt of evalSet.prompts) {
    const content = await askClaude(
      {
        model,
        max_tokens: MAX_TOKENS,
        tools: definitions,
        messages: [{ role: "user", content: prompt.prompt }],
      },
      apiKey,
    );
    outcomes.push(judge(prompt, toolCalls(content)[0], tools));
    process.stdout.write(".");
  }
  console.log("");

  const passed = countPasses(outcomes);
  const header = `| ID | Persona | Prompt | Expected tool | Chosen tool | Chosen args | Expected widget | Result |\n| --- | --- | --- | --- | --- | --- | --- | --- |`;
  const body = [
    "# Dashboard eval results",
    "",
    `Run ${new Date().toISOString()} against ${mcpUrl}. Model: \`${model}\`.`,
    "",
    "The widget column is checked from each tool's `_meta.ui.resourceUri`: it proves the intent reaches the linked screen, not how the screen looks. Look at the screens by hand in Claude and ChatGPT too.",
    "",
    header,
    ...outcomes.map((outcome) => row(outcome)),
    "",
    `Overall: ${passed}/${outcomes.length} passed (${((passed / outcomes.length) * 100).toFixed(1)}%).`,
    "",
    "## What to do with a failure",
    "",
    "- Right tool, wrong blocks: improve the `blocks` description or the block descriptions.",
    "- Wrong tool, a neighbouring one chosen: the two descriptions overlap; make each say when to use it and when not to.",
    "- Right tool, no widget: check the tool's `_meta.ui.resourceUri` and that the widget is registered.",
    "- No tool chosen: the prompt may not match any tool's description, or the description is too vague.",
    "",
  ].join("\n");

  writeFileSync(RESULT_FILE, body);
  console.log(`Wrote ${RESULT_FILE}.`);
  console.log(
    `Overall: ${passed}/${outcomes.length} passed (${((passed / outcomes.length) * 100).toFixed(1)}%).`,
  );

  if (minPassRate !== undefined && passed / outcomes.length < minPassRate) {
    console.error(
      "The eval pass rate is below the minimum: fix the descriptions before releasing.",
    );
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
