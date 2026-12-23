// The step-18 eval runner: does the model choose the right tool?
//
// Tests prove the code does what it says. An eval proves the model chooses the
// right tool from our descriptions, which a code change can break silently (a
// reworded description, an overlapping tool). It runs in two parts:
//
//   Part 1, choice only: read the tool definitions from the staging server's
//   tools/list, send each of the 30 prompts to the Claude API with those
//   definitions, and check which tool and arguments the model chooses. Nothing
//   executes, so write tools are safe to include.
//
//   Part 2, connector: send the read-only prompts again with the staging server
//   attached through the MCP connector, so the tools really run against the
//   database. Only read-only prompts are allowed here; a write tool is refused
//   before the request is sent. The Messages API returns no MCP Apps UI, so
//   widgets are checked in the manual pass (evals/results-manual.md).
//
// Usage (from the step folder):
//   npm run evals                 both parts, writes evals/results-automated.md
//   npm run evals -- --dry-run    validate the eval file, send nothing
//   npm run evals -- --part=choice
//   npm run evals -- --part=connector
//   npm run evals -- --min-pass-rate=0.85
//                                 exit 1 when the overall pass rate is below the
//                                 minimum, so CI can block a release on it
//
// Needs in .dev.vars (see .dev.vars.example): MCP_URL, MCP_ACCESS_TOKEN and
// ANTHROPIC_API_KEY. A run costs a little (one short request per prompt).

import { readFileSync, writeFileSync } from "node:fs";

const EVAL_FILE = "evals/tool-choice.json";
const RESULT_FILE = "evals/results-automated.md";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2026-10-21";
// The MCP connector is a beta, and this header turns on its current version.
const MCP_BETA = "mcp-client-2026-11-21";
const MCP_PROTOCOL_VERSION = "2026-07-28";
const MAX_TOKENS = 1024;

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
};

type ToolCall = { name: string; input: Record<string, unknown> };

type Outcome = {
  prompt: EvalPrompt;
  chosen?: ToolCall;
  toolOk: boolean;
  argsOk: boolean;
  error?: string;
};

function loadEvalSet(): EvalSet {
  const parsed = JSON.parse(readFileSync(EVAL_FILE, "utf8")) as EvalSet;
  if (!Array.isArray(parsed.prompts) || parsed.prompts.length !== 30) {
    throw new Error(
      `${EVAL_FILE} must have exactly 30 prompts (found ${parsed.prompts?.length ?? 0}).`,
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

/** An env value, or a helpful error naming the file it belongs in. */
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

/** The staging server's tool list, read over MCP (never hard-coded here). */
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
            name: "step-18-evals",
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
      `tools/list failed (${response.status}). Is MCP_URL the staging /mcp URL and MCP_ACCESS_TOKEN a valid token?\n${body.slice(0, 500)}`,
    );
  }

  const message = parseMcpBody(
    body,
    response.headers.get("content-type"),
  ) as { result?: { tools?: McpTool[] }; error?: { message?: string } };
  if (message.error) throw new Error(`tools/list error: ${message.error.message}`);
  return message.result?.tools ?? [];
}

async function askClaude(
  body: Record<string, unknown>,
  apiKey: string,
  beta?: string,
): Promise<unknown[]> {
  const response = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
      ...(beta === undefined ? {} : { "anthropic-beta": beta }),
    },
    body: JSON.stringify(body),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Claude API error (${response.status}): ${text.slice(0, 500)}`);
  }
  const message = JSON.parse(text) as { content?: unknown[] };
  return message.content ?? [];
}

/** The tool calls in a response: tool_use blocks, or mcp_tool_use for the connector. */
function toolCalls(content: unknown[], type: "tool_use" | "mcp_tool_use"): ToolCall[] {
  return content.flatMap((block) => {
    const record = block as { type?: string; name?: string; input?: unknown };
    if (record.type !== type || typeof record.name !== "string") return [];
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
 * contains it. So an eval can name only the arguments that matter.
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

function judge(prompt: EvalPrompt, chosen: ToolCall | undefined): Outcome {
  const toolOk = chosen?.name === prompt.expected.tool;
  const argsOk =
    toolOk &&
    (prompt.expected.args === undefined ||
      matches(chosen?.input ?? {}, prompt.expected.args));
  return { prompt, chosen, toolOk, argsOk };
}

function describeArgs(args: Record<string, unknown> | undefined): string {
  if (args === undefined) return "–";
  const json = JSON.stringify(args);
  return json.length > 80 ? `${json.slice(0, 77)}...` : json;
}

function row(outcome: Outcome): string {
  const { prompt, chosen, toolOk, argsOk } = outcome;
  const result = outcome.error
    ? `error: ${outcome.error}`
    : toolOk && argsOk
      ? "pass"
      : "fail";
  return `| ${prompt.id} | ${prompt.persona} | ${prompt.prompt.replaceAll("|", "\\|").replaceAll("\n", " ")} | ${prompt.expected.tool} | ${chosen?.name ?? "–"} | ${describeArgs(chosen?.input)} | ${prompt.expected.widget ?? "–"} | ${result} |`;
}

async function runChoice(
  evalSet: EvalSet,
  tools: McpTool[],
  apiKey: string,
  model: string,
): Promise<Outcome[]> {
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
    outcomes.push(judge(prompt, toolCalls(content, "tool_use")[0]));
    process.stdout.write(".");
  }
  console.log("");
  return outcomes;
}

async function runConnector(
  evalSet: EvalSet,
  apiKey: string,
  model: string,
  mcpUrl: string,
  mcpToken: string,
): Promise<Outcome[]> {
  const readOnly = evalSet.prompts.filter((prompt) => prompt.read_only === true);
  const outcomes: Outcome[] = [];

  for (const prompt of readOnly) {
    const content = await askClaude(
      {
        model,
        max_tokens: MAX_TOKENS,
        mcp_servers: [
          {
            type: "url",
            url: mcpUrl,
            name: "stockroom",
            authorization_token: mcpToken,
          },
        ],
        tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom" }],
        messages: [{ role: "user", content: prompt.prompt }],
      },
      apiKey,
      MCP_BETA,
    );
    outcomes.push(judge(prompt, toolCalls(content, "mcp_tool_use")[0]));
    process.stdout.write(".");
  }
  console.log("");
  return outcomes;
}

function table(title: string, outcomes: Outcome[]): string {
  const header = `| ID | Persona | Prompt | Expected tool | Chosen tool | Chosen args | Expected widget | Result |\n| --- | --- | --- | --- | --- | --- | --- | --- |`;
  return `### ${title}\n\n${header}\n${outcomes.map((outcome) => row(outcome)).join("\n")}\n`;
}

function countPasses(outcomes: Outcome[]): number {
  return outcomes.filter((outcome) => outcome.toolOk && outcome.argsOk).length;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const part = args.find((arg) => arg.startsWith("--part="))?.slice("--part=".length);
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
        `  ${prompt.id.padEnd(6)} ${prompt.read_only ? "read " : "write"}  ${prompt.expected.tool.padEnd(26)} ${prompt.prompt.replaceAll("\n", " ").slice(0, 60)}`,
      );
    }
    console.log("\nDry run: nothing was sent.");
    return;
  }

  const model = process.env.ANTHROPIC_MODEL ?? evalSet.model;
  const apiKey = required("ANTHROPIC_API_KEY");
  const sections: string[] = [];
  // Totals across the parts that ran, for --min-pass-rate.
  let passed = 0;
  let total = 0;

  if (part === undefined || part === "choice") {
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

    console.log("Part 1: choice only (nothing executes)...");
    const choice = await runChoice(evalSet, tools, apiKey, model);
    sections.push(
      table(`Part 1: tool choice, all ${choice.length} prompts (${model})`, choice),
    );
    passed += countPasses(choice);
    total += choice.length;
    console.log(`Part 1: ${countPasses(choice)}/${choice.length} chose the expected tool and arguments.`);
  }

  if (part === undefined || part === "connector") {
    const mcpUrl = required("MCP_URL");
    const mcpToken = required("MCP_ACCESS_TOKEN");
    console.log("Part 2: read-only prompts through the MCP connector...");
    const connector = await runConnector(
      evalSet,
      apiKey,
      model,
      mcpUrl,
      mcpToken,
    );
    sections.push(
      table(
        `Part 2: read-only prompts through the MCP connector (${model})`,
        connector,
      ),
    );
    passed += countPasses(connector);
    total += connector.length;
    console.log(`Part 2: ${countPasses(connector)}/${connector.length} chose the expected tool and arguments.`);
  }

  const stamp = new Date().toISOString();
  const body = [
    "# Automated eval results",
    "",
    `Run ${stamp} against the staging server. Model: \`${model}\`.`,
    "",
    "Widgets are not returned by the Messages API, so they are checked in the manual pass (`evals/results-manual.md`).",
    "",
    ...sections,
    "## What to do with a failure",
    "",
    "- Same tool, wrong arguments: improve that tool's argument descriptions.",
    "- Wrong tool, a neighbouring one chosen: the two descriptions overlap; make each say when to use it and when not to.",
    "- No tool chosen: the prompt may not match any tool's description, or the description is too vague.",
    "",
  ].join("\n");
  writeFileSync(RESULT_FILE, body);
  console.log(`\nWrote ${RESULT_FILE}.`);

  if (minPassRate !== undefined) {
    const rate = total === 0 ? 1 : passed / total;
    console.log(
      `Overall: ${passed}/${total} passed (${(rate * 100).toFixed(1)}%); the minimum is ${(minPassRate * 100).toFixed(0)}%.`,
    );
    if (rate < minPassRate) {
      console.error(
        "The eval pass rate is below the minimum: the release is blocked.",
      );
      process.exitCode = 1;
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
