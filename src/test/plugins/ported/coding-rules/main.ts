import { join } from "node:path";
import { parseJson, withStorageLock, writeAtomic, z } from "orca/plugin";
import type { Activate } from "orca/host";
import type { CodingRulesContract } from "./contract";

export const TYPESCRIPT = "typescript-rules";
export const TESTING = "testing-rules";
const RULES = [TYPESCRIPT, TESTING];

const typescriptExtensions = new Set(["ts", "tsx", "mts", "cts", "js", "jsx"]);
const otherCodeExtensions = new Set([
  "mjs", "cjs", "py", "pyi", "rb", "go", "rs", "java", "kt", "kts", "scala", "swift", "m", "mm", "c", "h", "cc", "cpp", "cxx", "hpp", "hh",
  "cs", "fs", "php", "pl", "lua", "sh", "bash", "zsh", "fish", "ps1", "sql", "dart", "ex", "exs", "erl", "hs", "ml", "clj", "cljs", "r",
  "jl", "zig", "nim", "vue", "svelte", "astro", "groovy", "elm", "sol",
]);

export function requiredRules(path: string): string[] {
  const name = path.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return [];
  const extension = name.slice(dot + 1).toLowerCase();
  if (typescriptExtensions.has(extension)) return [TESTING, TYPESCRIPT];
  return otherCodeExtensions.has(extension) ? [TESTING] : [];
}

const State = z.object({ loaded: z.array(z.string()) });

async function loadedRules(file: string): Promise<string[]> {
  const json = parseJson(await Bun.file(file).text().catch(() => ""));
  const state = json.ok ? State.safeParse(json.data) : null;
  return state?.success === true ? state.data.loaded : [];
}

export const activate: Activate<CodingRulesContract> = async host => {
  const folder = await host.data("conversation");
  const fileOf = (agent: string): string | null => folder.ok ? join(folder.data, `${agent.replace(/[^\w-]/g, "_")}.json`) : null;

  host.on("core/tool.before", async ({ tool, input, caller }) => {
    const required = typeof input.path === "string" ? requiredRules(input.path) : [];
    const file = fileOf(caller.agent);
    const loaded = file === null ? [] : await loadedRules(file);
    const missing = required.filter(rule => !loaded.includes(rule));
    if (missing.length === 0) return { action: "allow" };
    const calls = missing.map(rule => `skill({name: "${rule}"})`).join(" and ");
    return { action: "block", reason: `load the testing-rules skill (and typescript-rules for .ts/.tsx/.js/.jsx) before writing code: run ${calls}, follow the rules, then retry this ${tool}.` };
  });

  host.on("core/tool.after", async ({ input, ok, caller }) => {
    const name = input.name, file = fileOf(caller.agent);
    if (!ok || typeof name !== "string" || !RULES.includes(name) || file === null) return { action: "keep" };
    await withStorageLock(`${file}.lock`, async () => {
      const loaded = await loadedRules(file);
      if (!loaded.includes(name)) await writeAtomic(file, JSON.stringify({ loaded: [...loaded, name] }));
    }).catch(() => undefined);
    return { action: "keep" };
  });
};
