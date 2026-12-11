/**
 * tambal — K2 adaptive mitigation (SCHEMA + RECOVER) as an OMP/Pi extension.
 *
 * Behaviour is ported 1:1 from the experiment harness treatment
 * `adaptive-k2-forced-text`; see src/core.ts. No proxy, no provider changes.
 */

import { randomUUID } from "node:crypto";
import {
  appendNoteToContent,
  TambalCore,
  VERSION,
  type JsonObject,
  type ToolCall,
} from "../src/core.ts";
import {
  appendLog,
  FORCED_TEXT_KIND,
  readLog,
  resolveLogPath,
  SCHEMA_KIND,
  summarize,
} from "../src/log.ts";

interface ToolCallEvent {
  toolName?: string;
  toolCallId?: string;
  input?: JsonObject;
}

interface ToolResultEvent {
  toolName?: string;
  toolCallId?: string;
  input?: JsonObject;
  content?: unknown;
  isError?: boolean;
}

interface ProviderRequestEvent {
  payload?: JsonObject;
}

interface ExtensionUi {
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
}

interface ExtensionContext {
  ui?: ExtensionUi;
  sessionManager?: { getSessionFile?: () => string | null };
}

interface ExtensionApi {
  on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => void;
  registerCommand: (
    name: string,
    options: {
      description?: string;
      handler: (args: string, ctx: ExtensionContext) => unknown;
    },
  ) => void;
}

function payloadOf(event: unknown): JsonObject | null {
  const payload = (event as ProviderRequestEvent | undefined)?.payload;
  return payload && typeof payload === "object" ? (payload as JsonObject) : null;
}

function formatFixedArgs(fixedArgs: Record<string, number>): string {
  const entries = Object.entries(fixedArgs).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (entries.length === 0) return "none";
  return entries.map(([name, count]) => `${name}×${count}`).join(", ");
}

export default function tambalExtension(pi: ExtensionApi): void {
  const core = new TambalCore();
  const sessionId = randomUUID();
  const logPath = resolveLogPath();
  let sessionSchema = 0;
  let sessionRecover = 0;

  pi.on("session_start", () => {
    core.resetEpisode();
    sessionSchema = 0;
    sessionRecover = 0;
  });

  pi.on("before_provider_request", (raw) => {
    const payload = payloadOf(raw);
    if (!payload) return;
    // A new user message starts a new turn in the experiment harness: counters reset,
    // and an armed forced-text turn from the previous user turn is dropped.
    core.observeUserMessages(payload);
    core.observeProviderPayload(payload);
    const result = core.beforeProviderRequest(payload);
    if (result.forced) {
      sessionRecover += 1;
      appendLog(
        {
          session: sessionId,
          kind: FORCED_TEXT_KIND,
          tool: result.forced.tool,
          args: result.forced.args,
          reason: result.forced.reason,
        },
        logPath,
      );
      return result.payload;
    }
    return undefined;
  });

  pi.on("tool_call", (raw) => {
    const event = raw as ToolCallEvent;
    const tool = typeof event.toolName === "string" ? event.toolName : "";
    const input = event.input && typeof event.input === "object" ? event.input : {};
    const call: ToolCall = { id: event.toolCallId ?? "", tool, args: input as JsonObject };
    const applied = core.reserveBatch([call]);
    for (const coercion of applied) {
      sessionSchema += 1;
      appendLog(
        {
          session: sessionId,
          kind: SCHEMA_KIND,
          tool: coercion.tool,
          from: coercion.from,
          to: coercion.to,
          fixed: Object.keys(coercion.coerced),
          sources: coercion.sources,
        },
        logPath,
      );
    }
    // OMP applies a revision returned here; Pi applies the in-place mutation above.
    return applied.length > 0 ? { input: call.args } : undefined;
  });

  pi.on("tool_result", (raw) => {
    const event = raw as ToolResultEvent;
    const tool = typeof event.toolName === "string" ? event.toolName : "";
    const input = event.input && typeof event.input === "object" ? event.input : {};
    const decision = core.observeResult({
      id: event.toolCallId ?? "",
      tool,
      args: input as JsonObject,
      content: event.content,
      isError: Boolean(event.isError),
    });
    if (!decision.note) return undefined;
    return { content: appendNoteToContent(event.content, decision.note) };
  });

  pi.registerCommand("tambal", {
    description: "tambal status, usage, on/off",
    handler: (args, ctx) => {
      const sub = (args ?? "").trim().toLowerCase();
      const stats = core.stats();
      let message: string;
      if (sub === "on" || sub === "off") {
        core.setEnabled(sub === "on");
        message = `tambal ${VERSION} — ${sub === "on" ? "enabled" : "disabled"} for this session`;
      } else if (sub === "usage") {
        const totals = summarize(readLog(logPath));
        message =
          `tambal usage — this session: SCHEMA ${sessionSchema} (${formatFixedArgs(stats.fixedArgs)}), RECOVER ${sessionRecover}\n` +
          `total: SCHEMA ${totals.schema} (${formatFixedArgs(totals.fixedArgs)}), RECOVER ${totals.recover}\n` +
          `log ${logPath}`;
      } else if (sub !== "" && sub !== "status") {
        message = "usage: /tambal [status|usage|on|off]";
      } else {
        message =
          `tambal ${VERSION} — ${core.isEnabled() ? "enabled" : "disabled"}\n` +
          `SCHEMA ${sessionSchema} · RECOVER ${sessionRecover}\n` +
          `log ${logPath}`;
      }
      ctx.ui?.notify?.(message, "info");
      return message;
    },
  });
}
