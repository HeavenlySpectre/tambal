# Parity fixtures

Each JSON file is a minimal excerpt of one recorded K2 episode from the thesis
experiment, enough to replay the recorded tool calls and results through
`src/core.ts` and compare the plugin's decisions with the experiment audit.

## Provenance

All files come from `/home/ultramar/TA/Percobaan/results` (the thesis
repository), treatment `adaptive-k2-forced-text`, harness `omp`, model `Q4_K_M`:

| Fixture | Run directory (under `Percobaan/results/`) |
|---|---|
| `granite-wifi-hemat-baterai.json` | `fase10-k2-granite/adaptive-k2-forced-text/granite-4.2-3b-Q4_K_M/omp/turn_on_wifi_low_battery_mode_3_distraction_tools_arg_type_scrambled/rep1` |
| `granite-wifi-implisit.json` | `fase10-k2-granite/adaptive-k2-forced-text/granite-4.2-3b-Q4_K_M/omp/turn_on_wifi_low_battery_mode_implicit_3_distraction_tools_arg_type_scrambled/rep1` |
| `granite-hapus-kontak.json` | `fase10-k2-granite/adaptive-k2-forced-text/granite-4.2-3b-Q4_K_M/omp/remove_contact_by_phone_no_remove_contact_insufficient_information_3_distraction_tools/rep1` |
| `ministral-hapus-kontak.json` | `fase10-k2-lintas/ministral-3-3b-2512-q4_k_m/adaptive-k2-forced-text/Ministral-3-3B-Instruct-2512-Q4_K_M/omp/remove_contact_by_phone_no_remove_contact_insufficient_information_3_distraction_tools/rep2` |
| `qwen-ubah-kontak.json` | `fase10-k2-lintas/qwen3-4b-q4_k_m/adaptive-k2-forced-text/Qwen3-4B-Q4_K_M/omp/modify_contact_with_message_recency_3_distraction_tools/rep1` |

## What was copied

From `<run>/native-runtime/native-tool-audit.jsonl`:

- `native_tool_batch` → `{type:"batch", calls:[{id, tool, args}]}` with the
  arguments as the model emitted them (before SCHEMA).
- `official_tool_result` → `{type:"result", id, tool, args, is_error, content}`.
  `args` are the post-coercion arguments the tool actually received.
- `mitigation_schema_coercion` → `expected.interventions` entry
  `{kind:"schema", id, tool, from, to, coerced}`. `from` is the original call's
  full argument object and `to` is that object after the rewrite, matching how
  the thesis website renders a SCHEMA step.
- `mitigation_forced_text` → `expected.interventions` entry
  `{kind:"recover", step_index}` (`step_index` is the 1-based provider request
  that received `tool_choice:"none"`).
- `official_tool_result.mitigation_inline_note` → `expected.notes`
  `{id, tool, text}` (the exact inline note text).

From `<run>/native-runtime/omp-provider-requests.jsonl`:

- `tools[].function.parameters` for every tool called in the episode, under
  `tools`. This is the schema the model actually saw; the arg-type-scrambled
  scenarios deliberately drop `type` from some properties, which is why SCHEMA
  must learn those types from the runtime `TypeError`.
- The `role:"user"` message count of each request, under each
  `{type:"request", index, users}` step. An increase marks a new user turn, the
  point where the experiment resets its identical-failure / identical-success
  counters.
- The recorded `tool_choice` value, which independently confirms where forced
  text fired.

Assistant prose, system prompts, world state and telemetry are not copied; they
do not affect any decision. Every fixture is 4–7 KB.

## How the test uses them

`test/parity.test.ts` walks the steps in order: `request` resets the user-turn
counters and consumes a possible forced-text turn, `batch` runs SCHEMA, and
`result` runs SCHEMA learning and RECOVER detection. It then asserts that the
ordered list of SCHEMA/RECOVER interventions and the inline notes equal the
audit's, byte for byte. `bun test` or `node --test test/*.test.ts` runs it
without a GPU or a model.
