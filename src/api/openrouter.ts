import OpenAI from "openai";
import type { ChatCompletionContentPart, ChatCompletionCreateParamsStreaming, ChatCompletionFunctionTool, ChatCompletionMessageParam, ChatCompletionMessageToolCall } from "openai/resources/chat/completions";
import type { ImageBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { fail, ok, type Result } from "../config";
import { OPENROUTER_BASE_URL } from "./auth/api-keys";
import { providerRequest, type RecoveryPolicy, type RetryOptions } from "./errors";
import { validatedBase64 } from "./images";
import { rememberCatalogLimits } from "./model";
import type { CompleteRequest, Provider, Turn } from "./provider";

function imagePart(block: ImageBlockParam): Result<ChatCompletionContentPart> {
  const image = validatedBase64(block);
  if (!image.ok) return image;
  return ok({ type: "image_url", image_url: { url: `data:${image.data.mime};base64,${image.data.data}` } });
}

export function chatMessages(request: Pick<CompleteRequest, "system" | "messages">): Result<ChatCompletionMessageParam[]> {
  const messages: ChatCompletionMessageParam[] = [];
  if (request.system !== undefined && request.system !== "") messages.push({ role: "system", content: request.system });
  for (const message of request.messages) {
    if (typeof message.content === "string") { messages.push({ role: message.role, content: message.content }); continue; }
    if (message.role === "assistant") {
      const content = message.content.flatMap(block => block.type === "text" && block.text.trim() !== "" ? [block.text] : []).join("\n");
      const toolCalls = message.content.flatMap((block): ChatCompletionMessageToolCall[] => block.type === "tool_use"
        ? [{ type: "function", id: block.id, function: { name: block.name, arguments: JSON.stringify(block.input) } }] : []);
      if (toolCalls.length > 0) messages.push({ role: "assistant", content: content !== "" ? content : null, tool_calls: toolCalls });
      else if (content !== "") messages.push({ role: "assistant", content });
      continue;
    }
    const parts: ChatCompletionContentPart[] = [];
    for (const block of message.content) {
      if (block.type === "text") parts.push({ type: "text", text: block.text });
      else if (block.type === "image") {
        const part = imagePart(block);
        if (!part.ok) return part;
        parts.push(part.data);
      } else if (block.type === "tool_result") {
        const texts: string[] = [];
        if (typeof block.content === "string") texts.push(block.content);
        else for (const item of block.content ?? []) {
          if (item.type === "text") texts.push(item.text);
          else if (item.type === "image") {
            const part = imagePart(item);
            if (!part.ok) return part;
            parts.push(part.data);
          }
        }
        const output = texts.join("\n");
        messages.push({ role: "tool", tool_call_id: block.tool_use_id, content: block.is_error === true ? `Error: ${output}` : output });
      }
    }
    if (parts.length === 0) continue;
    const texts = parts.flatMap(part => part.type === "text" ? [part.text] : []);
    messages.push({ role: "user", content: texts.length === parts.length ? texts.join("\n") : parts });
  }
  return ok(messages);
}

const toolDelta = z.object({
  index: z.number().int().nonnegative(),
  id: z.string().nullish(),
  function: z.object({ name: z.string().nullish(), arguments: z.string().nullish() }).nullish(),
});
const chunkShape = z.object({
  choices: z.array(z.object({
    delta: z.object({ content: z.string().nullish(), refusal: z.string().nullish(), tool_calls: z.array(toolDelta).nullish() }).nullish(),
    finish_reason: z.string().nullish(),
  })).nullish(),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
    prompt_tokens_details: z.object({ cached_tokens: z.number().int().nonnegative().nullish() }).nullish(),
    completion_tokens_details: z.object({ reasoning_tokens: z.number().int().nonnegative().nullish() }).nullish(),
  }).nullish(),
  error: z.object({ message: z.string() }).nullish(),
});
const toolInput = z.record(z.string(), z.unknown());

type Call = { id: string; name: string; args: string };

const failed = (content: Turn["content"], completion: string, usage: Turn["usage"]): Turn =>
  ({ content, stop: "error", completion, ...(usage !== undefined ? { usage, inputTokens: usage.input } : {}) });

function toolUses(calls: Map<number, Call>): Result<Turn["content"]> {
  const seen = new Set<string>();
  const blocks: Turn["content"] = [];
  for (const [, call] of [...calls].sort(([a], [b]) => a - b)) {
    if (call.id === "" || call.name === "" || seen.has(call.id)) return fail("openrouter returned a tool call without a unique id and name; no tools were run.");
    seen.add(call.id);
    let parsed: unknown;
    try { parsed = call.args.trim() === "" ? {} : JSON.parse(call.args); }
    catch { return fail(`openrouter returned invalid arguments for ${call.name}; no tools were run.`); }
    const input = toolInput.safeParse(parsed);
    if (!input.success || Array.isArray(parsed)) return fail(`openrouter returned invalid arguments for ${call.name}; no tools were run.`);
    blocks.push({ type: "tool_use", id: call.id, name: call.name, input: input.data, caller: { type: "direct" } });
  }
  return ok(blocks);
}

export async function readChatStream(stream: AsyncIterable<unknown>, onText: (text: string) => void, started: () => void): Promise<Turn> {
  const calls = new Map<number, Call>();
  let text = "", refusal = "", finish: string | null = null, problem: string | null = null;
  let usage: Turn["usage"];
  for await (const raw of stream) {
    started();
    const chunk = chunkShape.safeParse(raw);
    if (!chunk.success) { problem = "openrouter sent an unreadable stream chunk; no tools were run."; break; }
    const { choices, usage: reported, error } = chunk.data;
    if (reported !== null && reported !== undefined) {
      usage = { input: reported.prompt_tokens, output: reported.completion_tokens,
        cachedInput: reported.prompt_tokens_details?.cached_tokens ?? undefined,
        reasoning: reported.completion_tokens_details?.reasoning_tokens ?? undefined };
    }
    if (error !== null && error !== undefined) { problem = `openrouter: ${error.message}`; break; }
    const choice = choices?.[0];
    if (choice === undefined) continue;
    if (choice.finish_reason !== null && choice.finish_reason !== undefined) finish = choice.finish_reason;
    const delta = choice.delta;
    if (delta === null || delta === undefined) continue;
    if (typeof delta.content === "string" && delta.content !== "") { text += delta.content; onText(delta.content); }
    if (typeof delta.refusal === "string" && delta.refusal !== "") { refusal += delta.refusal; onText(delta.refusal); }
    for (const update of delta.tool_calls ?? []) {
      const call = calls.get(update.index) ?? { id: "", name: "", args: "" };
      const id = update.id ?? "", name = update.function?.name ?? "";
      if (call.id === "" && id !== "") call.id = id;
      if (call.name === "" && name !== "") call.name = name;
      call.args += update.function?.arguments ?? "";
      calls.set(update.index, call);
    }
  }
  const content: Turn["content"] = [];
  if (text !== "") content.push({ type: "text", text, citations: null });
  if (refusal !== "") content.push({ type: "text", text: refusal, citations: null });
  if (problem !== null) return failed(content, problem, usage);
  const withUsage = usage !== undefined ? { usage, inputTokens: usage.input } : {};
  if (refusal !== "" || finish === "content_filter") return { content, stop: "refusal", completion: finish ?? "refusal", ...withUsage };
  if (finish === "length") return { content, stop: "limit", completion: "length", ...withUsage };
  if (calls.size > 0 && (finish === null || finish === "tool_calls" || finish === "stop")) {
    const tools = toolUses(calls);
    if (!tools.ok) return failed(content, tools.error, usage);
    return { content: [...content, ...tools.data], stop: "tool_use", completion: finish ?? "tool_calls", ...withUsage };
  }
  if (finish === "stop" && calls.size === 0) return { content, stop: "end", completion: "completed", ...withUsage };
  return failed(content, finish === null ? "openrouter stream ended without a finish reason" : `openrouter finished with ${finish}`, usage);
}

const modelList = z.object({
  data: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/~-]*$/),
    context_length: z.number().nullish(),
    top_provider: z.object({ max_completion_tokens: z.number().nullish() }).nullish(),
    supported_parameters: z.array(z.string()).nullish(),
  }).loose()),
});

const outputLimits = new Map<string, number>();

export function openrouter(key: string, options: { recovery: RecoveryPolicy; retry: Pick<RetryOptions, "backoffMs"> | null }): Provider {
  const client = new OpenAI({ apiKey: key, baseURL: OPENROUTER_BASE_URL, adminAPIKey: null, organization: null, project: null,
    maxRetries: 0, fetchOptions: { redirect: "error" }, defaultHeaders: { "x-api-key": null, "api-key": null, "X-Title": "orca" } });
  return {
    name: "openrouter",
    async complete(req) {
      const messages = chatMessages(req);
      if (!messages.ok) return failed([], messages.error, undefined);
      const cap = outputLimits.get(req.model);
      const tools = req.tools.map((tool): ChatCompletionFunctionTool => ({
        type: "function", function: { name: tool.name, parameters: { ...tool.input_schema },
          ...(tool.description !== undefined ? { description: tool.description } : {}) },
      }));
      const body: ChatCompletionCreateParamsStreaming = {
        model: req.model, messages: messages.data, stream: true, stream_options: { include_usage: true },
        max_tokens: cap !== undefined && cap > 0 ? Math.min(req.maxTokens, cap) : req.maxTokens,
        ...(tools.length > 0 ? { tools } : {}),
      };
      return providerRequest(options.recovery, async (started, scope) => {
        const active = scope === undefined ? client
          : client.withOptions({ fetch: (url, init) => scope.fetch(url, { ...init, signal: scope.signal }), maxRetries: 0, logLevel: "off" });
        const stream = await active.chat.completions.create(body, { signal: scope?.signal ?? req.signal, maxRetries: 0 });
        return readChatStream(stream, req.onText, started);
      }, { signal: req.signal, what: "openrouter", model: req.model, notice: req.onNotice, ...(options.retry ?? {}) });
    },
    async models() {
      const response = await client.get<unknown>("/models", { query: { supported_parameters: "tools" }, signal: AbortSignal.timeout(15_000) });
      const listed = modelList.safeParse(response);
      if (!listed.success) throw new Error("openrouter returned an invalid model list.");
      const models = listed.data.data.filter(model => model.supported_parameters === null || model.supported_parameters === undefined || model.supported_parameters.includes("tools"));
      rememberCatalogLimits(models.map(model => [model.id, model.context_length]));
      for (const model of models) {
        const most = model.top_provider?.max_completion_tokens;
        if (typeof most === "number" && Number.isSafeInteger(most) && most > 0) outputLimits.set(model.id, most);
      }
      return models.map(model => model.id);
    },
  };
}
