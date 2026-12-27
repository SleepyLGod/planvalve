import { trackResponse } from "./transport.ts";
import {
  chatgptUsageUrl,
  rateDecision,
  subscriptionUsageLimitCode,
} from "./rate-limit.ts";
import { DispatchControl } from "./dispatch.ts";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import {
  officialUpstream,
  captureResponse,
  collectResponses,
  type CredentialSource,
} from "./upstream.ts";
import { Redactor } from "./privacy.ts";
import { History } from "./history.ts";
import { summarizeUsage } from "./usage.ts";
import type { StatusSnapshot } from "./types.ts";
import { isolatedSDK } from "./sdk.ts";
import { validateConfig } from "./config.ts";
import {
  translate,
  normalizeUsage,
  object,
  OutputValidationError,
  MAX_REQUEST_BYTES,
} from "./compatibility.ts";
import { MockTransport, type MockOptions } from "./mock.ts";
import { RequestTiming } from "./timing.ts";
import { Queue } from "./queue.ts";
import {
  GatewayError,
  type Config,
  type Fixture,
  type LedgerRecord,
  type ObjectValue,
} from "./types.ts";
export type { Fixture } from "./types.ts";
export function createGateway(
  options: Partial<Config> & MockOptions & { fixture?: Fixture } = {},
  probe?: { model: string; fetch: typeof globalThis.fetch },
  runtime: {
    fetch?: typeof fetch;
    apiKey?: string;
    localKey?: string;
    subscription?: CredentialSource;
  } = {},
) {
  const { fixture, chunkSize, contentType, mockDelayMs, ...configuration } =
    options;
  const config = validateConfig(configuration);
  if (probe && (config.maxRequests === null || config.maxRequests > 2))
    throw new Error("A live probe requires maxRequests of 1 or 2");
  if (probe && config.upstream !== "offline")
    throw new Error("Probe cannot select a persistent upstream");
  const real = config.upstream !== "offline";
  const redact = new Redactor();
  const localKey = real
    ? (runtime.localKey ?? process.env.GATEWAY_LOCAL_API_KEY)
    : undefined;
  if (
    real &&
    (!localKey ||
      localKey.length < 16 ||
      /[\s\u0000-\u001f\u007f]/.test(localKey))
  )
    throw new Error(
      "Set GATEWAY_LOCAL_API_KEY to a private value of at least 16 characters",
    );
  redact.add(localKey);
  const apiKey =
    config.upstream === "openai-api-key"
      ? (runtime.apiKey ?? process.env.OPENAI_API_KEY)
      : undefined;
  if (config.upstream === "openai-api-key" && !apiKey)
    throw new Error("Set OPENAI_API_KEY explicitly");
  redact.add(apiKey);
  if (config.upstream === "chatgpt-subscription" && !runtime.subscription)
    throw new Error("Initialize subscription authorization before serving");
  const credential: CredentialSource | undefined =
    config.upstream === "openai-api-key"
      ? {
          accessToken: async () => apiKey!,
          status: () => ({ state: "configured" }),
          close() {},
        }
      : runtime.subscription;
  const dispatch = new DispatchControl(config);
  const upstream = real
    ? officialUpstream(
        config.upstream as "openai-api-key" | "chatgpt-subscription",
        credential!,
        runtime.fetch ?? globalThis.fetch,
        redact,
        dispatch,
        (record, failure) => observeUpstream(record, failure),
      )
    : undefined;
  const mode = probe
    ? ("subscription-probe" as const)
    : real
      ? (config.upstream as "chatgpt-subscription" | "openai-api-key")
      : ("offline-only" as const);
  const model = probe?.model ?? config.model ?? "offline-model";
  const tape: Fixture =
    fixture ??
    (real
      ? { events: [] }
      : JSON.parse(readFileSync(config.fixturePath, "utf8")));
  if (!Array.isArray(tape.events))
    throw new Error("Fixture must contain parsed events");
  const mock = new MockTransport(tape, { chunkSize, contentType, mockDelayMs });
  // The default transport is a fixture. A capped probe supplies its own explicit fetch; host credentials are never read.
  const queue = new Queue(config);
  const records: LedgerRecord[] = [];
  let attempts = 0;
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  const history = new History(config.databasePath, mode);
  try {
    history.start(runId, startedAt, { model, profile: config.profile });
  } catch (error) {
    history.close();
    throw error;
  }
  let storageError: string | undefined;
  let pauseReason: string | undefined;
  let latestUpstreamLimits: StatusSnapshot["upstreamLimits"];
  const pauseSender = (reason: string) => {
    pauseReason =
      reason === "storage_unavailable" ||
      (pauseReason?.startsWith("rate_limit_") &&
        !reason.startsWith("rate_limit_") &&
        reason !== "gateway_paused")
        ? reason
        : (pauseReason ?? reason);
    dispatch.pause(pauseReason);
    queue.pause();
  };
  const applyRate = (
    record: LedgerRecord,
    decision: import("./types.ts").RateDecision,
  ) => {
    if (decision.action === "none") return;
    if (decision.action === "pause") {
      pauseSender(decision.reason);
      if (record.rateLimit)
        record.rateLimit.decision = { action: "pause", reason: pauseReason! };
      return;
    }
    const previous = record.rateLimit?.decision;
    const applied =
      decision.action === "cooldown" && previous?.action === "cooldown"
        ? decision.slowDown && !previous.slowDown
          ? dispatch.apply({ ...decision, delayMs: 0 })
          : decision
        : dispatch.apply(decision);
    if (record.rateLimit) record.rateLimit.decision = applied;
    if (applied.action === "pause") pauseSender(applied.reason);
  };
  const observeUpstream = (record: LedgerRecord, failure?: GatewayError) => {
    if (!record.rateLimit) return;
    if (!failure && Object.keys(record.rateLimit.headers).length)
      latestUpstreamLimits = {
        observedAt: record.rateLimit.observedAt,
        headers: record.rateLimit.headers,
      };
    const status = record.upstreamHttp!.status;
    if (failure || (status >= 200 && status < 300))
      applyRate(
        record,
        rateDecision(
          status,
          failure?.code,
          record.rateLimit.headers,
          Date.now(),
        ),
      );
  };
  const persist = (record: LedgerRecord) => {
    try {
      Object.assign(record, redact.value(record));
      history.save(runId, record);
    } catch {
      storageError = "SQLite write failed";
      pauseSender("storage_unavailable");
      throw new GatewayError(
        503,
        "storage_unavailable",
        "SQLite write failed; sender paused",
      );
    }
    server.emit("ledgerChanged");
  };
  const status = (): StatusSnapshot => {
    const usage = summarizeUsage(records);
    const budget = (used: number, limit: number | null) => ({
      used,
      limit,
      remaining: limit === null ? null : Math.max(0, limit - used),
    });
    return {
      mode,
      upstream: config.upstream,
      authorization: credential?.status() ?? {
        state: probe ? "memory-only-probe" : "not-required",
      },
      pauseReason,
      dispatch: dispatch.snapshot(),
      upstreamLimits: latestUpstreamLimits,
      accountBalance: "unknown",
      actualCost: "unknown",
      asOf: new Date().toISOString(),
      runId,
      startedAt,
      queue: {
        concurrency: config.concurrency,
        running: queue.stats().running,
        preparing: records.filter(
          (r) => r.status === "running" && !r.inferenceDispatched,
        ).length,
        inFlight: records.filter(
          (r) => r.status === "running" && r.inferenceDispatched,
        ).length,
        waiting: records.filter((r) => r.status === "queued").length,
        capacity: config.queueCapacity,
        paused: queue.paused,
        closed: queue.closed,
        minStartIntervalMs: config.minStartIntervalMs,
        maxQueueWaitMs: config.maxQueueWaitMs,
        upstreamTimeoutMs: config.upstreamTimeoutMs,
      },
      budget: {
        requests: budget(attempts, config.maxRequests),
        tokens: budget(usage.totalTokens, config.stopAfterTokens),
      },
      usage,
      storage: {
        healthy: !storageError,
        path: config.databasePath,
        ...(storageError ? { error: storageError } : {}),
      },
    };
  };
  const report = () => ({
    mode,
    transport: probe
      ? "official-responses-probe"
      : real
        ? config.upstream
        : "in-process-fixture",
    realApiSupported: !!probe || real,
    paused: queue.paused,
    pauseReason,
    mockAttempts: probe || real ? 0 : attempts,
    realAttempts: probe || real ? attempts : 0,
    upstreamMaxActive: probe || real ? undefined : mock.maxActive,
    runId,
    totals: summarizeUsage(records),
    records,
  });
  const assertBudget = () => {
    if (
      (config.maxRequests !== null && attempts >= config.maxRequests) ||
      (config.stopAfterTokens !== null &&
        report().totals.totalTokens >= config.stopAfterTokens)
    ) {
      pauseSender("budget_exhausted");
      throw new GatewayError(
        429,
        "budget_exhausted",
        "Request or observed-token budget exhausted",
      );
    }
  };
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    res.setHeader("x-should-retry", "false");
    const reply = (status: number, value: unknown) => {
      if (!res.destroyed) {
        res.writeHead(status);
        res.end(JSON.stringify(value));
      }
    };
    let endpoint: URL;
    try {
      endpoint = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      reply(400, {
        error: { code: "invalid_target", message: "Invalid request target" },
      });
      return;
    }
    if (real) {
      const expectedHost = `127.0.0.1:${(server.address() as { port: number } | null)?.port}`;
      if (
        req.headers.host !== expectedHost ||
        (req.headers.origin !== undefined &&
          req.headers.origin !== `http://${expectedHost}`)
      ) {
        reply(403, {
          error: {
            code: "invalid_origin",
            message: "Only the local gateway origin is accepted",
          },
        });
        return;
      }
      if (endpoint.pathname !== "/healthz") {
        const actual = Buffer.from(req.headers.authorization ?? "");
        const expected = Buffer.from("Bearer " + localKey);
        if (
          actual.length !== expected.length ||
          !timingSafeEqual(actual, expected)
        ) {
          reply(401, {
            error: {
              code: "invalid_local_key",
              message: "Local gateway authorization required",
            },
          });
          return;
        }
      }
    }
    if (endpoint.pathname.startsWith("/_gateway/") && req.method === "GET") {
      res.setHeader("cache-control", "no-store");
      try {
        if (endpoint.pathname === "/_gateway/status") reply(200, status());
        else if (endpoint.pathname === "/_gateway/requests") {
          const query = endpoint.searchParams;
          for (const key of query.keys())
            if (!["run_id", "before", "limit"].includes(key))
              throw new GatewayError(
                400,
                "invalid_query",
                "Unknown query parameter",
              );
          const integer = (name: string, defaultValue?: number) => {
            const raw = query.get(name);
            if (raw === null) return defaultValue;
            if (
              !/^[1-9][0-9]*$/.test(raw) ||
              !Number.isSafeInteger(Number(raw))
            )
              throw new GatewayError(400, "invalid_query", "Invalid " + name);
            return Number(raw);
          };
          const limit = integer("limit", 50)!;
          if (limit > 200)
            throw new GatewayError(
              400,
              "invalid_query",
              "limit must be at most 200",
            );
          reply(
            200,
            history.list(runId, {
              limit,
              before: integer("before"),
              runId: query.get("run_id") ?? undefined,
            }),
          );
        } else if (endpoint.pathname.startsWith("/_gateway/requests/")) {
          const record = history.get(
            runId,
            decodeURIComponent(
              endpoint.pathname.slice("/_gateway/requests/".length),
            ),
          );
          if (!record)
            throw new GatewayError(404, "not_found", "Request not found");
          reply(200, record);
        } else
          throw new GatewayError(404, "not_found", "Route not implemented");
      } catch (error) {
        const e =
          error instanceof GatewayError
            ? error
            : new GatewayError(
                503,
                "storage_unavailable",
                "History query failed",
              );
        reply(e.status, { error: { code: e.code, message: e.message } });
      }
      return;
    }
    if (req.url === "/healthz" && req.method === "GET") {
      reply(200, { status: "ok", mode });
      return;
    }
    if (req.url === "/v1/models" && req.method === "GET") {
      reply(200, {
        object: "list",
        data: [
          {
            id: model,
            object: "model",
            owned_by: real
              ? config.upstream
              : probe
                ? "chatgpt-subscription"
                : "local-fixture",
          },
        ],
      });
      return;
    }
    if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
      reply(404, {
        error: { code: "not_found", message: "Route not implemented" },
      });
      return;
    }
    const abort = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    let record: LedgerRecord | undefined;
    let timing: RequestTiming | undefined;
    try {
      if (storageError)
        throw new GatewayError(
          503,
          "storage_unavailable",
          "SQLite unavailable; sender paused",
        );
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES)
          throw new GatewayError(
            413,
            "body_too_large",
            "Request body exceeds 1 MiB",
          );
        chunks.push(chunk);
      }
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        throw new GatewayError(
          400,
          "invalid_json",
          "Request is not valid JSON",
        );
      }
      const translated = translate(
        body,
        config.profile,
        model,
        config.upstream === "openai-api-key" ? "chat" : "responses",
      );
      const requestTiming = new RequestTiming();
      timing = requestTiming;
      record = {
        id: randomUUID(),
        sequence: records.length + 1,
        status: "queued",
        inferenceDispatched: false,
        receivedAt: new Date().toISOString(),
        requestHash: createHash("sha256")
          .update(JSON.stringify(body))
          .digest("hex"),
        transformations: translated.transformations,
        model,
        outputFormat:
          object(body) && object(body.response_format)
            ? String(body.response_format.type)
            : "text",
      };
      records.push(record);
      persist(record);
      const current = record;
      const result = await queue.submit(async () => {
        assertBudget();
        current.status = "running";
        current.startedAt = new Date().toISOString();
        try {
          persist(current);
        } catch (error) {
          current.status = "rejected";
          current.startedAt = undefined;
          throw error;
        }
        const deadline = AbortSignal.timeout(config.upstreamTimeoutMs);
        const admission = new AbortController();
        const signal = AbortSignal.any([deadline, admission.signal]);
        let sent = false;
        const cancelAdmission = () => {
          if (!sent)
            admission.abort(
              new GatewayError(
                499,
                "cancelled",
                "Client disconnected before dispatch",
              ),
            );
        };
        abort.signal.addEventListener("abort", cancelAdmission, { once: true });
        if (abort.signal.aborted) cancelAdmission();
        const onDispatch = () => {
          assertBudget();
          persist(current);
          if (queue.paused || queue.closed)
            throw new GatewayError(
              503,
              "gateway_paused",
              "The local sender is paused or closed",
            );
          signal.throwIfAborted();
          sent = true;
          abort.signal.removeEventListener("abort", cancelAdmission);
          attempts++;
        };
        let settle = async () => {};
        const client = upstream
          ? undefined
          : isolatedSDK(async (input, init) => {
              const response = await dispatch.run(
                signal,
                async () => undefined,
                () => {
                  signal.throwIfAborted();
                  current.dispatchedAt = new Date().toISOString();
                  current.inferenceDispatched = true;
                  try {
                    onDispatch();
                  } catch (error) {
                    current.inferenceDispatched = false;
                    current.dispatchedAt = undefined;
                    throw error;
                  }
                  requestTiming.sent(current);
                  return (probe?.fetch ?? mock.fetch)(input, init);
                },
              );
              const tracked = trackResponse(response);
              settle = tracked.settle;
              captureResponse(current, response, redact);
              observeUpstream(current);
              return tracked.response;
            });
        const offlineCompletion = async () => {
          try {
            return await collectResponses(
              client!,
              translated.payload,
              signal,
              current,
              redact,
              (failure) => observeUpstream(current, failure),
              requestTiming,
            );
          } finally {
            await settle();
          }
        };
        try {
          const completion = upstream
            ? await upstream.complete(
                translated.payload,
                signal,
                current,
                onDispatch,
                requestTiming,
              )
            : await offlineCompletion();
          if (typeof completion === "string")
            translated.validateText(completion);
          const decision = rateDecision(
            current.upstreamHttp?.status ?? 200,
            undefined,
            current.rateLimit?.headers ?? {},
            Date.now(),
          );
          applyRate(current, decision);
          current.status = "completed";
          current.endReason = "completed";
          return {
            id: "chatcmpl-" + current.id,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                ...(typeof completion === "string"
                  ? {
                      message: { role: "assistant", content: completion },
                      finish_reason: "stop",
                    }
                  : completion),
              },
            ],
            usage: current.usage,
          };
        } catch (error) {
          if (admission.signal.aborted && !current.inferenceDispatched) {
            current.endReason = "cancelled";
            current.status = "cancelled";
            throw new GatewayError(
              499,
              "cancelled",
              "Client disconnected before dispatch",
            );
          }
          if (signal.aborted && !current.inferenceDispatched) {
            current.endReason = "dispatch_expired";
            current.status = "expired";
            throw new GatewayError(
              429,
              "dispatch_expired",
              "Deadline exceeded before upstream dispatch",
            );
          }
          current.endReason = signal.aborted
            ? "timeout"
            : error instanceof GatewayError
              ? error.code
              : "stream_interrupted";
          const failure =
            error instanceof GatewayError
              ? error
              : new GatewayError(
                  502,
                  "stream_interrupted",
                  "Upstream stream failed",
                );
          // Local output validation says nothing about upstream availability.
          if (signal.aborted)
            applyRate(current, { action: "pause", reason: "timeout" });
          else if (!(error instanceof OutputValidationError))
            applyRate(
              current,
              rateDecision(
                current.upstreamHttp?.status === 200 ? 200 : failure.status,
                failure.code,
                current.rateLimit?.headers ?? {},
                Date.now(),
              ),
            );
          current.status =
            current.inferenceDispatched === false
              ? "failed"
              : signal.aborted ||
                  !(error instanceof GatewayError) ||
                  error.code === "stream_interrupted"
                ? "unknown"
                : "failed";
          throw error instanceof GatewayError
            ? error
            : new GatewayError(
                502,
                "stream_interrupted",
                signal.aborted
                  ? "Absolute upstream deadline exceeded"
                  : "Upstream stream failed",
              );
        } finally {
          abort.signal.removeEventListener("abort", cancelAdmission);
          current.finishedAt = new Date().toISOString();
          requestTiming.finish(current);
          persist(current);
        }
      }, abort.signal);
      reply(200, result);
    } catch (error) {
      if (!req.complete) req.resume();
      const e =
        error instanceof GatewayError
          ? error
          : new GatewayError(500, "internal_error", "Local gateway error");
      if (record) {
        record.error = e.code;
        record.finishedAt ??= new Date().toISOString();
        if (!record.timing) timing?.finish(record);
        if (record.status === "queued")
          record.status =
            e.code === "cancelled"
              ? "cancelled"
              : e.code === "queue_expired"
                ? "expired"
                : "rejected";
      }
      if (record && !storageError) {
        try {
          persist(record);
        } catch {
          reply(503, {
            error: {
              code: "storage_unavailable",
              message: "SQLite write failed; sender paused",
            },
          });
          return;
        }
      }
      if (storageError && record) {
        record.error = "storage_unavailable";
        if (record.status === "completed") {
          record.status = "unknown";
          if (record.timing) {
            delete record.timing.upstreamMs;
            delete record.timing.tpotMs;
            record.timing.tpotUnavailable = "request_failed";
          }
        }
      }
      if (
        record?.upstreamHttp?.retryAfter &&
        /^[\x20-\x7e]{1,200}$/.test(record.upstreamHttp.retryAfter)
      )
        res.setHeader("retry-after", record.upstreamHttp.retryAfter);
      reply(e.status, {
        error: {
          type: "gateway_error",
          code: e.code,
          message:
            mode === "chatgpt-subscription" &&
            e.code === subscriptionUsageLimitCode
              ? `ChatGPT usage limit reached. Manage usage at ${chatgptUsageUrl}`
              : e.message,
          ...(record ? { request_id: record.id } : {}),
        },
      });
    }
  });
  let closing: Promise<void> | undefined;
  return {
    server,
    records,
    mock,
    report,
    status,
    listen: () =>
      new Promise<string>((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, "127.0.0.1", () => {
          server.off("error", reject);
          const address = server.address();
          if (!address || typeof address === "string") {
            reject(new Error("Invalid listen address"));
            return;
          }
          resolve(`http://127.0.0.1:${address.port}`);
        });
      }),
    close: () =>
      (closing ??= (async () => {
        dispatch.close();
        await queue.close();
        try {
          if (server.listening)
            await new Promise<void>((resolve, reject) => {
              server.close((e) => (e ? reject(e) : resolve()));
              server.closeIdleConnections();
            });
          if (!storageError) history.finish(runId);
        } finally {
          history.close();
          await credential?.close();
        }
      })()),
  };
}
