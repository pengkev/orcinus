import { pluginData } from "../bubbles";
import { put } from "../inbox";
import { listRuns, live } from "../runner/runs";
import { remoteLinks } from "../host/remote";
import type { BackgroundContext, Links } from "./types";

export function linksFor(conversation: string, from: string): Links {
  return remoteLinks(conversation, from);
}

export function backgroundContext(conversation: string, plugin: string, directory: string, links: Links = linksFor(conversation, plugin)): BackgroundContext {
  const send = async (to: string, text: string): Promise<void> => { await put(conversation, to, plugin, text, { images: [], delivery: "steer" }); };
  return {
    plugin, conversation, directory,
    data: scope => pluginData(conversation, plugin, scope),
    links,
    notify: text => send("orchestrator", text),
    async tell(agent, text) {
      const run = (await listRuns(conversation)).find(r => r.agent === agent);
      await send(agent === "orchestrator" || (run !== undefined && live(run)) ? agent : "orchestrator", agent === "orchestrator" || (run !== undefined && live(run)) ? text : `(for ${agent}, which is not running) ${text}`);
    },
    agents: async () => {
      const { toInfo } = await import("../runner/runtime");
      return (await listRuns(conversation)).filter(r => r.agent !== "orchestrator").map(toInfo);
    },
  };
}
