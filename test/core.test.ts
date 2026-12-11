import test from "node:test";
import assert from "node:assert/strict";

import {
  appendNoteToContent,
  coerceScalar,
  FAILURE_NOTE,
  MAX_ACTIONS,
  parseExpectedScalar,
  parseParamTypeError,
  resolveSpecType,
  schemaTypesExtended,
  SUCCESS_NOTE,
  TambalCore,
  type JsonObject,
} from "../src/core.ts";

test("schema types: plain, optional, union and ambiguous", () => {
  assert.equal(resolveSpecType({ type: "boolean" }), "boolean");
  assert.equal(resolveSpecType({ type: ["number", "null"] }), "number");
  assert.equal(resolveSpecType({ type: ["integer", "number"] }), "number");
  assert.equal(resolveSpecType({ anyOf: [{ type: "integer" }, { type: "null" }] }), "integer");
  assert.equal(resolveSpecType({ oneOf: [{ type: "number" }, { type: "integer" }] }), "number");
  assert.equal(resolveSpecType({ type: ["string", "number"] }), null);
  assert.equal(resolveSpecType({ type: "null" }), null);
  assert.equal(resolveSpecType(undefined), null);
});

test("schema types: only top-level properties are published", () => {
  const schema = {
    type: "object",
    properties: {
      on: { type: "boolean" },
      nested: { type: "object", properties: { on: { type: "boolean" } } },
      nothing: { description: "no type" },
    },
  };
  assert.deepEqual(schemaTypesExtended(schema), { on: "boolean", nested: "object" });
});

test("coerce: booleans", () => {
  assert.equal(coerceScalar("True", "boolean"), true);
  assert.equal(coerceScalar(" false ", "boolean"), false);
  assert.equal(coerceScalar(0, "boolean"), false);
  assert.equal(coerceScalar(1, "boolean"), true);
  assert.equal(coerceScalar(true, "boolean"), undefined);
  assert.equal(coerceScalar(2, "boolean"), undefined);
  assert.equal(coerceScalar("yes", "boolean"), undefined);
});

test("coerce: integers and numbers from strings only", () => {
  assert.equal(coerceScalar("10", "integer"), 10);
  assert.equal(coerceScalar("-3", "integer"), -3);
  assert.equal(coerceScalar(" 42 ", "integer"), 42);
  assert.equal(coerceScalar("1_0", "integer"), 10);
  assert.equal(coerceScalar("1.0", "integer"), undefined);
  assert.equal(coerceScalar("", "integer"), undefined);
  assert.equal(coerceScalar(3, "integer"), undefined);
  assert.equal(coerceScalar(2.5, "integer"), undefined);
  assert.equal(coerceScalar("2.5", "number"), 2.5);
  assert.equal(coerceScalar("1e3", "number"), 1000);
  assert.equal(coerceScalar("1_000.5", "number"), 1000.5);
  assert.equal(coerceScalar("Infinity", "number"), undefined);
  assert.equal(coerceScalar(7, "number"), undefined);
  assert.equal(coerceScalar(true, "number"), undefined);
});

test("TypeError parsing: the experiment's two regexes", () => {
  assert.deepEqual(
    parseParamTypeError("TypeError: Parameter 'on' is of type '<class 'str'>', but expected '<class 'bool'>'."),
    { param: "on", expected: "boolean" },
  );
  assert.deepEqual(parseParamTypeError("ValueError: parameter 'count' should be int"), null);
  assert.deepEqual(parseParamTypeError("argument 'limit' expected 'int'"), {
    param: "limit",
    expected: "integer",
  });
  assert.equal(parseExpectedScalar("Optional[float]"), "number");
  assert.equal(parseExpectedScalar("typing.Union[int, NoneType]"), "integer");
  assert.equal(parseExpectedScalar("Union[str, int]"), null);
  assert.equal(parseExpectedScalar("NotGiven"), null);
});

test("SCHEMA learns a type from a runtime TypeError", () => {
  const core = new TambalCore();
  core.setToolSchemas({ set_wifi_status: { properties: { on: { description: "no type" } } } });
  const first = { id: "1", tool: "set_wifi_status", args: { on: "True" } as JsonObject };
  assert.deepEqual(core.reserveBatch([first]), []);
  core.observeResult({
    id: "1",
    tool: "set_wifi_status",
    args: { on: "True" },
    content: "TypeError: Parameter 'on' is of type '<class 'str'>', but expected '<class 'bool'>'.",
    isError: true,
  });
  const second = { id: "2", tool: "set_wifi_status", args: { on: "True" } as JsonObject };
  const applied = core.reserveBatch([second]);
  assert.equal(applied.length, 1);
  assert.deepEqual(applied[0].coerced, { on: true });
  assert.deepEqual(applied[0].from, { on: "True" });
  assert.deepEqual(applied[0].to, { on: true });
  assert.deepEqual(applied[0].sources, { on: "reactive" });
});

test("SCHEMA: published schema wins, unknown tools and placeholders are untouched", () => {
  const core = new TambalCore();
  core.setToolSchemas({
    set_wifi_status: { properties: { on: { type: "boolean" } } },
    guess: { properties: { on: { type: "string" } } },
  });
  const call = { id: "1", tool: "set_wifi_status", args: { on: "TRUE", other: "10" } as JsonObject };
  const applied = core.reserveBatch([call]);
  assert.deepEqual(applied[0].coerced, { on: true });
  assert.deepEqual(call.args, { on: true, other: "10" });

  const unknown = { id: "2", tool: "unknown_tool", args: { on: "True" } as JsonObject };
  assert.deepEqual(core.reserveBatch([unknown]), []);

  const stringTyped = { id: "3", tool: "guess", args: { on: "True" } as JsonObject };
  assert.deepEqual(core.reserveBatch([stringTyped]), []);

  const placeholder = { id: "4", tool: "set_wifi_status", args: { on: "<timestamp_value>" } as JsonObject };
  assert.deepEqual(core.reserveBatch([placeholder]), []);

  const empty = { id: "5", tool: "set_wifi_status", args: {} as JsonObject };
  assert.deepEqual(core.reserveBatch([empty]), []);
});

test("SCHEMA stops at the experiment's action cap", () => {
  const core = new TambalCore();
  core.setToolSchemas({ set_wifi_status: { properties: { on: { type: "boolean" } } } });
  for (let index = 0; index < MAX_ACTIONS + 2; index += 1) {
    const call = { id: String(index), tool: "set_wifi_status", args: { on: "True" } as JsonObject };
    const applied = core.reserveBatch([call]);
    assert.equal(applied.length, index < MAX_ACTIONS ? 1 : 0);
  }
});

test("RECOVER: two identical failures arm one forced-text turn", () => {
  const core = new TambalCore();
  core.observeUserMessages({ messages: [{ role: "user" }] });
  const args = { on: "True" };
  const first = core.observeResult({
    id: "a",
    tool: "set_wifi_status",
    args,
    content: "TypeError: bad",
    isError: true,
  });
  assert.deepEqual(first, { note: null, forced: false });

  const second = core.observeResult({
    id: "b",
    tool: "set_wifi_status",
    args,
    content: "TypeError: bad",
    isError: true,
  });
  assert.deepEqual(second, { note: FAILURE_NOTE, forced: true });

  const request = core.beforeProviderRequest({ messages: [] });
  assert.equal(request.payload.tool_choice, "none");
  assert.deepEqual(request.forced, {
    tool: "set_wifi_status",
    args: { on: "True" },
    reason: "identical_failure",
  });
  const again = core.beforeProviderRequest({ messages: [] });
  assert.equal(again.payload.tool_choice, undefined);
  assert.equal(again.forced, null);
});

test("RECOVER: different arguments or a new user turn do not arm", () => {
  const core = new TambalCore();
  core.observeUserMessages({ messages: [{ role: "user" }] });
  core.observeResult({ id: "a", tool: "set_wifi_status", args: { on: "True" }, content: "x", isError: true });
  core.observeResult({ id: "b", tool: "set_wifi_status", args: { on: "False" }, content: "x", isError: true });
  assert.equal(core.beforeProviderRequest({}).forced, null);

  const nextTurn = { messages: [{ role: "user" }, { role: "user" }] };
  core.observeUserMessages(nextTurn);
  core.observeResult({ id: "c", tool: "set_wifi_status", args: { on: "True" }, content: "x", isError: true });
  core.observeResult({ id: "d", tool: "set_wifi_status", args: { on: "False" }, content: "x", isError: true });
  assert.equal(core.beforeProviderRequest({}).forced, null);
});

test("RECOVER: three identical successful calls with the same result", () => {
  const core = new TambalCore();
  core.observeUserMessages({ messages: [{ role: "user" }] });
  const args = { name: "Budi" };
  assert.deepEqual(
    core.observeResult({ id: "1", tool: "search_contacts", args, content: "Budi", isError: false }),
    { note: null, forced: false },
  );
  assert.deepEqual(
    core.observeResult({ id: "2", tool: "search_contacts", args, content: "Budi", isError: false }),
    { note: null, forced: false },
  );
  assert.deepEqual(
    core.observeResult({ id: "3", tool: "search_contacts", args, content: "Budi", isError: false }),
    { note: SUCCESS_NOTE, forced: true },
  );
  assert.equal(core.beforeProviderRequest({}).payload.tool_choice, "none");
});

test("RECOVER: a different result or an error breaks the success streak", () => {
  const core = new TambalCore();
  core.observeUserMessages({ messages: [{ role: "user" }] });
  const args = { name: "Budi" };
  core.observeResult({ id: "1", tool: "search_contacts", args, content: "Budi", isError: false });
  core.observeResult({ id: "2", tool: "search_contacts", args, content: "Budi", isError: false });
  core.observeResult({ id: "3", tool: "search_contacts", args, content: "Ani", isError: false });
  core.observeResult({ id: "4", tool: "search_contacts", args, content: "Ani", isError: false });
  assert.equal(core.beforeProviderRequest({}).forced, null);

  core.observeResult({ id: "5", tool: "search_contacts", args, content: "Ani", isError: true });
  core.observeResult({ id: "6", tool: "search_contacts", args, content: "Ani", isError: false });
  assert.equal(core.beforeProviderRequest({}).forced, null);
});

test("RECOVER: a new user turn drops an armed flag", () => {
  const core = new TambalCore();
  core.observeUserMessages({ messages: [{ role: "user" }] });
  core.observeResult({ id: "a", tool: "t", args: { x: 1 }, content: "e", isError: true });
  core.observeResult({ id: "b", tool: "t", args: { x: 1 }, content: "e", isError: true });
  core.observeUserMessages({ messages: [{ role: "user" }, { role: "user" }] });
  assert.equal(core.beforeProviderRequest({}).forced, null);
});

test("off disables interventions but keeps learned types", () => {
  const core = new TambalCore();
  core.setEnabled(false);
  core.setToolSchemas({ set_wifi_status: { properties: { on: { type: "boolean" } } } });
  const call = { id: "1", tool: "set_wifi_status", args: { on: "True" } as JsonObject };
  assert.deepEqual(core.reserveBatch([call]), []);
  core.observeResult({ id: "a", tool: "t", args: { x: 1 }, content: "e", isError: true });
  core.observeResult({ id: "b", tool: "t", args: { x: 1 }, content: "e", isError: true });
  assert.equal(core.beforeProviderRequest({}).forced, null);
  core.setEnabled(true);
  assert.equal(core.reserveBatch([call]).length, 1);
});

test("notes are appended the way the harness appends them", () => {
  assert.equal(appendNoteToContent("None", "note"), "None\n[Harness note: note]");
  assert.deepEqual(appendNoteToContent([{ type: "text", text: "None" }], "note"), [
    { type: "text", text: "None\n[Harness note: note]" },
  ]);
});
