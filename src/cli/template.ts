export function pluginTemplate(name: string): Record<string, string> {
  const tool = name.replaceAll("-", "_");
  return {
    "index.ts": `import type { Plugin } from "orca/plugin";

const plugin: Plugin = {
  name: "${name}",
  description: "What ${name} adds, in one line.",
  tools: [{
    roles: ["orchestrator", "worker"],
    replaces: false,
    tool: {
      parallel: () => true,
      spec: { name: "${tool}", description: "What the tool does and when to use it.", input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
      async run(input, ctx) {
        const dir = await ctx.runtime.agents();
        return \`${tool}: \${String(input.text)} (\${dir.length} subagents in \${ctx.conversation})\`;
      },
    },
  }],
  prompt: [],
  skills: [],
  storage: [],
  hooks: { beforeTool: [], afterTool: [], beforeRequest: [], onInput: [] },
  guard: [],
  retention: [],
  provides: [],
  uses: [],
  emits: [],
  on: [],
  bundles: [],
  ui: null,
  background: null,
};

export default plugin;
`,
    [`${name}.test.ts`]: `import { expect, test } from "bun:test";
import plugin from "./index";

test("${name} loads with its tool", () => {
  expect(plugin.name).toBe("${name}");
  expect(plugin.tools.map(t => t.tool.spec.name)).toEqual(["${tool}"]);
});
`,
    "README.md": `# ${name}\n\nWhat it adds and why. See the orca-plugin skill for every slot.\n`,
  };
}

const pascal = (name: string): string => name.split("-").map(part => part.slice(0, 1).toUpperCase() + part.slice(1)).join("");

export function manifestTemplate(name: string): Record<string, string> {
  const tool = name.replaceAll("-", "_");
  const manifest = {
    name, version: "0.1.0", description: `What ${name} adds, in one line.`, main: "main.ts",
    contributes: {
      tools: [{ name: tool, roles: ["orchestrator", "worker"], description: "What the tool does and when to use it.", parallel: true,
        input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, view: { label: [`${tool}({text})`], fold: null } }],
    },
  };
  return {
    "plugin.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "main.ts": `import type { Activate } from "orca/host";
import type { ${pascal(name)}Contract } from "./contract";

export const activate: Activate<${pascal(name)}Contract> = async host => {
  host.tool("${tool}", async (input, caller) => ({ ok: true, text: \`${tool}: \${input.text} (from \${caller.agent})\`, view: null }));
};
`,
    [`${name}.test.ts`]: `import { expect, test } from "bun:test";
import { createConversation, loadManifestPlugin, toolContext, unwrap } from "orca/plugin/testing";

test("${name} answers its tool through the plugin host", async () => {
  const chat = await createConversation(import.meta.dir, "t");
  const plugin = unwrap(await loadManifestPlugin(import.meta.dir, chat.id));
  const run = await plugin.tool("${tool}", { text: "hi" }, toolContext(chat.id, import.meta.dir));
  expect(run.content).toBe("${tool}: hi (from orchestrator)");
});
`,
    "README.md": `# ${name}\n\nWhat it adds and why. plugin.json declares it; main.ts activates it. See the orca-plugin skill.\n`,
  };
}
