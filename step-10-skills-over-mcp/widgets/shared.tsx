import {
  useApp,
  useHostStyles,
  type App,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps/react-with-deps";
import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import "./shared.css";

// A tool result as the widget sees it. Both the host's tool-result
// notification and app.callServerTool() return this shape.
export type WidgetToolResult = {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError: boolean;
};

export type WidgetHandlers = {
  onToolInput?: (args: Record<string, unknown> | undefined) => void;
  onToolResult?: (result: WidgetToolResult) => void;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Hosts and SDK versions differ in the exact CallToolResult type they hand to
// a widget, so read the two fields we use defensively.
export function normalizeToolResult(value: unknown): WidgetToolResult {
  const record = isRecord(value) ? value : {};
  const content: Array<{ type: string; text?: string }> = [];
  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      if (!isRecord(block)) continue;
      content.push({
        type: typeof block.type === "string" ? block.type : "",
        text: typeof block.text === "string" ? block.text : undefined,
      });
    }
  }
  return {
    content,
    structuredContent: record.structuredContent,
    isError: record.isError === true,
  };
}

export type WidgetConnection = {
  app: App | null;
  isConnected: boolean;
  error: Error | null;
  hostContext: McpUiHostContext | undefined;
};

/**
 * Connects a widget to its host with the standard ext-apps React hook and
 * applies the host's theme, CSS variables and fonts.
 *
 * The handlers live in a ref because useApp only runs onAppCreated once, on
 * mount, while React re-renders new handler functions on each render.
 */
export function useWidget(appName: string, handlers: WidgetHandlers): WidgetConnection {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(undefined);

  const { app, isConnected, error } = useApp({
    appInfo: { name: appName, version: "1.0.0" },
    capabilities: {},
    onAppCreated: (created) => {
      created.ontoolinput = (params) => {
        handlersRef.current.onToolInput?.(params.arguments);
      };
      created.ontoolresult = (params) => {
        handlersRef.current.onToolResult?.(normalizeToolResult(params));
      };
      created.onhostcontextchanged = (context) => {
        setHostContext((previous) => ({
          ...(previous ?? created.getHostContext()),
          ...context,
        }));
      };
    },
  });

  // Applies the host's --color-* variables, data-theme / color-scheme and
  // fonts now and whenever the host changes them.
  useHostStyles(app, app?.getHostContext());

  return {
    app,
    isConnected,
    error,
    hostContext: hostContext ?? app?.getHostContext(),
  };
}

export function resultText(result: WidgetToolResult): string {
  return result.content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n")
    .trim();
}

export function errorText(result: WidgetToolResult, fallback: string): string {
  return resultText(result) || fallback;
}

// Untrusted data is only ever shown as React text. These helpers turn values
// into readable strings without interpreting any of them as HTML.
export function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "string") return value.trim() === "" ? "—" : value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

const amountFormatter = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatAmount(value: unknown): string {
  const number = typeof value === "number" ? value : Number(value);
  if (
    value === null ||
    value === undefined ||
    value === "" ||
    !Number.isFinite(number)
  ) {
    return formatCell(value);
  }
  return amountFormatter.format(number);
}

// Keep widgets clear of host notches and overlays when the host reports safe
// area insets.
export function safeAreaStyle(context: McpUiHostContext | undefined): CSSProperties | undefined {
  const insets = context?.safeAreaInsets;
  if (!insets) return undefined;
  return {
    paddingTop: Math.max(12, insets.top + 12),
    paddingRight: Math.max(12, insets.right + 12),
    paddingBottom: Math.max(12, insets.bottom + 12),
    paddingLeft: Math.max(12, insets.left + 12),
  };
}

export function WidgetShell(props: {
  title: string;
  subtitle?: ReactNode;
  headerRight?: ReactNode;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <main className="widget" style={props.style}>
      <header className="widget-header">
        <div className="widget-heading">
          <h1 className="widget-title">{props.title}</h1>
          {props.subtitle ? <p className="widget-subtitle">{props.subtitle}</p> : null}
        </div>
        {props.headerRight}
      </header>
      {props.children}
    </main>
  );
}

export function Notice(props: {
  kind?: "info" | "error" | "empty" | "success";
  children: ReactNode;
}) {
  const kind = props.kind ?? "info";
  return (
    <div className={`notice notice-${kind}`} role={kind === "error" ? "alert" : "status"}>
      {props.children}
    </div>
  );
}
