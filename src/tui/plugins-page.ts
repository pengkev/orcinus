import type { RegistryPlugin } from "../core/host/plugin";
import type { PluginProblem } from "../core/plugins";
import type { Row, Section, Tab } from "../core/plugins/types";

export type PluginPages = Map<string, Tab[]>;
const PROBLEM = "problem:";

const pageLabel = (tab: Tab): string => `${tab.title}${tab.chord === null ? "" : ` (Ctrl+${tab.chord.toUpperCase()})`}`;

export function pluginRows(plugins: RegistryPlugin[], problems: PluginProblem[], enabled: string[], pages: PluginPages): Row[] {
  const rows = [...plugins].sort((a, b) => a.name.localeCompare(b.name)).map((plugin): Row => {
    const on = enabled.includes(plugin.name);
    const tabs = pages.get(plugin.name) ?? [];
    return { id: plugin.name, name: plugin.name, status: on ? "on" : "off", info: !on ? "t turns it on" : tabs.length === 0 ? "no page" : tabs.map(pageLabel).join(" · "), tone: on ? "good" : "dim" };
  });
  return [...rows, ...problems.map((p): Row => ({ id: `${PROBLEM}${p.name}`, name: p.name, status: p.problem.startsWith("not approved") ? "approval needed" : "broken", info: p.problem, tone: p.problem.startsWith("not approved") ? "dim" : "bad" }))];
}

export const isProblem = (row: Row | undefined): boolean => row !== undefined && row.id.startsWith(PROBLEM);

export function pluginDetails(plugins: RegistryPlugin[], problems: PluginProblem[], enabled: string[], pages: PluginPages, row: Row): Section[] {
  if (isProblem(row)) {
    const problem = problems.find(p => `${PROBLEM}${p.name}` === row.id);
    return problem === undefined ? [] : [{ title: problem.problem.startsWith("not approved") ? "Approval needed" : "Does not load", lines: [problem.problem, problem.dir] }];
  }
  const plugin = plugins.find(p => p.name === row.id);
  if (plugin === undefined) return [];
  const c = plugin.manifest.contributes, on = enabled.includes(plugin.name), tabs = pages.get(plugin.name) ?? [];
  const events = Object.entries(c.events);
  return [
    { title: plugin.name, lines: [plugin.manifest.description, `${on ? "on" : "off"} for this bubble · ${plugin.source} · ${plugin.shape === "manifest" ? "plugin.json" : "index.ts"} · ${plugin.dir}`] },
    { title: "Pages", lines: !on ? ["turn it on (t) to see its pages"] : tabs.length === 0 ? ["none: it adds tools or background work only"] : [...tabs.map(pageLabel), "enter opens it"] },
    ...(c.tools.length === 0 ? [] : [{ title: "Tools", lines: c.tools.map(t => `${t.name} (${t.roles.join(", ")})`) }]),
    ...(c.commands.length === 0 ? [] : [{ title: "Commands", lines: c.commands.map(command => `/${plugin.name} ${command.name} · orca ${plugin.name} ${command.name}: ${command.description}`) }]),
    ...(c.storage.length === 0 ? [] : [{ title: "Storage", lines: c.storage.map(s => `${s.scope}: ${s.about}`) }]),
    ...(c.services.length + c.hears.length + events.length === 0 ? [] : [{ title: "Links", lines: [
      ...c.services.map(s => `provides ${s.name}: ${s.about}`),
      ...events.map(([name, e]) => `sends ${name}: ${e.about}`),
      ...c.hears.map(event => `listens to ${event}`),
    ] }]),
    ...(c.retention.length === 0 ? [] : [{ title: "Retention", lines: c.retention.map(r => `${r.tab}: archived ${r.archiveAfterDays === null ? "by hand" : `${r.archiveAfterDays} day${r.archiveAfterDays === 1 ? "" : "s"} after it settles`}, removed by orca clean ${r.purgeAfterDays} days later`) }]),
    ...(plugin.problems.length === 0 ? [] : [{ title: "Problems", lines: plugin.problems }]),
  ];
}
