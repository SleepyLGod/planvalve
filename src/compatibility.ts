import { Ajv } from "ajv";
import type { ValidateFunction } from "ajv";
import { GatewayError, type ObjectValue, type LedgerRecord } from "./types.ts";
export const MAX_REQUEST_BYTES = 1024 * 1024;
export class OutputValidationError extends GatewayError {}
const FUNCTION_NAMESPACE = "client_functions";
const ajv = new Ajv({
  strictSchema: true,
  strictTypes: false,
  strictRequired: false,
  allErrors: false,
  validateFormats: true,
  addUsedSchema: false,
});
function invalid(message: string): never {
  throw new GatewayError(400, "invalid_request", message);
}
export function object(value: unknown): value is ObjectValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function keysOnly(value: ObjectValue, ...keys: string[]): boolean {
  return Object.keys(value).every((k) => keys.includes(k));
}
function namedFunction(
  value: unknown,
): value is ObjectValue & { name: string } {
  return (
    object(value) &&
    typeof value.name === "string" &&
    /^[a-zA-Z0-9_-]{1,64}$/.test(value.name)
  );
}
type FunctionCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};
export function functionCalls(value: unknown): value is FunctionCall[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (c) =>
        object(c) &&
        keysOnly(c, "id", "type", "function") &&
        typeof c.id === "string" &&
        c.id.length > 0 &&
        c.type === "function" &&
        namedFunction(c.function) &&
        keysOnly(c.function, "name", "arguments") &&
        typeof c.function.arguments === "string",
    ) &&
    new Set(value.map((c) => c.id)).size === value.length
  );
}
export interface FunctionTurn {
  finish_reason: "tool_calls";
  message: {
    role: "assistant";
    content: string | null;
    tool_calls: FunctionCall[];
  };
}
function functionDefinition(value: unknown): boolean {
  if (
    !object(value) ||
    !keysOnly(value, "type", "function") ||
    value.type !== "function"
  )
    return false;
  const f = value.function;
  return (
    namedFunction(f) &&
    keysOnly(f, "name", "description", "parameters", "strict") &&
    (f.description === undefined || typeof f.description === "string") &&
    (f.parameters === undefined || object(f.parameters)) &&
    (f.strict == null || typeof f.strict === "boolean")
  );
}
function applyOptions(
  value: ObjectValue,
  payload: ObjectValue,
  protocol: "responses" | "chat",
): void {
  const { tools, tool_choice: choice, reasoning_effort: effort } = value;
  if (tools !== undefined) {
    if (
      !Array.isArray(tools) ||
      !tools.length ||
      !tools.every(functionDefinition)
    )
      invalid("Expected function tool definitions");
    payload.tools =
      protocol === "chat"
        ? tools
        : [
            {
              type: "namespace",
              name: FUNCTION_NAMESPACE,
              description: "Functions supplied by the client.",
              // Responses may enable strictness by default; Chat Completions does not.
              tools: tools.map((t) => ({
                type: "function",
                strict: false,
                ...t.function,
              })),
            },
          ];
  }
  if (choice !== undefined) {
    let translatedChoice = choice;
    if (object(choice)) {
      const fn = choice.function;
      if (
        !keysOnly(choice, "type", "function") ||
        choice.type !== "function" ||
        !namedFunction(fn) ||
        !keysOnly(fn, "name")
      )
        invalid("Unsupported tool_choice");
      if (
        !Array.isArray(tools) ||
        !tools.some((t) => t.function.name === fn.name)
      )
        invalid("Named tool_choice must match a declared function");
      if (protocol === "responses")
        translatedChoice = { type: "function", name: fn.name };
    } else if (choice === "required") {
      if (tools === undefined)
        invalid("Required tool_choice needs at least one tool");
    } else if (choice !== "auto" && choice !== "none") {
      invalid("Unsupported tool_choice");
    }
    payload.tool_choice = translatedChoice;
  }
  if (effort !== undefined) {
    if (
      typeof effort !== "string" ||
      !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
        effort,
      )
    )
      invalid("Invalid reasoning_effort");
    payload.reasoning_effort = effort;
  }
}

export function responsesCompletion(
  payload: ObjectValue,
  output: unknown,
  text: string,
): string | FunctionTurn {
  const choice = payload.tool_choice;
  const forced = object(choice) ? choice.name : undefined;
  const items = Array.isArray(output)
    ? output.filter((item) => item?.type === "function_call")
    : [];
  if (items.length === 0 && choice !== "required" && forced === undefined)
    return text;
  const namespace = Array.isArray(payload.tools) ? payload.tools[0] : undefined;
  const offered = new Set(
    Array.isArray(namespace?.tools)
      ? namespace.tools.map((tool: ObjectValue) => tool.name)
      : [],
  );
  const calls = items.map((item) => ({
    id: item.call_id,
    type: "function",
    function: { name: item.name, arguments: item.arguments },
  }));
  if (
    choice === "none" ||
    !functionCalls(calls) ||
    items.some(
      (item) =>
        (item.namespace !== undefined &&
          item.namespace !== FUNCTION_NAMESPACE) ||
        (item.status !== undefined && item.status !== "completed") ||
        !offered.has(item.name) ||
        (forced !== undefined && item.name !== forced),
    )
  )
    throw new OutputValidationError(
      502,
      "upstream_incomplete",
      "Upstream did not return the requested function call turn",
    );
  return {
    finish_reason: "tool_calls",
    message: { role: "assistant", content: text || null, tool_calls: calls },
  };
}

export function translate(
  value: unknown,
  profile: "strict" | "lotus",
  model = "offline-model",
  protocol: "responses" | "chat" = "responses",
): {
  payload: ObjectValue;
  validateText: (text: string) => void;
  transformations: LedgerRecord["transformations"];
} {
  if (!object(value)) invalid("Expected JSON object");
  if (value.model !== model)
    invalid("Requested model is not available in this run");
  if (value.stream !== undefined && value.stream !== false)
    invalid("Client streaming is not implemented");
  if (value.n !== undefined && value.n !== 1) invalid("Only n=1 is supported");
  if (!Array.isArray(value.messages) || !value.messages.length)
    invalid("messages must be a nonempty array");
  const transformations: LedgerRecord["transformations"] = [];
  const omit = new Set([
    "temperature",
    "top_p",
    "max_tokens",
    "max_completion_tokens",
    "thinking",
  ]);
  const accepted = new Set([
    "model",
    "messages",
    "response_format",
    "stream",
    "n",
    "tools",
    "tool_choice",
  ]);
  const standard = new Set([
    "temperature",
    "top_p",
    "max_tokens",
    "max_completion_tokens",
  ]);
  if (protocol === "chat")
    for (const key of [...standard, "reasoning_effort"]) accepted.add(key);
  for (const [key, v] of Object.entries(value)) {
    if (accepted.has(key)) continue;
    if (profile === "lotus" && omit.has(key))
      transformations.push({
        parameter: key,
        requested: v,
        effect:
          key === "thinking"
            ? "omitted; does not guarantee reasoning is disabled"
            : "omitted; requested constraint is not enforced",
      });
    else invalid(`Unsupported parameter: ${key}`);
  }
  const pendingCalls = new Set<string>();
  const input = value.messages.flatMap<ObjectValue>((message) => {
    if (object(message)) {
      if (pendingCalls.size && message.role !== "tool")
        invalid("Missing tool results before the next message");
      if (
        message.role === "assistant" &&
        functionCalls(message.tool_calls) &&
        keysOnly(message, "role", "content", "tool_calls") &&
        (message.content == null || typeof message.content === "string")
      ) {
        for (const call of message.tool_calls) pendingCalls.add(call.id);
        if (protocol === "chat") return message;
        return [
          ...(message.content == null
            ? []
            : [{ role: "assistant", content: message.content }]),
          ...message.tool_calls.map((call) => ({
            type: "function_call",
            call_id: call.id,
            namespace: FUNCTION_NAMESPACE,
            name: call.function.name,
            arguments: call.function.arguments,
          })),
        ];
      }
      if (
        message.role === "tool" &&
        keysOnly(message, "role", "tool_call_id", "content") &&
        typeof message.tool_call_id === "string" &&
        message.tool_call_id &&
        typeof message.content === "string"
      ) {
        if (!pendingCalls.delete(message.tool_call_id))
          invalid("Tool result has no matching pending call");
        return protocol === "chat"
          ? message
          : {
              type: "function_call_output",
              call_id: message.tool_call_id,
              output: message.content,
            };
      }
    }
    if (
      !object(message) ||
      !["system", "developer", "user", "assistant"].includes(
        String(message.role),
      ) ||
      typeof message.content !== "string" ||
      Object.keys(message).some((k) => !["role", "content"].includes(k))
    )
      invalid("Only text messages with role and content are supported");
    return {
      role:
        protocol === "responses" && message.role === "system"
          ? "developer"
          : message.role,
      content: message.content,
    };
  });
  if (pendingCalls.size) invalid("Missing tool results at end of request");
  const payload: ObjectValue =
    protocol === "responses"
      ? { model, input, store: false, stream: true }
      : { model, messages: input, stream: false };
  if (protocol === "chat")
    for (const key of standard) {
      if (value[key] !== undefined) {
        if (typeof value[key] !== "number" || !Number.isFinite(value[key]))
          invalid(`Invalid ${key}`);
        payload[key] = value[key];
      }
    }
  let jsonMode = false;
  let validator: ValidateFunction | undefined;
  if (value.response_format !== undefined) {
    const f = value.response_format;
    if (!object(f)) invalid("Invalid response_format");
    if (f.type === "json_object" && Object.keys(f).length === 1) {
      jsonMode = true;
      payload.text = { format: { type: "json_object" } };
    } else if (f.type === "text" && Object.keys(f).length === 1) {
      payload.text = { format: { type: "text" } };
    } else if (f.type === "json_schema" && object(f.json_schema)) {
      const s = f.json_schema;
      if (
        Object.keys(f).some((k) => !["type", "json_schema"].includes(k)) ||
        Object.keys(s).some(
          (k) => !["name", "schema", "strict", "description"].includes(k),
        ) ||
        typeof s.name !== "string" ||
        !s.name ||
        !object(s.schema) ||
        (s.strict !== undefined && typeof s.strict !== "boolean") ||
        (s.description !== undefined && typeof s.description !== "string")
      )
        invalid("Invalid json_schema");
      try {
        validator = ajv.compile(s.schema);
      } catch {
        invalid("JSON schema could not be compiled");
      }
      jsonMode = true;
      payload.text = { format: { type: "json_schema", ...s } };
    } else invalid("Unsupported response_format");
  }
  applyOptions(value, payload, protocol);
  if (protocol === "chat") {
    delete payload.text;
    if (value.response_format !== undefined)
      payload.response_format = value.response_format;
  }
  return {
    payload,
    transformations,
    validateText(text) {
      if (!jsonMode) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new OutputValidationError(
          502,
          "invalid_json",
          "Upstream output is not valid JSON; no repair attempted",
        );
      }
      if (!object(parsed))
        throw new OutputValidationError(
          502,
          "invalid_json",
          "JSON output must be an object",
        );
      if (validator && !validator(parsed))
        throw new OutputValidationError(
          502,
          "schema_mismatch",
          "Upstream JSON does not match the supplied schema",
        );
    },
  };
}
export function normalizeUsage(raw: unknown): {
  usage: ObjectValue;
  completeness: "complete" | "partial";
} {
  if (!object(raw))
    throw new GatewayError(502, "usage_missing", "Core usage is missing");
  const valid = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const i = raw.input_tokens,
    o = raw.output_tokens,
    total = raw.total_tokens;
  if (!valid(i) || !valid(o) || !valid(total) || i + o !== total)
    throw new GatewayError(
      502,
      "usage_invalid",
      "Core token counts are missing or inconsistent",
    );
  const usage: ObjectValue = {
    prompt_tokens: i,
    completion_tokens: o,
    total_tokens: total,
  };
  const cached = object(raw.input_tokens_details)
    ? raw.input_tokens_details.cached_tokens
    : undefined;
  const reasoning = object(raw.output_tokens_details)
    ? raw.output_tokens_details.reasoning_tokens
    : undefined;
  if (cached !== undefined) {
    if (!valid(cached) || cached > i)
      throw new GatewayError(502, "usage_invalid", "Invalid cache detail");
    usage.prompt_tokens_details = { cached_tokens: cached };
  }
  if (reasoning !== undefined) {
    if (!valid(reasoning) || reasoning > o)
      throw new GatewayError(502, "usage_invalid", "Invalid reasoning detail");
    usage.completion_tokens_details = { reasoning_tokens: reasoning };
  }
  return {
    usage,
    completeness:
      cached === undefined || reasoning === undefined ? "partial" : "complete",
  };
}
