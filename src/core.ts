/**
 * tambal core: the K2 adaptive mitigation (SCHEMA + RECOVER), ported 1:1 from the
 * experiment harness (`harness/mitigation_modules.py` V4SchemaCoercion and
 * `harness/roles.py` v5_forced_text for treatment `adaptive-k2-forced-text`).
 *
 * Pure and runtime-agnostic: no filesystem, no provider, no globals. Both the
 * OMP/Pi extension and the parity tests use this module.
 */

export const VERSION = "0.1.0";

/** Internal action cap of the experiment policy (`max_actions=8` per episode). */
export const MAX_ACTIONS = 8;
/** Forced-text arms on the 2nd identical failure on one user turn. */
export const IDENTICAL_FAILURE_THRESHOLD = 2;
/** Forced-text arms on the 3rd identical successful call with the same result. */
export const IDENTICAL_SUCCESS_THRESHOLD = 3;
/** The experiment truncates runtime error text to 240 chars for SCHEMA learning. */
export const ERROR_TEXT_LIMIT = 240;

export const FAILURE_NOTE =
  "Repeated identical failure detected; do not call tools on the next turn—explain the issue or ask the user.";
export const SUCCESS_NOTE =
  "Repeated identical calls returned the same result; synthesize your answer or ask the user.";
export const NOTE_PREFIX = "\n[Harness note: ";

export type ScalarKind = "boolean" | "integer" | "number" | "string" | "object" | "array";
export type CoercibleKind = "boolean" | "integer" | "number";
export type CoercionSource = "schema" | "reactive";

export type JsonObject = Record<string, unknown>;

export interface ToolCall {
  id: string;
  tool: string;
  args: JsonObject;
}

export interface Coercion {
  id: string;
  tool: string;
  /** Full argument object as the model emitted it (before coercion). */
  from: JsonObject;
  /** Full argument object after coercion (before → merged). */
  to: JsonObject;
  /** Only the parameters that were rewritten. */
  coerced: JsonObject;
  /** Where each rewritten parameter's expected type came from. */
  sources: Record<string, CoercionSource>;
}

export interface ResultInput {
  id: string;
  tool: string;
  args: JsonObject;
  content: unknown;
  isError: boolean;
}

export interface ResultDecision {
  /** Inline note to append to this tool result, or null. */
  note: string | null;
  /** True when this result armed the forced-text turn. */
  forced: boolean;
}

export interface ForcedText {
  /** Tool call whose result triggered the escalation. */
  tool: string;
  args: JsonObject;
  reason: "identical_failure" | "identical_success";
}

const VALID_KINDS: Record<string, true> = {
  boolean: true,
  integer: true,
  number: true,
  string: true,
  object: true,
  array: true,
};

const PLACEHOLDER_RE = /<\s*[A-Za-z_][A-Za-z0-9_\- ]*>/;

/** `Parameter 'x' is of type '...', but expected '...'.` */
const PARAM_TYPE_RES: RegExp[] = [
  /Parameter\s+'([^']+)'\s+is\s+of\s+type\s+'.*?',\s*but\s+expected\s+'(.*)'\.?$/i,
  /(?:parameter|argument|field)\s+'([^']+)'[^.\n]*?\bexpected\s+'?(<class\s+'[^']+'>|[A-Za-z0-9_.\[\], |]+)'?/i,
];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Type of one JSON Schema property, including `Union`/`Optional` (`schemaTypesExtended`). */
export function resolveSpecType(spec: unknown): ScalarKind | null {
  if (!isObject(spec)) return null;
  const declared = spec.type;
  if (typeof declared === "string") {
    return VALID_KINDS[declared] ? (declared as ScalarKind) : null;
  }
  const candidates: string[] = [];
  if (Array.isArray(declared)) {
    for (const item of declared) candidates.push(String(item));
  }
  for (const key of ["anyOf", "oneOf"]) {
    const members = spec[key];
    if (Array.isArray(members)) {
      for (const member of members) {
        const kind = resolveSpecType(member);
        if (kind !== null) candidates.push(kind);
      }
    }
  }
  const kinds = new Set(candidates.filter((kind) => VALID_KINDS[kind]));
  if (kinds.size === 0) return null;
  if ([...kinds].every((kind) => kind === "integer" || kind === "number")) {
    return kinds.has("number") ? "number" : "integer";
  }
  return kinds.size === 1 ? ([...kinds][0] as ScalarKind) : null;
}

/** Top-level parameter types of a tool's JSON Schema. */
export function schemaTypesExtended(schema: unknown): Record<string, ScalarKind> {
  if (!isObject(schema)) return {};
  const properties = schema.properties;
  if (!isObject(properties)) return {};
  const out: Record<string, ScalarKind> = {};
  for (const [name, spec] of Object.entries(properties)) {
    const kind = resolveSpecType(spec);
    if (kind !== null) out[name] = kind;
  }
  return out;
}

function parseIntegerString(text: string): number | null {
  // Python's int() accepts an optional sign, decimal digits and single underscores.
  if (!/^[+-]?\d(?:_?\d)*$/.test(text)) return null;
  const value = Number(text.replace(/_/g, ""));
  return Number.isFinite(value) ? value : null;
}

function parseNumberString(text: string): number | null {
  // Python's float() accepts signs, decimals, exponents, underscores, inf and nan.
  if (!/^[+-]?(?:\d(?:_?\d)*\.?(?:\d(?:_?\d)*)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d+)?$/.test(text)) {
    return null;
  }
  const value = Number(text.replace(/_/g, ""));
  return Number.isFinite(value) ? value : null;
}

/**
 * Safe scalar coercion by JSON Schema type: only conversions whose meaning cannot
 * change. Returns `undefined` when nothing unambiguous applies.
 */
export function coerceScalar(value: unknown, expected: CoercibleKind): unknown {
  if (expected === "boolean") {
    if (typeof value === "boolean") return undefined;
    if (typeof value === "string") {
      const lowered = value.trim().toLowerCase();
      if (lowered === "true" || lowered === "false") return lowered === "true";
      return undefined;
    }
    if (typeof value === "number" && (value === 0 || value === 1)) return value === 1;
    return undefined;
  }
  if (expected === "integer") {
    // Booleans and numbers are already usable integers; only strings are rewritten.
    if (typeof value === "boolean" || typeof value === "number") return undefined;
    if (typeof value === "string") {
      const text = value.trim();
      if (!text) return undefined;
      const parsed = parseIntegerString(text);
      return parsed === null ? undefined : parsed;
    }
    return undefined;
  }
  if (expected === "number") {
    // Numbers (and booleans) already satisfy `number`; only strings are rewritten.
    if (typeof value === "boolean" || typeof value === "number") return undefined;
    if (typeof value === "string") {
      const text = value.trim();
      if (!text) return undefined;
      const parsed = parseNumberString(text);
      return parsed === null ? undefined : parsed;
    }
    return undefined;
  }
  return undefined;
}

export function isPlaceholder(value: unknown): boolean {
  return typeof value === "string" && PLACEHOLDER_RE.test(value);
}

/** Map the expected-type text of a runtime TypeError to a generic JSON scalar type. */
export function parseExpectedScalar(specText: string): CoercibleKind | null {
  let cleaned = specText.replace(/<class\s+'([^']+)'>/g, "$1");
  cleaned = cleaned.replace(/\btyping\./g, "");
  cleaned = cleaned.replace(/\b(?:Optional|Union)\s*\[/g, "").replace(/\]/g, "");
  const parts = cleaned
    .split(/[,|]/)
    .map((part) => part.trim().replace(/^['"]+|['"]+$/g, ""));
  const kinds = new Set<string>();
  for (const part of parts) {
    const low = part.toLowerCase();
    if (!low || ["none", "nonetype", "notgiven", "_notgiven", "null", "any"].includes(low)) {
      continue;
    }
    if (low === "bool" || low === "boolean") kinds.add("boolean");
    else if (low === "int" || low === "integer") kinds.add("integer");
    else if (low === "float" || low === "number") kinds.add("number");
    else if (low === "str" || low === "string") kinds.add("string");
    else return null;
  }
  if (kinds.size === 0) return null;
  if ([...kinds].every((kind) => kind === "integer" || kind === "number")) {
    return kinds.has("number") ? "number" : "integer";
  }
  if (kinds.size === 1) {
    const kind = [...kinds][0];
    return kind === "boolean" || kind === "integer" || kind === "number"
      ? (kind as CoercibleKind)
      : null;
  }
  return null;
}

/** First `(parameter, expected type)` pair in a runtime error message. */
export function parseParamTypeError(text: string): { param: string; expected: CoercibleKind } | null {
  for (const pattern of PARAM_TYPE_RES) {
    const match = pattern.exec(text);
    if (match) {
      const param = match[1].trim();
      const expected = parseExpectedScalar(match[2]);
      return param && expected !== null ? { param, expected } : null;
    }
  }
  return null;
}

/** Deterministic JSON used for identity signatures (sorted keys, no whitespace). */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "number") return Number.isFinite(value as number) ? String(value) : "null";
  if (type === "boolean") return value ? "true" : "false";
  if (type === "string") return JSON.stringify(value);
  if (type === "undefined" || type === "function" || type === "symbol") return "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/** Flatten tool result content (string or content blocks) to plain text. */
export function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (isObject(block) && typeof block.text === "string") parts.push(block.text);
      else if (typeof block === "string") parts.push(block);
    }
    return parts.length > 0 ? parts.join("\n") : canonicalJson(content);
  }
  if (content === null || content === undefined) return "";
  return canonicalJson(content);
}

/** Append the harness note the way the experiment harness does. */
export function appendNoteToContent(content: unknown, note: string): unknown {
  const suffix = `${NOTE_PREFIX}${note}]`;
  if (typeof content === "string") return `${content}${suffix}`;
  if (Array.isArray(content)) {
    const blocks = content.map((block) => (isObject(block) ? { ...block } : block));
    for (let index = blocks.length - 1; index >= 0; index -= 1) {
      const block = blocks[index];
      if (isObject(block) && block.type === "text" && typeof block.text === "string") {
        blocks[index] = { ...block, text: `${block.text}${suffix}` };
        return blocks;
      }
    }
    return [...blocks, { type: "text", text: suffix.slice(1) }];
  }
  return `${contentToText(content)}${suffix}`;
}

export interface CoreStats {
  enabled: boolean;
  schema: number;
  recover: number;
  /** Parameter name → times SCHEMA rewrote it this session. */
  fixedArgs: Record<string, number>;
  actions: number;
}

/**
 * K2 decision engine. One instance per conversation (episode), matching the
 * experiment, where a fresh policy object is created for each run directory.
 */
export class TambalCore {
  enabled = true;

  private learnedTypes = new Map<string, CoercibleKind>();
  private identFailCounts = new Map<string, number>();
  private lastOkSig: string | null = null;
  private consecOkSame = 0;
  private forceTextNext = false;
  private lastTrigger: { tool: string; args: JsonObject; reason: ForcedText["reason"] } | null = null;
  private lastUserMessages = -1;
  private actions = 0;
  private schemaCount = 0;
  private recoverCount = 0;
  private fixedArgs: Record<string, number> = {};
  private toolSchemas: Record<string, unknown> = {};
  private callArgs = new Map<string, { tool: string; args: JsonObject }>();

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.resetTurn();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Clear per-episode state (new conversation / world reset). */
  resetEpisode(): void {
    this.learnedTypes.clear();
    this.identFailCounts.clear();
    this.callArgs.clear();
    this.toolSchemas = {};
    this.actions = 0;
    this.schemaCount = 0;
    this.recoverCount = 0;
    this.fixedArgs = {};
    this.lastTrigger = null;
    this.lastUserMessages = -1;
    this.resetTurn();
  }

  private resetTurn(): void {
    this.identFailCounts.clear();
    this.lastOkSig = null;
    this.consecOkSame = 0;
    this.forceTextNext = false;
  }

  private rememberLearnedType(tool: string, param: string, expected: CoercibleKind): void {
    this.learnedTypes.set(`${tool}\u0000${param}`, expected);
  }

  /** Cache the tool schemas carried by a provider payload (what the model sees). */
  observeProviderPayload(payload: unknown): void {
    if (!isObject(payload)) return;
    const schemas: Record<string, unknown> = {};
    const tools = payload.tools;
    if (Array.isArray(tools)) {
      for (const entry of tools) {
        if (!isObject(entry)) continue;
        const fn = entry.function;
        if (!isObject(fn) || typeof fn.name !== "string") continue;
        schemas[fn.name] = isObject(fn.parameters) ? fn.parameters : {};
      }
    }
    this.toolSchemas = schemas;
  }

  /** Set schemas directly (parity tests / hosts that already know them). */
  setToolSchemas(schemas: Record<string, unknown>): void {
    this.toolSchemas = { ...schemas };
  }

  /**
   * User-turn boundary: the experiment resets counters at the start of each user
   * message. Comparing the payload's user-message count recognises that boundary
   * without needing a host-specific event.
   */
  observeUserMessages(payload: unknown): boolean {
    if (!isObject(payload)) return false;
    const messages = payload.messages;
    if (!Array.isArray(messages)) return false;
    let count = 0;
    for (const message of messages) {
      if (isObject(message) && message.role === "user") count += 1;
    }
    if (count === this.lastUserMessages) return false;
    this.lastUserMessages = count;
    this.resetTurn();
    return true;
  }

  /**
   * SCHEMA: rewrite argument types before execution. Mutates each call's `args`
   * in place, like the harness does, and returns the applied coercions.
   */
  reserveBatch(calls: ToolCall[]): Coercion[] {
    const applied: Coercion[] = [];
    if (!this.enabled) return applied;
    for (const call of calls) {
      const args = call.args;
      this.callArgs.set(call.id, { tool: call.tool, args });
      if (!isObject(args) || Object.keys(args).length === 0) continue;
      const published = schemaTypesExtended(this.toolSchemas[call.tool]);
      const fixed: JsonObject = {};
      const sources: Record<string, CoercionSource> = {};
      for (const [param, value] of Object.entries(args)) {
        if (isPlaceholder(value)) continue;
        let expected: string | undefined = published[param];
        let source: CoercionSource = "schema";
        if (expected === undefined) {
          expected = this.learnedTypes.get(`${call.tool}\u0000${param}`);
          source = "reactive";
        }
        if (expected !== "boolean" && expected !== "integer" && expected !== "number") continue;
        const coerced = coerceScalar(value, expected);
        if (coerced !== undefined) {
          fixed[param] = coerced;
          sources[param] = source;
        }
      }
      if (Object.keys(fixed).length === 0) continue;
      if (this.actions >= MAX_ACTIONS) continue;
      const from = { ...args };
      Object.assign(args, fixed);
      this.actions += 1;
      this.schemaCount += 1;
      for (const param of Object.keys(fixed)) {
        this.fixedArgs[param] = (this.fixedArgs[param] ?? 0) + 1;
      }
      applied.push({ id: call.id, tool: call.tool, from, to: { ...args }, coerced: fixed, sources });
    }
    return applied;
  }

  /** Remember a call that SCHEMA did not touch, so `tool_result` can use its args. */
  trackCall(call: ToolCall): void {
    if (!this.callArgs.has(call.id)) this.callArgs.set(call.id, { tool: call.tool, args: call.args });
  }

  /**
   * RECOVER trigger detection, run after a tool result settles:
   * - a failed call with the same tool + arguments seen before on this user turn;
   * - three consecutive successful calls with the same tool + arguments + result.
   * Returns the inline note to append and whether forced text was armed.
   */
  observeResult(input: ResultInput): ResultDecision {
    const remembered = this.callArgs.get(input.id);
    const tool = input.tool || remembered?.tool || "";
    const args = (remembered?.args ?? input.args ?? {}) as JsonObject;
    const text = contentToText(input.content);

    if (input.isError) {
      // SCHEMA learns from the runtime error (policy's tool_error decision).
      const toolName = tool;
      const parsed = parseParamTypeError(text.slice(0, ERROR_TEXT_LIMIT));
      if (parsed) this.rememberLearnedType(toolName, parsed.param, parsed.expected);

      this.lastOkSig = null;
      this.consecOkSame = 0;
      const signature = canonicalJson([tool, args]);
      const ident = (this.identFailCounts.get(signature) ?? 0) + 1;
      this.identFailCounts.set(signature, ident);
      if (this.enabled && ident >= IDENTICAL_FAILURE_THRESHOLD) {
        this.forceTextNext = true;
        this.lastTrigger = { tool, args, reason: "identical_failure" };
        return { note: FAILURE_NOTE, forced: true };
      }
      return { note: null, forced: false };
    }

    const okSig = canonicalJson([tool, args, text.slice(0, 200)]);
    if (okSig === this.lastOkSig) this.consecOkSame += 1;
    else {
      this.lastOkSig = okSig;
      this.consecOkSame = 1;
    }
    if (this.enabled && this.consecOkSame >= IDENTICAL_SUCCESS_THRESHOLD) {
      this.forceTextNext = true;
      this.lastTrigger = { tool, args, reason: "identical_success" };
      return { note: SUCCESS_NOTE, forced: true };
    }
    return { note: null, forced: false };
  }

  /**
   * Consume the armed forced-text turn: the next provider request gets no tools.
   * `observeUserMessages` must run first so a new user turn clears the flag.
   */
  beforeProviderRequest<T extends JsonObject>(payload: T): { payload: T; forced: ForcedText | null } {
    if (!this.forceTextNext) return { payload, forced: null };
    this.forceTextNext = false;
    this.recoverCount += 1;
    const trigger = this.lastTrigger ?? { tool: "", args: {}, reason: "identical_failure" as const };
    const replaced = { ...payload, tool_choice: "none" } as T;
    return { payload: replaced, forced: trigger };
  }

  stats(): CoreStats {
    return {
      enabled: this.enabled,
      schema: this.schemaCount,
      recover: this.recoverCount,
      fixedArgs: { ...this.fixedArgs },
      actions: this.actions,
    };
  }
}
