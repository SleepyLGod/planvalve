import { translate } from "./compatibility.ts";

/** Explicit one-shot probe only. Default server configuration never constructs this transport. */
export function createProbeTransport(
  token: string,
  beforeSend: (attempt: number, body: string) => void,
  afterResponse: (attempt: number, response: Response) => void | Promise<void>,
  send: typeof globalThis.fetch = globalThis.fetch,
) {
  let attempts = 0;
  let expected: string | undefined;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (
      url.href !== "http://offline.invalid/v1/responses" ||
      init?.method !== "POST"
    )
      throw new Error("Unexpected probe SDK request");
    if (attempts >= 2)
      throw new Error("Two-request probe cap reached; no retry allowed");
    if (expected === undefined || init.body !== expected)
      throw new Error("Request does not match the current probe case");
    expected = undefined;
    const attempt = ++attempts;
    beforeSend(attempt, init.body);
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer " + token);
    const response = await send("https://api.openai.com/v1/responses", {
      ...init,
      headers,
      redirect: "error",
    });
    await afterResponse(attempt, response);
    return response;
  };
  return {
    fetch,
    // Only the script can authorize the next send, once, before its loopback POST.
    expect(request: { model: string }) {
      expected = JSON.stringify(
        translate(request, "strict", request.model).payload,
      );
    },
  };
}
