import OpenAI from "openai";
import type { ChatCompletionChunk, ChatCompletionContentPart, ChatCompletionMessageParam, ChatCompletionMessageToolCall } from "openai/resources/chat/completions";
import { z } from "zod";
import { validatedBase64 } from "./images";
import { providerRequest } from "./errors";
import type { CompleteRequest, Provider, Turn } from "./provider";

export type ChatEndpoint = { url: URL; key: string | null; outputTokens: number };

function image(block: Parameters<typeof validatedBase64>[0]): ChatCompletionContentPart {
  const result = validatedBase64(block);
  if (!result.ok) throw new Error(result.error);
  return { type: "image_url", image_url: { url: `data:${result.data.mime};base64,${result.data.data}` } };
}

function chatMessages(request: CompleteRequest): ChatCompletionMessageParam[] {
  const messages: ChatCompletionMessageParam[] = [];
  if (request.system !== undefined && request.system !== "") messages.push({ role: "system", content: request.system });
  for (const message of request.messages) {
    if (typeof message.content === "string") { messages.push({ role: message.role, content: message.content }); continue; }
    if (message.role === "assistant") {
      const content = message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
      const tool_calls = message.content.flatMap((block): ChatCompletionMessageToolCall[] => block.type === "tool_use"
        ? [{ type: "function", id: block.id, function: { name: block.name, arguments: JSON.stringify(block.input) } }] : []);
      if (tool_calls.length > 0) messages.push({ role: "assistant", content: content !== "" ? content : null, tool_calls });
      else if (content !== "") messages.push({ role: "assistant", content });
      continue;
    }
    const parts: ChatCompletionContentPart[] = [];
    for (const block of message.content) {
      if (block.type === "text") parts.push({ type: "text", text: block.text });
      else if (block.type === "image") parts.push(image(block));
      else if (block.type === "tool_result") {
        const output = typeof block.content === "string" ? block.content : (block.content ?? []).flatMap(part => {
          if (part.type === "image") parts.push(image(part));
          return part.type === "text" ? [part.text] : [];
        }).join("\n");
        messages.push({ role: "tool", tool_call_id: block.tool_use_id, content: block.is_error === true ? `Error: ${output}` : output });
      }
    }
    if (parts.length > 0) messages.push({ role: "user", content: parts.every(part => part.type === "text") ? parts.map(part => part.text).join("\n") : parts });
  }
  return messages;
}

const toolInput = z.record(z.string(), z.unknown());

async function readTurn(stream: AsyncIterable<ChatCompletionChunk>, onText: CompleteRequest["onText"]): Promise<Turn> {
  const calls = new Map<number, { id: string; name: string; args: string }>();
  let text = "", refusal = "", finish: string | null = null;
  let usage: Turn["usage"];
  for await (const chunk of stream) {
    if (chunk.usage !== undefined && chunk.usage !== null) {
      usage = { input: chunk.usage.prompt_tokens, output: chunk.usage.completion_tokens,
        cachedInput: chunk.usage.prompt_tokens_details?.cached_tokens ?? undefined,
        reasoning: chunk.usage.completion_tokens_details?.reasoning_tokens ?? undefined };
    }
    const choice = chunk.choices[0];
    if (choice === undefined) continue;
    finish = choice.finish_reason ?? finish;
    const delta = choice.delta;
    if (typeof delta.content === "string" && delta.content !== "") { text += delta.content; onText(delta.content); }
    if (typeof delta.refusal === "string" && delta.refusal !== "") { refusal += delta.refusal; onText(delta.refusal); }
    for (const update of delta.tool_calls ?? []) {
      const call = calls.get(update.index) ?? { id: "", name: "", args: "" };
      call.id += update.id ?? "";
      call.name += update.function?.name ?? "";
      call.args += update.function?.arguments ?? "";
      calls.set(update.index, call);
    }
  }
  const content: Turn["content"] = [];
  if (text !== "") content.push({ type: "text", text, citations: null });
  if (refusal !== "") content.push({ type: "text", text: refusal, citations: null });
  const stop = refusal !== "" || finish === "content_filter" ? "refusal" : finish === "length" ? "limit"
    : finish === "tool_calls" && calls.size > 0 ? "tool_use" : finish === "stop" && calls.size === 0 ? "end" : "error";
  if (stop === "tool_use") {
    const seen = new Set<string>();
    for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
      if (call.id === "" || call.name === "" || seen.has(call.id)) throw new Error("chat endpoint returned an invalid tool call");
      seen.add(call.id);
      const input: unknown = JSON.parse(call.args);
      content.push({ type: "tool_use", id: call.id, name: call.name, input: toolInput.parse(input), caller: { type: "direct" } });
    }
  }
  return { content, stop, completion: stop === "end" ? "completed" : finish ?? "stream ended without a finish reason",
    ...(usage !== undefined ? { usage, inputTokens: usage.input } : {}) };
}

export function chatProvider(endpoint: ChatEndpoint): Provider {
  const official = endpoint.url.origin === "https://api.openai.com";
  const client = new OpenAI({ baseURL: endpoint.url.href, apiKey: endpoint.key ?? "unused", adminAPIKey: null,
    organization: null, project: null, maxRetries: 0, fetchOptions: { redirect: "error" },
    ...(endpoint.key === null ? { defaultHeaders: { Authorization: null, "api-key": null } } : {}) });
  return {
    name: "openai",
    summaryModel: null,
    async complete(req) {
      const messages = chatMessages(req);
      const limit = Math.min(req.maxTokens, endpoint.outputTokens);
      const tools = req.tools.map((tool): OpenAI.ChatCompletionFunctionTool => ({
        type: "function", function: { name: tool.name, parameters: tool.input_schema,
          ...(tool.description !== undefined ? { description: tool.description } : {}) },
      }));
      return providerRequest({ enabled: true }, async (_, scope) => {
        const active = scope === undefined ? client : client.withOptions({ fetch: scope.fetch });
        const stream = await active.chat.completions.create({
          model: req.model, messages, stream: true,
          ...(official ? { max_completion_tokens: limit, stream_options: { include_usage: true } } : { max_tokens: limit }),
          ...(tools.length > 0 ? { tools } : {}),
        }, { signal: scope?.signal ?? req.signal });
        return readTurn(stream, req.onText);
      }, { signal: req.signal, what: "chat completions", model: req.model, notice: req.onNotice });
    },
    async models() {
      const ids: string[] = [];
      for await (const model of client.models.list({ signal: AbortSignal.timeout(5000) })) ids.push(model.id);
      return ids;
    },
  };
}
