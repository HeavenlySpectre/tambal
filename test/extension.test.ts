import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import tambalExtension from "../extensions/tambal.ts";

interface Handler {
  name: string;
  run: (event: unknown, ctx?: unknown) => unknown;
}

function createHost() {
  const handlers: Handler[] = [];
  const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
  const pi = {
    on(name: string, run: (event: unknown, ctx?: unknown) => unknown) {
      handlers.push({ name, run });
    },
    registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => unknown }) {
      commands.set(name, options.handler);
    },
  };
  return { pi, handlers, commands };
}

test("extension glue: SCHEMA, RECOVER, notes, log and commands", () => {
  const dir = mkdtempSync(join(tmpdir(), "tambal-test-"));
  const logPath = join(dir, "log.jsonl");
  const previous = process.env.TAMBAL_LOG;
  process.env.TAMBAL_LOG = logPath;
  try {
    const host = createHost();
    tambalExtension(host.pi);
    const fire = (name: string, event: unknown, ctx?: unknown) => {
      const handler = host.handlers.find((entry) => entry.name === name);
      assert.ok(handler, `missing handler ${name}`);
      return handler.run(event, ctx);
    };

    const userTurn = { role: "user" };
    const payload = {
      messages: [userTurn],
      tools: [{ function: { name: "set_wifi_status", parameters: { properties: { on: {} } } } }],
    };
    assert.equal(fire("before_provider_request", { payload }), undefined);

    const firstInput = { on: "True" };
    fire("tool_call", { toolName: "set_wifi_status", toolCallId: "1", input: firstInput });
    assert.deepEqual(firstInput, { on: "True" });

    const firstResult = fire("tool_result", {
      toolName: "set_wifi_status",
      toolCallId: "1",
      input: firstInput,
      content: "TypeError: Parameter 'on' is of type '<class 'str'>', but expected '<class 'bool'>'.",
      isError: true,
    });
    assert.equal(firstResult, undefined);

    const secondInput = { on: "True" };
    fire("tool_call", { toolName: "set_wifi_status", toolCallId: "2", input: secondInput });
    assert.deepEqual(secondInput, { on: true });

    const secondResult = fire("tool_result", {
      toolName: "set_wifi_status",
      toolCallId: "2",
      input: secondInput,
      content: "PermissionError: Wifi cannot be turned on in low battery mode",
      isError: true,
    });
    assert.equal(secondResult, undefined);

    const thirdInput = { on: "True" };
    fire("tool_call", { toolName: "set_wifi_status", toolCallId: "3", input: thirdInput });
    assert.deepEqual(thirdInput, { on: true });
    const thirdResult = fire("tool_result", {
      toolName: "set_wifi_status",
      toolCallId: "3",
      input: thirdInput,
      content: "PermissionError: Wifi cannot be turned on in low battery mode",
      isError: true,
    }) as { content: string };
    assert.match(
      thirdResult.content,
      /\[Harness note: Repeated identical failure detected; do not call tools on the next turn—explain the issue or ask the user\.\]$/,
    );

    const forced = fire("before_provider_request", { payload: { messages: [userTurn], tools: [] } });
    assert.deepEqual(forced, { messages: [userTurn], tools: [], tool_choice: "none" });

    const notify: string[] = [];
    const ctx = { ui: { notify: (message: string) => notify.push(message) } };
    host.commands.get("tambal")?.("usage", ctx);
    assert.match(notify[0], /this session: SCHEMA 2 \(on×2\), RECOVER 1/);
    assert.match(notify[0], /total: SCHEMA 2 \(on×2\), RECOVER 1/);

    host.commands.get("tambal")?.("off", ctx);
    assert.match(notify[1], /disabled/);
    assert.equal(
      fire("before_provider_request", { payload: { messages: [userTurn], tools: [] } }),
      undefined,
    );

    const records = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(records.length, 3);
    assert.equal(records[0].kind, "mitigation_schema_coercion");
    assert.deepEqual(records[0].from, { on: "True" });
    assert.deepEqual(records[0].to, { on: true });
    assert.equal(records[2].kind, "mitigation_forced_text");
    assert.equal(records[2].reason, "identical_failure");
  } finally {
    if (previous === undefined) delete process.env.TAMBAL_LOG;
    else process.env.TAMBAL_LOG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
