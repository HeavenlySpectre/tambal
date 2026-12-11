import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { TambalCore, type JsonObject } from "../src/core.ts";

interface FixtureCall {
  id: string;
  tool: string;
  args: JsonObject;
}

interface FixtureStep {
  type: "request" | "batch" | "result";
  index?: number;
  users?: number;
  tool_choice?: string;
  calls?: FixtureCall[];
  id?: string;
  tool?: string;
  args?: JsonObject;
  is_error?: boolean;
  content?: string;
}

interface ExpectedSchema {
  kind: "schema";
  id: string;
  tool: string;
  from: JsonObject;
  to: JsonObject;
  coerced: JsonObject;
}

interface ExpectedRecover {
  kind: "recover";
  step_index: number;
}

interface Fixture {
  id: string;
  source: string;
  model: string;
  tools: Record<string, unknown>;
  steps: FixtureStep[];
  expected: {
    interventions: Array<ExpectedSchema | ExpectedRecover>;
    notes: Array<{ id: string; tool: string; text: string }>;
  };
}

const FIXTURE_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures");

function loadFixtures(): Fixture[] {
  return readdirSync(FIXTURE_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(FIXTURE_DIR, name), "utf8")) as Fixture);
}

for (const fixture of loadFixtures()) {
  test(`parity: ${fixture.id}`, () => {
    const core = new TambalCore();
    core.setToolSchemas(fixture.tools);
    const interventions: Array<ExpectedSchema | ExpectedRecover> = [];
    const notes: Array<{ id: string; tool: string; text: string }> = [];
    let requestCount = 0;

    for (const step of fixture.steps) {
      if (step.type === "request") {
        assert.equal(step.index, requestCount, `${fixture.id}: request order`);
        requestCount += 1;
        const messages = Array.from({ length: step.users ?? 0 }, () => ({ role: "user" }));
        core.observeUserMessages({ messages });
        const result = core.beforeProviderRequest({ messages, tool_choice: undefined });
        const forced = result.payload.tool_choice === "none";
        assert.equal(
          forced,
          step.tool_choice === "none",
          `${fixture.id}: forced-text at request ${requestCount}`,
        );
        if (forced) interventions.push({ kind: "recover", step_index: requestCount });
      } else if (step.type === "batch") {
        const applied = core.reserveBatch(
          (step.calls ?? []).map((call) => ({ id: call.id, tool: call.tool, args: call.args })),
        );
        for (const coercion of applied) {
          interventions.push({
            kind: "schema",
            id: coercion.id,
            tool: coercion.tool,
            from: coercion.from,
            to: coercion.to,
            coerced: coercion.coerced,
          });
        }
      } else {
        const decision = core.observeResult({
          id: step.id ?? "",
          tool: step.tool ?? "",
          args: step.args ?? {},
          content: step.content ?? "",
          isError: Boolean(step.is_error),
        });
        if (decision.note) {
          notes.push({ id: step.id ?? "", tool: step.tool ?? "", text: decision.note });
        }
      }
    }

    assert.deepEqual(interventions, fixture.expected.interventions, `${fixture.id}: interventions`);
    assert.deepEqual(notes, fixture.expected.notes, `${fixture.id}: inline notes`);
  });
}

test("fixtures cover all five demo episodes", () => {
  assert.equal(loadFixtures().length, 5);
});
