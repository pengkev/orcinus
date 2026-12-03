import { readFile, stat } from "node:fs/promises";
import { pluginData } from "../core/bubbles";
import { readConversation } from "../core/conversations";
import { countLabel } from "../core/host/manifest";
import type { RegistryPlugin } from "../core/host/plugin";
import { StoredViewRecord, type StoredView, type UiAsk } from "../core/host/protocol";
import { enabledOf, hostRegistry, remoteLinks, runPluginCommand, tabAction, tabDetails, tabRows } from "../core/host/remote";
import { viewsFile } from "../core/host/where";
import type { Frontend } from "../core/host/client";
import { parseJson } from "../config";
import type { EventDisplay, Fold, PluginContext, PluginUi, UiHost } from "../core/plugins/types";
import { setToolViews } from "../core/toolview";
import { CORE_FOLDS } from "./view";

export type BoundUi = { name: string; ui: PluginUi; ctx: PluginContext };

export function frontendOf(host: UiHost): Frontend {
  return async (ask: UiAsk): Promise<unknown> => {
    switch (ask.kind) {
      case "note": host.note(ask.text); return null;
      case "confirm": return host.confirm(ask.question);
      case "input": return host.input(ask.prompt, ask.initial);
      case "pick": return host.pick(ask.title, ask.options, { current: ask.opts.current, digits: ask.opts.digits });
      case "say": await host.say(ask.text); return null;
      case "open": await host.open(ask.path); return null;
      case "attach": await host.attach(ask.attach); return null;
    }
  };
}

function proxyUi(conversation: string, plugin: RegistryPlugin): PluginUi {
  const c = plugin.manifest.contributes;
  return {
    tabs: c.tabs.map(tab => ({
      id: tab.id, title: tab.title, chord: tab.chord,
      rows: () => tabRows(conversation, plugin.name, tab.id),
      details: row => tabDetails(conversation, plugin.name, tab.id, row),
      actions: tab.actions.map(action => ({ key: action.key, label: action.label, run: (row, host) => tabAction(conversation, plugin.name, tab.id, action.key, row, frontendOf(host)) })),
    })),
    counts: c.status.map(status => ({ id: status.id, count: async () => null, label: n => countLabel(status.one, status.many, n) })),
    commands: c.commands.map(command => ({
      name: command.name, description: command.description,
      run: async (args, host) => {
        const ran = await runPluginCommand(conversation, plugin.name, command.name, args, frontendOf(host));
        if (!ran.ok) throw new Error(ran.error);
      },
    })),
    toolLines: {},
    folds: {},
  };
}

export class ToolViews {
  private size = 0;
  private readonly views = new Map<string, StoredView>();
  constructor(private readonly file: string) {}

  async refresh(): Promise<boolean> {
    const info = await stat(this.file).catch(() => null);
    if (info === null || info.size === this.size) return false;
    const text = await readFile(this.file, "utf8").catch(() => "");
    const shrank = info.size < this.size;
    const added = shrank ? text : Buffer.from(text).subarray(this.size).toString("utf8");
    if (shrank) this.views.clear();
    this.size = Buffer.byteLength(text);
    for (const line of added.split("\n")) {
      if (line.length === 0) continue;
      const raw = parseJson(line);
      const view = raw.ok ? StoredViewRecord.safeParse(raw.data) : null;
      if (view === null || !view.success) continue;
      const known = this.views.get(view.data.id);
      this.views.set(view.data.id, known === undefined ? view.data : { ...view.data, label: view.data.label ?? known.label });
    }
    return true;
  }

  get(id: string): StoredView | undefined { return this.views.get(id); }
}

export type LoadedUis = { uis: BoundUi[]; folds: Map<string, Fold>; problems: string[]; active: string[]; displays: Map<string, EventDisplay<unknown>>; views: ToolViews; plugins: RegistryPlugin[] };

export async function loadUis(conversation: string): Promise<LoadedUis> {
  const meta = await readConversation(conversation);
  const directory = meta?.directory ?? "";
  const views = new ToolViews(viewsFile(conversation));
  await views.refresh();
  const folds = new Map<string, Fold>(CORE_FOLDS);
  const registry = await hostRegistry(conversation);
  if (!registry.ok) {
    setToolViews(id => views.get(id), new Map());
    return { uis: [], folds, problems: [`plugins: ${registry.error}`], active: [], displays: new Map(), views, plugins: [] };
  }
  const enabled = enabledOf(registry.data);
  const uis: BoundUi[] = [];
  const labels = new Map<string, string[]>();
  for (const plugin of enabled) {
    const ctx: PluginContext = { plugin: plugin.name, conversation, agent: "user", role: "orchestrator", branch: null, cwd: directory, data: scope => pluginData(conversation, plugin.name, scope), links: remoteLinks(conversation, plugin.name) };
    uis.push({ name: plugin.name, ui: proxyUi(conversation, plugin), ctx });
    for (const tool of plugin.manifest.contributes.tools) {
      if (tool.view === null) continue;
      if (tool.view.label.length > 0) labels.set(tool.name, tool.view.label);
      const fold = tool.view.fold;
      if (fold !== null) folds.set(tool.name, { title: n => countLabel(fold.one, fold.many, n), items: () => [], opens: fold.opens });
    }
  }
  setToolViews(id => views.get(id), labels);
  const problems = [...registry.data.problems.map(p => `plugin ${p.name}: ${p.problem}`), ...enabled.flatMap(p => p.problems.map(problem => `plugin ${p.name}: ${problem}`))];
  return { uis, folds, problems, active: enabled.map(p => p.name), displays: new Map(), views, plugins: registry.data.plugins };
}
