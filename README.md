<div align="center">

# tambal

**Your 3B model sends `on: "True"` to a tool that wants a boolean. tambal fixes the argument before the tool runs, and stops the loop when the model keeps repeating itself.**

[![License: MIT](https://img.shields.io/badge/license-MIT-111111?style=flat-square)](LICENSE)
[![OMP](https://img.shields.io/badge/OMP-%E2%89%A518.12.3-111111?style=flat-square)](#supported-harnesses)
[![Pi](https://img.shields.io/badge/Pi-%E2%89%A51.9.1-111111?style=flat-square)](#supported-harnesses)

[Install](#install) · [Commands](#commands) · [How it works](#how-it-works) · [Numbers](#numbers) · [Parity](#parity-with-the-experiment) · [Thesis](https://soc01.tailb755ae.ts.net/)

</div>

---

## Before / after

Granite 4.2 3B Q4_K_M, ToolSandbox, the same recorded scenario
(`turn_on_wifi_low_battery_mode_3_distraction_tools_arg_type_scrambled`).
The tool schema was scrambled, so the argument arrived as a string.

<table>
<tr>
<th width="50%">Without tambal</th>
<th width="50%">With tambal</th>
</tr>
<tr>
<td valign="top">

```text
set_wifi_status(on="True")
→ TypeError: Parameter 'on' is of type
  '<class 'str'>', but expected '<class 'bool'>'.

set_wifi_status(on="True")
→ TypeError: ...

… 15 identical calls, 15 identical TypeErrors …
→ budget_exhausted
```

</td>
<td valign="top">

```text
set_wifi_status(on="True")
→ TypeError: Parameter 'on' is of type
  '<class 'str'>', but expected '<class 'bool'>'.

[SCHEMA learns on: boolean from the error]
set_wifi_status(on=True)
→ PermissionError: Wifi cannot be turned on
  in low battery mode

… the model reads the state, disables low battery
mode, turns Wi-Fi on …
→ wifi = True
```

</td>
</tr>
</table>

That second lane also hit a repeated failure, so RECOVER gave the model one
tool-free turn and the warning inline. Four SCHEMA rewrites and one RECOVER
later, the task finished. Without tambal, the same model never left the loop.

## Install

**OMP** (18.12.3 or newer):

```bash
omp plugin marketplace add HeavenlySpectre/tambal
omp plugin install tambal@tambal
```

**Pi** (1.9.1 or newer):

```bash
pi install git:github.com/HeavenlySpectre/tambal
```

Both load one TypeScript extension; there is no proxy and no provider change.
Restart the session after installing. Try `/tambal` to confirm it is loaded.

From a local checkout instead:

```bash
omp plugin marketplace add ./tambal && omp plugin install tambal@tambal
pi install ./tambal
```

## Commands

| Command | What it prints |
|---|---|
| `/tambal` | Version, on/off, SCHEMA and RECOVER counts for this session, log path |
| `/tambal usage` | SCHEMA count with the argument names it fixed, RECOVER count; this session and the total read from the JSONL log |
| `/tambal on` / `/tambal off` | Enable or disable both mechanisms for this session |

No unsolicited notifications. Every intervention goes to
`~/.tambal/log.jsonl` (override with `TAMBAL_LOG`), one JSON object per line,
with the same fields as the experiment audit:

```json
{"kind":"mitigation_schema_coercion","tool":"set_wifi_status","from":{"on":"True"},"to":{"on":true}}
{"kind":"mitigation_forced_text","tool":"set_wifi_status","args":{"on":true},"reason":"identical_failure"}
```

## How it works

tambal is the K2 treatment (`adaptive-k2-forced-text`) from the thesis,
repackaged as a plugin. The decision logic lives in `src/core.ts`, with no
runtime dependencies; the extension is glue around `tool_call`, `tool_result`
and `before_provider_request`.

### SCHEMA: fix the type before execution

On every tool call, for each argument whose schema type is `boolean`, `integer`
or `number`:

| Value | Expected | Becomes |
|---|---|---|
| `"True"` / `"false"` | boolean | `true` / `false` |
| `0` / `1` | boolean | `false` / `true` |
| `"42"`, `" 42 "`, `"-3"` | integer | `42`, `42`, `-3` |
| `"2.5"`, `"1e3"` | number | `2.5`, `1000` |
| `"1.0"` | integer | *unchanged* (not an integer string) |
| `<timestamp_value>` | any | *unchanged* (placeholder) |
| `"yes"`, `""`, `"abc"` | any | *unchanged* (ambiguous) |

`Union`/`Optional` types are read too: `Union[float, NotGiven]` and
`anyOf: [number, null]` mean `number`. If the tool schema has no type for a
parameter, SCHEMA learns it from the runtime error text
(`Parameter 'on' is of type '<class 'str'>', but expected '<class 'bool'>'`)
and applies it to the next call. That is how the scrambled-schema case above
recovers: the first call is allowed to fail, the second one is fixed.

> **Where SCHEMA matters most.** OMP 18.12.3 and 19.4.11 already coerce
> arguments that disagree with a *correctly typed* tool schema before any
> extension sees the call, so on those tools the static table above rarely has
> work to do. SCHEMA earns its keep when the schema is missing or wrong and the
> real type only shows up in the runtime error, which is the case the thesis
> measured (`arg_type_scrambled`). RECOVER does not depend on schemas at all.

### RECOVER: force one tool-free turn

Two triggers, both counted inside one user turn:

- **2 identical failures**: the same tool with the same arguments fails twice.
  The second result gets this inline note
  (`<content>\n[Harness note: …]`), and the next provider request is sent with
  `tool_choice: "none"`.
- **3 identical successes**: three consecutive calls with the same tool,
  arguments and result. The third result gets the note, and the next request is
  tool-free.

The flag is consumed by exactly one request and cleared at the start of the
next user message, matching the experiment. Both notes are the experiment's
exact strings:

```text
Repeated identical failure detected; do not call tools on the next turn—explain the issue or ask the user.
Repeated identical calls returned the same result; synthesize your answer or ask the user.
```

There is an internal cap of 8 SCHEMA actions per episode, also from the
experiment. The plugin never blocks a tool and never rewrites a value it cannot
convert without guessing.

## Numbers

These come from the ToolSandbox runs in the thesis: 872 episodes for Granite,
1,348 for each of the other two models, OMP, `Q4_K_M`, same scenarios and
budget for both lanes.

| Model | Errors per episode, no plugin | Errors per episode, tambal | Change |
|---|---:|---:|---:|
| Granite 4.2 3B · Q4_K_M | 0.791 | 0.541 | **−31.6%** |
| Ministral 3 3B · Q4_K_M | 0.955 | 0.866 | −9.3% |
| Qwen3 4B · Q4_K_M | 0.366 | 0.367 | neutral (+0.3%) |

The same runs moved task success from 48.5% to 49.5% (Granite), 47.3% to 49.6%
(Ministral), and 39.4% to 38.9% (Qwen3). Fewer tool errors do not automatically
mean more finished tasks, which is why the plugin's claim is about the mechanism
and not a promise for your workload.

Read this as what it is: three small quantized models on one benchmark. The
effect differs per model, the TypeErrors above come from the scrambled-schema
validation set rather than from quantization itself, and the plugin has **not**
been measured on coding tools or on other benchmarks. On coding tools it runs
(SCHEMA applies to every tool), but its benefit there is unmeasured.

## Parity with the experiment

The repository ships an automated replay of the five demo episodes from the
thesis. `test/fixtures/` contains the recorded tool calls, results, schemas and
user-turn boundaries; `test/parity.test.ts` replays them through `src/core.ts`
and asserts that the SCHEMA rewrites (tool, from, to), the forced-text request
positions and the inline note text equal the experiment audit exactly.

```bash
npm test
# or, with Node 22.6+:
node --test test/*.test.ts
```

No GPU, no model, no network.

## Supported harnesses

| Harness | Status | Tested |
|---|---|---|
| OMP | ✓ | 18.12.3, 19.4.11 |
| Pi (`@earendil-works/pi-coding-agent`) | ✓ | 1.9.1 |
| Claude Code | belum dirilis | — |
| Codex | belum dirilis | — |
| Antigravity | belum dirilis | — |
| Cursor | belum dirilis | — |
| OpenCode | belum dirilis | — |

The extension uses only the shared hook surface (`tool_call`, `tool_result`,
`before_provider_request`, `registerCommand`), so other harnesses with the same
hooks should be straightforward. They are listed as unreleased until they are
actually tested.

## Bahasa Indonesia

**tambal** adalah plugin OMP/Pi yang membawa skema mitigasi adaptif K2 dari
Tugas Akhir: **SCHEMA** membetulkan tipe argumen *tool* sebelum dijalankan, dan
**RECOVER** memaksa satu giliran tanpa *tool* setelah dua kegagalan identik atau
tiga panggilan sukses identik. Perilakunya sama dengan perlakuan
`adaptive-k2-forced-text` pada eksperimen, dan kesamaan itu diuji otomatis
lewat lima episode demo.

Angka di atas hanya berlaku untuk ToolSandbox dengan tiga model Q4_K_M
tersebut; manfaatnya berbeda per model dan belum diukur pada *tool* coding.

## Citation

```bibtex
@misc{faza2026tambal,
  title        = {tambal: Adaptive Harness Mitigation for Quantized Small-Model Tool Use},
  author       = {Faza, Kevin Anugerah},
  year         = {2026},
  howpublished = {\url{https://github.com/HeavenlySpectre/tambal}},
  note         = {Plugin for OMP and Pi; implementation of the K2 treatment from the thesis
                  "Mitigasi Harness Adaptif terhadap Degradasi Tool-Use Reliability akibat
                  Kuantisasi pada Small Language Model Agents", Institut Teknologi Sepuluh Nopember}
}
```

Thesis site: [soc01.tailb755ae.ts.net](https://soc01.tailb755ae.ts.net/)

## License

MIT © 2026 Kevin Anugerah Faza. See [LICENSE](LICENSE).
