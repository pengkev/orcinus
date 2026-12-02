import { join } from "node:path";
import type { LoopHooks } from "../loop/hooks";
import { rolePrompt } from "../prompt";
import type { GuardRule } from "../tools/bash/guard";
import { CORE_TOOLS, type Tool } from "../tools/registry";
import { coreTools } from "../tools/mount";
import type { Role } from "../types";
import { enabledOf, hostRegistry, remoteContext, remoteHooks, remoteTool } from "../host/remote";
import type { RegistryPlugin } from "../host/plugin";
import type { PluginProblem } from "./loader";
import type { Bundle } from "./types";
import { fail, ok, type Result } from "../../config";

export const BUILTIN_BUNDLES: Bundle[] = [
  { name: "orchestrator", role: "orchestrator", prompt: rolePrompt("orchestrator"), plugins: ["*"] },
  { name: "worker", role: "worker", prompt: rolePrompt("worker"), plugins: ["*"] },
];

export type Assembled = {
  bundle: Bundle;
  plugins: RegistryPlugin[];
  tools: Tool[];
  system: string;
  hooks: LoopHooks;
  guard: GuardRule[];
  skills: string[];
  problems: PluginProblem[];
};

export type AssembleInput = { conversation: string; agent: string; bundle: string; branch: string | null; cwd: string; directory: string; trusted: boolean };

export async function assemble(input: AssembleInput): Promise<Result<Assembled>> {
  const registry = await hostRegistry(input.conversation);
  const problems: PluginProblem[] = registry.ok ? [...registry.data.problems] : [{ name: "host", dir: "", problem: registry.error }];
  const enabled = registry.ok ? enabledOf(registry.data) : [];
  for (const plugin of enabled) for (const problem of plugin.problems) problems.push({ name: plugin.name, dir: plugin.dir, problem });
  const bundles = [...BUILTIN_BUNDLES, ...enabled.flatMap(p => p.manifest.contributes.bundles)];
  const name = input.bundle === "reviewer" && !bundles.some(b => b.name === "reviewer") ? "worker" : input.bundle;
  const bundle = bundles.find(b => b.name === name);
  if (bundle === undefined) return fail(`no bundle ${input.bundle}; known: ${bundles.map(b => b.name).join(", ")}`);
  const used = bundle.plugins.includes("*") ? enabled : enabled.filter(p => bundle.plugins.includes(p.name));
  const role: Role = bundle.role;

  const tools = new Map<string, { tool: Tool; owner: string }>();
  for (const name of CORE_TOOLS[role]) {
    const tool = coreTools[name];
    if (tool !== undefined) tools.set(name, { tool, owner: "core" });
  }
  for (const plugin of used) {
    for (const entry of plugin.manifest.contributes.tools) {
      if (!entry.roles.includes(role)) continue;
      const existing = tools.get(entry.name);
      if (existing !== undefined && existing.owner !== "core") { problems.push({ name: plugin.name, dir: plugin.dir, problem: `tool ${entry.name} is already provided by ${existing.owner}` }); continue; }
      if (existing !== undefined && !entry.replaces) { problems.push({ name: plugin.name, dir: plugin.dir, problem: `tool ${entry.name} would replace a core tool without replaces: true` }); continue; }
      tools.set(entry.name, { tool: remoteTool(input.conversation, plugin.name, entry), owner: plugin.name });
    }
  }

  const hooks = remoteHooks(input.conversation, used, role, plugin => remoteContext(input.conversation, plugin, input.agent, role, input.branch, input.cwd));
  const additions = used.flatMap(plugin => [...new Set(plugin.manifest.contributes.prompt.filter(p => p.role === role).map(p => p.text))].map(text => `[${plugin.name}] ${text}`));
  const storage = used.flatMap(plugin => plugin.manifest.contributes.storage.map(s => `- ${plugin.name} (${s.scope}): ${s.about}`));
  const roster = used.map(plugin => `- ${plugin.name}: ${plugin.manifest.description}`);
  const system = [bundle.prompt,
    ...(roster.length > 0 ? [`Plugins on in this bubble (${roster.length}; the user turns them on or off with Ctrl+P):`, ...roster] : []),
    ...(additions.length > 0 ? ["Plugin instructions:", ...additions] : []), ...(storage.length > 0 ? ["Plugin data under $ORCA_DATA:", ...storage] : [])].join("\n\n");
  const skills = used.flatMap(plugin => plugin.manifest.contributes.skills.map(skill => join(plugin.dir, skill)));
  return ok({ bundle, plugins: used, tools: [...tools.values()].map(t => t.tool), system, hooks, guard: [], skills, problems });
}
