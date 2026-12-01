import { afterEach, expect, spyOn, test } from "bun:test";
import { parseConfig } from "../config";
import { modelProvider } from "./account";
import type { CompleteRequest } from "./provider";

let mockFetch: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;
afterEach(() => { mockFetch?.mockRestore(); });

function intercept(handler: (request: Request) => Promise<Response>): void {
  mockFetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      handler(input instanceof Request ? new Request(input, init) : new Request(String(input), init)),
    { preconnect: fetch.preconnect },
  ));
}

function stream(...chunks: unknown[]): Response {
  return new Response([...chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`), "data: [DONE]\n\n"].join(""),
    { headers: { "content-type": "text/event-stream" } });
}

test("the API route lists a local deployment and round-trips streamed tool calls", async () => {
  const seen: unknown[] = [];
  intercept(async request => {
    expect(request.headers.get("authorization")).toBeNull();
    if (request.url.endsWith("/models")) return Response.json({ data: [{ id: "claude-local" }] });
    expect(request.url).toBe("http://localhost:1234/v1/chat/completions");
    seen.push(await request.json());
    if (seen.length === 2) return stream(
      { choices: [{ delta: { content: "42" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 180, completion_tokens: 2 } },
    );
    return stream(
      { choices: [{ delta: { content: "Checking.", tool_calls: [
        { index: 1, id: "second", function: { name: "lookup", arguments: '{"value":' } },
        { index: 0, id: "first", function: { name: "lookup", arguments: '{"value":' } },
      ] } }] },
      { choices: [{ delta: { tool_calls: [
        { index: 0, function: { arguments: "1}" } },
        { index: 1, function: { arguments: "2}" } },
      ] }, finish_reason: "tool_calls" }] },
    );
  });
  const model = "claude-local";
  const loaded = await modelProvider(model, parseConfig({ model, apiBaseUrl: "http://localhost:1234/v1", modelOutputTokens: 80 }));
  if (!loaded.ok) throw new Error(loaded.error);
  const provider = loaded.data;
  expect(await provider.models()).toEqual([model]);
  let text = "";
  const req: CompleteRequest = {
    model, system: "You are Orca.", messages: [{ role: "user", content: "Look up two values." }],
    tools: [{ name: "lookup", input_schema: { type: "object" } }], maxTokens: 100, onText: delta => { text += delta; },
  };
  const first = await provider.complete(req);
  expect(first.stop).toBe("tool_use");
  expect(first.content.filter(block => block.type === "tool_use").map(block => [block.id, block.input]))
    .toEqual([["first", { value: 1 }], ["second", { value: 2 }]]);
  const second = await provider.complete({ ...req, messages: [
    ...req.messages, { role: "assistant", content: first.content }, { role: "user", content: [
      { type: "tool_result", tool_use_id: "first", content: "20" },
      { type: "tool_result", tool_use_id: "second", content: "22" },
    ] },
  ] });
  expect(second).toMatchObject({ stop: "end", completion: "completed", inputTokens: 180 });
  expect(text).toBe("Checking.42");
  expect(seen[0]).toMatchObject({ model, stream: true, max_tokens: 80, tools: [{ type: "function", function: { name: "lookup" } }] });
  expect(seen[1]).toMatchObject({ messages: [
    { role: "system", content: "You are Orca." }, { role: "user", content: "Look up two values." },
    { role: "assistant", content: "Checking.", tool_calls: [{ id: "first" }, { id: "second" }] },
    { role: "tool", tool_call_id: "first", content: "20" }, { role: "tool", tool_call_id: "second", content: "22" },
  ] });
});

test("truncated streams do not expose executable tool calls", async () => {
  intercept(() => Promise.resolve(stream({ choices: [{ delta: {
    tool_calls: [{ index: 0, id: "partial", function: { name: "lookup", arguments: "{}" } }],
  }, finish_reason: "length" }] })));
  const loaded = await modelProvider("local", parseConfig({ apiBaseUrl: "http://localhost:1234/v1" }));
  if (!loaded.ok) throw new Error(loaded.error);
  expect(await loaded.data.complete({ model: "local", messages: [], tools: [], maxTokens: 10, onText() {} }))
    .toMatchObject({ stop: "limit", content: [] });
});

test.each([
  ["https://api.openai.com/v1", "OPENAI_API_KEY", "gpt-4.1", "max_completion_tokens"],
  ["https://openrouter.ai/api/v1", "OPENROUTER_API_KEY", "anthropic/claude-sonnet-5-5", "max_tokens"],
  ["https://api.anthropic.com/v1", "ANTHROPIC_API_KEY", "claude-sonnet-5-5", "max_tokens"],
])("the endpoint %s selects its API key and OpenAI-compatible request", async (apiBaseUrl, keyEnv, model, limitField) => {
  const previous = process.env[keyEnv];
  process.env[keyEnv] = "fixture-api-key";
  try {
    intercept(async request => {
      expect(request.url).toBe(`${apiBaseUrl}/chat/completions`);
      expect(request.headers.get("authorization")).toBe("Bearer fixture-api-key");
      const body: unknown = await request.json();
      expect(body).toMatchObject({ model, [limitField]: 100 });
      return stream({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] });
    });
    const loaded = await modelProvider(model, parseConfig({ apiBaseUrl, model }));
    if (!loaded.ok) throw new Error(loaded.error);
    expect(await loaded.data.complete({ model, messages: [], tools: [], maxTokens: 100, onText() {} })).toMatchObject({ stop: "end" });
  } finally {
    if (previous === undefined) delete process.env[keyEnv];
    else process.env[keyEnv] = previous;
  }
});
