import { rateHeaders, subscriptionUsageLimitCode } from "./rate-limit.ts";
import { trackResponse } from "./transport.ts";
import { DispatchControl } from "./dispatch.ts";
import OpenAI from "openai";
import { isolatedSDK } from "./sdk.ts";
import {
  object,
  normalizeUsage,
  functionCalls,
  MAX_REQUEST_BYTES,
  OutputValidationError,
  responsesCompletion,
  type FunctionTurn,
} from "./compatibility.ts";
import { GatewayError, type LedgerRecord, type ObjectValue } from "./types.ts";
import { collectChat } from "./chat-stream.ts";
import type { RequestTiming } from "./timing.ts";
import { Redactor } from "./privacy.ts";
export interface CredentialSource {
  accessToken(signal?: AbortSignal): Promise<string>;
  status(): { state: string };
  close(): void | Promise<void>;
}
/** Sanitize before putting observations in the shared in-flight ledger. */
export function captureResponse(
  record: LedgerRecord,
  response: Response,
  redact: Redactor,
): void {
  const headers = redact.value(rateHeaders(response.headers));
  const requestId = response.headers.get("x-request-id");
  record.headersAt = new Date().toISOString();
  record.rateLimit = {
    observedAt: record.headersAt,
    headers,
    decision: { action: "none" },
  };
  record.upstreamHttp = redact.value({
    status: response.status,
    ...(requestId
      ? {
          requestId: /^[\x20-\x7e]{1,256}$/.test(requestId)
            ? requestId
            : "[invalid]",
        }
      : {}),
    ...(headers["retry-after"] ? { retryAfter: headers["retry-after"] } : {}),
  });
}
/** Do not let a slow credential provider keep the FIFO occupied past its deadline. */
async function waitForToken(
  source: CredentialSource,
  signal?: AbortSignal | null,
): Promise<string> {
  signal?.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const abort = () => reject(signal!.reason);
    signal?.addEventListener("abort", abort, { once: true });
    source.accessToken(signal ?? undefined).then(
      (value) => {
        signal?.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal?.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
export function captureUsage(
  record: LedgerRecord,
  raw: unknown,
  redact: Redactor,
  chat = false,
): void {
  if (!object(raw)) return;
  const observed = redact.value(raw);
  record.rawUsage = observed;
  try {
    const normalized = normalizeUsage(
      chat
        ? {
            input_tokens: observed.prompt_tokens,
            output_tokens: observed.completion_tokens,
            total_tokens: observed.total_tokens,
            input_tokens_details: observed.prompt_tokens_details,
            output_tokens_details: observed.completion_tokens_details,
          }
        : observed,
    );
    record.usage = normalized.usage;
    record.usageCompleteness = normalized.completeness;
  } catch {
    record.usageCompleteness = "missing";
  }
}
export async function collectResponses(
  client: OpenAI,
  payload: ObjectValue,
  signal: AbortSignal,
  record: LedgerRecord,
  redact: Redactor,
  onFailure: (error: GatewayError) => void = () => {},
  timing?: RequestTiming,
): Promise<string | FunctionTurn> {
  const checkOutputSize = (bytes: number, SizeError = GatewayError) => {
    if (bytes > 2 * 1024 * 1024)
      throw new SizeError(
        502,
        "response_too_large",
        "Upstream completion exceeds 2 MiB",
      );
  };
  const fail = (rawCode: unknown, fallback = "upstream_failed") => {
    const code =
      typeof rawCode === "string" && /^[a-zA-Z0-9_]{1,100}$/.test(rawCode)
        ? rawCode
        : fallback;
    record.terminalAt ??= new Date().toISOString();
    record.upstreamError = redact.value({ code });
    const failure = new GatewayError(
      code === subscriptionUsageLimitCode
        ? 429
        : code === "subscription_sharing_usage_unavailable"
          ? 503
          : 502,
      redact.text(code),
      "Upstream did not complete normally",
    );
    onFailure(failure);
    return failure;
  };
  let refused = false;
  let textBytes = 0;
  let streamedArgumentBytes = 0;
  let text = "",
    doneText: string | undefined,
    terminal: any;
  const stream = await client.responses.create(
    payload as unknown as OpenAI.Responses.ResponseCreateParamsStreaming,
    { signal },
  );
  record.headersAt ??= new Date().toISOString();
  try {
    for await (const event of stream) {
      if (signal.aborted)
        throw new GatewayError(
          502,
          "upstream_timeout",
          "Absolute upstream deadline exceeded",
        );
      if (event.type === "response.output_text.delta") {
        if (event.delta) timing?.text();
        textBytes += Buffer.byteLength(event.delta);
        text += event.delta;
      } else if (event.type === "response.function_call_arguments.delta") {
        if (event.delta) {
          timing?.toolArguments();
          streamedArgumentBytes += Buffer.byteLength(event.delta);
        }
      } else if (
        event.type === "response.refusal.delta" ||
        event.type === "response.refusal.done"
      ) {
        refused = true;
      } else if (event.type === "response.output_text.done")
        doneText = event.text;
      else if (
        [
          "response.completed",
          "response.failed",
          "response.incomplete",
        ].includes(event.type)
      ) {
        terminal = event as any;
        record.terminalAt = new Date().toISOString();
        if (object(terminal.response?.incomplete_details))
          record.upstreamIncompleteDetails = redact.value(
            terminal.response.incomplete_details,
          );
        captureUsage(record, terminal.response?.usage, redact);
        if (
          terminal.type !== "response.completed" ||
          terminal.response?.status !== "completed"
        ) {
          throw fail(
            terminal.response?.error?.code,
            terminal.type === "response.incomplete"
              ? "upstream_incomplete"
              : "upstream_failed",
          );
        }
        if (record.usage) timing?.completedUpstream();
        break; // SDK iterator cleanup cancels the body; completion does not require EOF.
      } else if (event.type === "error") throw fail(event.code);
      checkOutputSize(textBytes + streamedArgumentBytes);
    }
  } catch (error) {
    // Named SSE errors are thrown by the SDK instead of yielded as events.
    if (error instanceof OpenAI.APIError) throw fail(error.code);
    throw error;
  }
  if (!terminal)
    throw new GatewayError(
      502,
      signal.aborted ? "upstream_timeout" : "stream_interrupted",
      signal.aborted
        ? "Absolute upstream deadline exceeded"
        : "Stream ended without a terminal event",
    );
  if (
    refused ||
    (Array.isArray(terminal.response.output) &&
      terminal.response.output.some(
        (item: any) =>
          Array.isArray(item.content) &&
          item.content.some((part: any) => part.type === "refusal"),
      ))
  )
    throw new GatewayError(
      502,
      "upstream_refusal",
      "Upstream refused the request",
    );
  if (doneText !== undefined && text !== doneText)
    throw new GatewayError(
      502,
      "invalid_stream",
      "Text deltas disagree with done text",
    );
  if (!record.usage) normalizeUsage(record.rawUsage);
  const completion = responsesCompletion(
    payload,
    terminal.response.output,
    text,
  );
  if (typeof completion !== "string") {
    // Completed calls may arrive without deltas. Check the final output independently.
    checkOutputSize(
      completion.message.tool_calls.reduce(
        (bytes, call) => bytes + Buffer.byteLength(call.function.arguments),
        textBytes,
      ),
      OutputValidationError,
    );
    timing?.markToolTurn();
  }
  return completion;
}
/** Fixed official endpoints, explicit credentials, no SDK environment discovery or retries. */
export function officialUpstream(
  kind: "openai-api-key" | "chatgpt-subscription",
  credential: CredentialSource,
  send: typeof fetch,
  redact: Redactor,
  dispatch = new DispatchControl({
    minStartIntervalMs: 0,
    maxRequestsPerMinute: null,
  }),
  observe: (record: LedgerRecord, failure?: GatewayError) => void = () => {},
) {
  const path = kind === "openai-api-key" ? "/chat/completions" : "/responses";
  return {
    credential,
    async complete(
      payload: ObjectValue,
      signal: AbortSignal,
      record: LedgerRecord,
      onDispatch: () => void,
      timing?: RequestTiming,
    ): Promise<string | FunctionTurn> {
      const active = record;
      const dispatched = onDispatch;
      let settle = async () => {};
      const client = isolatedSDK(async (input, init) => {
        if (
          String(input) !== "http://offline.invalid/v1" + path ||
          init?.method !== "POST"
        )
          throw new Error("Unexpected upstream destination");
        if (credential.status().state === "login-required")
          throw new GatewayError(
            401,
            "subscription_auth_required",
            "Subscription login required",
          );
        const response = await dispatch.run(
          signal,
          async (waiting) => {
            try {
              return await waitForToken(credential, waiting);
            } catch {
              throw new GatewayError(
                503,
                credential.status().state === "login-required"
                  ? "subscription_auth_required"
                  : "subscription_refresh_failed",
                "Subscription authorization unavailable; check auth status",
              );
            }
          },
          (token) => {
            redact.add(token);
            if (init.signal?.aborted) throw init.signal.reason;
            const headers = new Headers(init.headers);
            headers.set("authorization", "Bearer " + token);
            if (active) {
              active.dispatchedAt = new Date().toISOString();
              active.inferenceDispatched = true;
            }
            try {
              dispatched();
            } catch (error) {
              if (active) {
                active.inferenceDispatched = false;
                active.dispatchedAt = undefined;
              }
              throw error;
            }
            if (active) timing?.sent(active);
            const response = send("https://api.openai.com/v1" + path, {
              ...init,
              headers,
              redirect: "error",
            });
            return response;
          },
        );
        const tracked = trackResponse(response);
        settle = tracked.settle;
        captureResponse(record, response, redact);
        observe(record);
        return tracked.response;
      });
      try {
        if (kind === "chatgpt-subscription")
          return await collectResponses(
            client,
            payload,
            signal,
            record,
            redact,
            (failure) => observe(record, failure),
            timing,
          );
        const stream = await client.chat.completions.create(
          {
            ...payload,
            stream: true,
            stream_options: { include_usage: true },
          } as unknown as OpenAI.ChatCompletionCreateParamsStreaming,
          { signal },
        );
        const choice = await collectChat(
          stream,
          signal,
          (usage) => {
            timing?.completedUpstream();
            captureUsage(record, usage, redact, true);
          },
          timing,
        );
        record.terminalAt = new Date().toISOString();
        if (signal.aborted)
          throw new GatewayError(
            502,
            "upstream_timeout",
            "Absolute upstream deadline exceeded",
          );
        const selection = payload.tool_choice;
        const forced =
          object(selection) && object(selection.function)
            ? selection.function.name
            : undefined;
        let completion: string | FunctionTurn;
        if (
          choice?.finish_reason === "tool_calls" &&
          Array.isArray(payload.tools) &&
          selection !== "none" &&
          !choice.message?.refusal &&
          choice.message?.role === "assistant" &&
          (choice.message.content == null ||
            typeof choice.message.content === "string") &&
          functionCalls(choice.message.tool_calls)
        ) {
          const offered = new Set(
            payload.tools.map((tool) => tool.function.name),
          );
          if (
            !choice.message.tool_calls.every(
              ({ function: fn }) =>
                offered.has(fn.name) &&
                (forced === undefined || fn.name === forced),
            )
          )
            throw new GatewayError(
              502,
              "upstream_incomplete",
              "Unexpected function in upstream tool turn",
            );
          const message = {
            role: "assistant" as const,
            content: choice.message.content ?? null,
            tool_calls: choice.message.tool_calls,
          };
          // Size the compact replay envelope with the actual history and call IDs.
          // Reserve 1 KiB of encoded result content per call (larger results may still hit 413).
          const calls = message.tool_calls;
          const followup = {
            ...payload,
            messages: [
              ...(payload.messages as unknown[]),
              message,
              ...calls.map(({ id }) => ({
                role: "tool",
                tool_call_id: id,
                content: "",
              })),
            ],
          };
          if (
            Buffer.byteLength(JSON.stringify(followup)) + 1024 * calls.length >
            MAX_REQUEST_BYTES
          )
            throw new GatewayError(
              502,
              "response_too_large",
              "Tool turn leaves insufficient space for follow-up results",
            );
          timing?.markToolTurn();
          completion = { finish_reason: "tool_calls", message };
        } else if (
          choice?.finish_reason === "stop" &&
          selection !== "required" &&
          forced === undefined &&
          typeof choice.message?.content === "string" &&
          !choice.message.refusal &&
          !choice.message.tool_calls?.length
        ) {
          if (choice.message.content.length > 2 * 1024 * 1024)
            throw new GatewayError(
              502,
              "response_too_large",
              "Upstream text exceeds 2 MiB",
            );
          completion = choice.message.content;
        } else {
          throw new GatewayError(
            502,
            "upstream_incomplete",
            "Upstream did not return one complete answer or function call turn",
          );
        }
        if (!record.usage)
          throw new GatewayError(
            502,
            "usage_missing",
            "Core usage missing or invalid",
          );
        return completion;
      } catch (error) {
        if (signal.aborted)
          throw new GatewayError(
            502,
            "upstream_timeout",
            "Absolute upstream deadline exceeded",
          );
        if (
          error instanceof OpenAI.APIConnectionError &&
          error.cause instanceof GatewayError
        )
          throw error.cause;
        if (error instanceof OpenAI.APIConnectionError)
          throw new GatewayError(
            502,
            "stream_interrupted",
            "Upstream connection failed",
          );
        if (error instanceof OpenAI.APIError) {
          const code =
            typeof error.code === "string" &&
            /^[a-zA-Z0-9_]{1,100}$/.test(error.code)
              ? error.code
              : "upstream_http_error";
          record.upstreamError = redact.value({ code }); // Never expose provider diagnostics or reflected secrets.
          const failure = new GatewayError(
            error.status && error.status >= 400 && error.status <= 599
              ? error.status
              : 502,
            redact.text(code),
            "Upstream rejected the request",
          );
          observe(record, failure);
          throw failure;
        }
        throw error;
      } finally {
        await settle();
      }
    },
  };
}
