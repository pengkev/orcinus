import { z, definePlugin, type Plugin } from "orca/plugin";

await Bun.sleep(z.coerce.number().catch(0).parse(process.env.FRAGILE_LOAD_MS));

const never = new Promise<never>(() => undefined);

const plugin: Plugin = definePlugin({
  name: "fragile",
  description: "Fragile: misbehaves on request (a stray rejection, a stray throw, a spin that never ends, a call that never answers, slow and silent hooks, a slow load).",
  tools: [{
    roles: ["orchestrator", "worker"],
    replaces: false,
    tool: {
      parallel: () => false,
      spec: { name: "fragile", description: "Misbehave: stray leaves a rejection and a throw behind, spin blocks the process, wait never answers, anything else answers ok.",
        input_schema: { type: "object", properties: { action: { type: "string" }, check: { type: "string" } }, required: [] } },
      async run(input) {
        if (input.action === "stray") {
          void Promise.reject(new Error("fragile left this rejection behind"));
          setTimeout(() => { throw new Error("fragile threw this outside a handler"); }, 0);
          await Bun.sleep(50);
          return "strayed";
        }
        if (input.action === "wait") await never;
        let spins = 0;
        while (input.action === "spin" && Date.now() > 0) spins++;
        return spins === 0 ? "ok" : "spun";
      },
    },
  }],
  prompt: [], skills: [], storage: [],
  hooks: {
    beforeTool: [async call => {
      if (call.name === "fragile" && call.input.check === "slow") await Bun.sleep(400);
      if (call.name === "fragile" && call.input.check === "never") await never;
      return { action: "run", input: call.input };
    }],
    afterTool: [], beforeRequest: [], onInput: [],
  },
  guard: [], bundles: [], retention: [], provides: [], uses: [], emits: [], on: [], ui: null, background: null,
});

export default plugin;
