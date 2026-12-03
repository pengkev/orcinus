import type { ProviderName } from "../auth";

export function providerFor(model: string): ProviderName {
  if (model.includes("/")) return "openrouter";
  return model.startsWith("claude") ? "anthropic" : "openai";
}
