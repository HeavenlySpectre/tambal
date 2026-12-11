/**
 * JSONL intervention log, shaped like the experiment's audit records:
 *
 *   {"kind":"mitigation_schema_coercion","tool":"set_wifi_status","from":{"on":"True"},"to":{"on":true}, ...}
 *   {"kind":"mitigation_forced_text","tool":"set_wifi_status","args":{"on":true},"reason":"identical_failure", ...}
 *
 * Default path: $TAMBAL_LOG or ~/.tambal/log.jsonl.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const SCHEMA_KIND = "mitigation_schema_coercion";
export const FORCED_TEXT_KIND = "mitigation_forced_text";

export interface LogRecord {
  ts?: string;
  session?: string;
  version?: string;
  kind: string;
  tool?: string;
  from?: Record<string, unknown>;
  to?: Record<string, unknown>;
  args?: Record<string, unknown>;
  reason?: string;
  /** Parameter names rewritten by this SCHEMA intervention. */
  fixed?: string[];
  [key: string]: unknown;
}

export interface UsageSummary {
  schema: number;
  recover: number;
  /** Parameter name → times SCHEMA rewrote it. */
  fixedArgs: Record<string, number>;
}

export function resolveLogPath(env: Record<string, string | undefined> = process.env): string {
  const override = env.TAMBAL_LOG;
  if (override && override.trim()) return override;
  return join(homedir(), ".tambal", "log.jsonl");
}

export function appendLog(record: LogRecord, path: string = resolveLogPath()): void {
  const payload: LogRecord = {
    ts: new Date().toISOString(),
    version: record.version ?? "0.1.0",
    ...record,
  };
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(payload)}\n`);
  } catch {
    // Logging must never break a tool call.
  }
}

export function readLog(path: string = resolveLogPath()): LogRecord[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const records: LogRecord[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as LogRecord;
      if (parsed && typeof parsed === "object" && typeof parsed.kind === "string") {
        records.push(parsed);
      }
    } catch {
      // Ignore a torn or foreign line.
    }
  }
  return records;
}

export function summarize(records: LogRecord[]): UsageSummary {
  const summary: UsageSummary = { schema: 0, recover: 0, fixedArgs: {} };
  for (const record of records) {
    if (record.kind === SCHEMA_KIND) {
      summary.schema += 1;
      const fixed = Array.isArray(record.fixed) ? record.fixed : Object.keys(record.to ?? {});
      for (const param of fixed) {
        summary.fixedArgs[param] = (summary.fixedArgs[param] ?? 0) + 1;
      }
    } else if (record.kind === FORCED_TEXT_KIND) {
      summary.recover += 1;
    }
  }
  return summary;
}
