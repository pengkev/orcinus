import { join } from "node:path";
import { errorMessage, parseJson, z, type Result } from "orca/plugin";
import type { Activate, Caller, Row, Section, Tone, ToolReply } from "orca/host";
import type { TaskInput, TasksContract } from "./contract";
import { changeTasks, openForBranch, readTasks, settled, taskLine, wouldCycle, type Task, type TaskChange, type TaskStatus } from "./store";

const PullRequest = z.object({ state: z.string(), url: z.string(), headRefName: z.string() });
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const tones: Record<TaskStatus, Tone> = { queued: "dim", working: "normal", waiting: "warn", "pr open": "good", merged: "good", closed: "dim" };
const now = (): string => new Date().toISOString();

const reply = (result: Result<string>): ToolReply => {
  const text = result.ok ? result.data : `refused: ${result.error}`;
  return { ok: true, text, view: { summary: text.split("\n")[0] ?? "", failed: text.startsWith("refused"), fold: null } };
};
const refuse = (reason: string): TaskChange<string> => ({ tasks: null, result: `refused: ${reason}` });

async function gh(args: string[], signal: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn(["gh", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", signal });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  } catch (error) { return { code: 127, stdout: "", stderr: errorMessage(error) }; }
}

function target(tasks: Task[], input: TaskInput, caller: Caller): Task | string {
  const task = input.task !== null ? tasks.find(t => t.number === input.task) : caller.branch !== null ? openForBranch(tasks, caller.branch) ?? undefined : undefined;
  if (task === undefined) return input.task === null ? "name the task (task: 3)" : `no task #${String(input.task)}`;
  if (caller.role !== "orchestrator" && task.branch !== caller.branch) return `#${String(task.number)} is not this branch's task`;
  return task;
}

function dependencies(tasks: Task[], self: number, deps: number[]): number[] | string {
  if (deps.some(n => n === self || !tasks.some(t => t.number === n))) return "depends_on names an unknown task or the task itself";
  const unique = [...new Set(deps)];
  return wouldCycle(tasks, self, unique) ? "depends_on would make a cycle" : unique;
}

const next = (tasks: Task[]): number => tasks.reduce((max, t) => Math.max(max, t.number), 0) + 1;

function create(tasks: Task[], input: TaskInput): TaskChange<string> {
  const name = input.name?.trim() ?? "";
  if (name.length === 0) return refuse("a task needs a name");
  const number = next(tasks);
  const deps = dependencies(tasks, number, input.depends_on ?? []);
  if (typeof deps === "string") return refuse(deps);
  const branch = input.branch?.trim() ?? "";
  const task: Task = { number, id: crypto.randomUUID(), name, summary: input.summary?.trim() ?? "", branch: branch.length > 0 ? branch : null,
    status: "queued", pr: null, dependsOn: deps, created: now(), updated: now(), notes: [] };
  return { tasks: [...tasks, task], result: `created ${taskLine(task)}` };
}

function update(tasks: Task[], input: TaskInput, caller: Caller): TaskChange<string> {
  const task = target(tasks, input, caller);
  if (typeof task === "string") return refuse(task);
  const changed: Task = { ...task, updated: now(), status: input.status ?? task.status, summary: input.summary?.trim() ?? task.summary };
  const note = input.notes?.trim() ?? "";
  if (note.length > 0) changed.notes = [...task.notes, `${changed.updated.slice(0, 16)} ${caller.agent}: ${note}`];
  if (input.depends_on !== null) {
    const deps = dependencies(tasks, task.number, input.depends_on);
    if (typeof deps === "string") return refuse(deps);
    changed.dependsOn = deps;
  }
  return { tasks: tasks.map(t => t.number === task.number ? changed : t), result: `updated ${taskLine(changed)}` };
}

async function linkPR(dir: string, input: TaskInput, caller: Caller): Promise<Result<string>> {
  const repo = input.repository?.trim() ?? "", number = input.number;
  if (!REPO.test(repo) || number === null) return { ok: false, error: "pr needs repository (owner/repo) and number" };
  const current = await readTasks(dir);
  if (!current.ok) return current;
  const before = target(current.data, input, caller);
  if (typeof before === "string") return { ok: false, error: before };
  const view = await gh(["pr", "view", String(number), "--repo", repo, "--json", "state,url,headRefName"], caller.signal);
  if (view.code !== 0) return { ok: false, error: `gh pr view failed: ${view.stderr.trim().split("\n")[0] ?? `exit ${String(view.code)}`}` };
  const json = parseJson(view.stdout);
  const parsed = json.ok ? PullRequest.safeParse(json.data) : null;
  if (parsed?.success !== true) return { ok: false, error: "gh pr view printed no PR JSON" };
  const pr = parsed.data;
  if (before.branch !== null && pr.headRefName !== before.branch) return { ok: false, error: `PR #${String(number)} is on ${pr.headRefName}, task #${String(before.number)} on ${before.branch}` };
  const status: TaskStatus = pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : "pr open";
  return changeTasks(dir, (tasks): TaskChange<string> => {
    const task = tasks.find(t => t.number === before.number);
    if (task === undefined) return refuse(`no task #${String(before.number)}`);
    const linked: Task = { ...task, branch: task.branch ?? pr.headRefName, pr: { repo, number, url: pr.url }, status, updated: now() };
    return { tasks: tasks.map(t => t.number === task.number ? linked : t), result: `linked ${taskLine(linked)}` };
  });
}

export function outline(tasks: Task[]): Row[] {
  const known = new Set(tasks.map(t => t.number));
  const parent = (t: Task): number | null => t.dependsOn.filter(n => known.has(n)).sort((a, b) => a - b)[0] ?? null;
  const children = (of: number | null): Task[] => tasks.filter(t => parent(t) === of).sort((a, b) => a.number - b.number);
  const rows: Row[] = [];
  const walk = (task: Task, lead: string, branch: string): void => {
    const others = task.dependsOn.filter(n => n !== parent(task)).map(n => `+#${String(n)}`);
    const info = [task.pr === null ? "" : `PR #${String(task.pr.number)}`, ...others, task.branch ?? ""].filter(s => s.length > 0).join(" ");
    rows.push({ id: String(task.number), name: `${lead}${branch}#${String(task.number)} ${task.name}`, status: task.status, info, tone: tones[task.status] });
    const kids = children(task.number);
    kids.forEach((kid, i) => { walk(kid, branch === "" ? lead : `${lead}${branch === "└─ " ? "   " : "│  "}`, i === kids.length - 1 ? "└─ " : "├─ "); });
  };
  for (const root of children(null)) walk(root, "", "");
  return rows;
}

function details(tasks: Task[], id: string): Section[] {
  const task = tasks.find(t => String(t.number) === id);
  if (task === undefined) return [];
  const unblocks = tasks.filter(t => t.dependsOn.includes(task.number)).map(t => `#${String(t.number)} ${t.name}`);
  return [
    { title: `#${String(task.number)} ${task.name}`, lines: task.summary.length > 0 ? task.summary.split("\n") : ["(no summary)"] },
    { title: "Record", lines: [`status ${task.status}`, `branch ${task.branch ?? "none"}`, `id ${task.id}`, `created ${task.created}`, `updated ${task.updated}`] },
    { title: "Depends on", lines: [task.dependsOn.length > 0 ? task.dependsOn.map(n => `#${String(n)}`).join(", ") : "nothing", `Unblocks: ${unblocks.length > 0 ? unblocks.join(", ") : "nothing"}`] },
    { title: "PR", lines: [task.pr === null ? "none" : `${task.pr.repo}#${String(task.pr.number)} ${task.pr.url}`] },
    { title: "Notes", lines: task.notes.length > 0 ? task.notes : ["none"] },
  ];
}

export const activate: Activate<TasksContract> = async host => {
  const folder = await host.data("conversation");
  if (!folder.ok) return;
  const dir = join(folder.data, "tasks");
  const all = async (): Promise<Task[]> => { const tasks = await readTasks(dir); return tasks.ok ? tasks.data : []; };

  host.tool("task", async (input, caller) => {
    if (input.action === "list") {
      const tasks = await readTasks(dir);
      return reply(tasks.ok ? { ok: true, data: tasks.data.length === 0 ? "no tasks" : tasks.data.map(taskLine).join("\n") } : tasks);
    }
    if ((input.action === "create" || input.action === "close") && caller.role !== "orchestrator") return reply({ ok: false, error: `only the orchestrator can ${input.action} tasks` });
    switch (input.action) {
      case "create": {
        const created = reply(await changeTasks(dir, tasks => create(tasks, input)));
        return { ...created, view: created.view === null ? null : { ...created.view, fold: input.name } };
      }
      case "update": return reply(await changeTasks(dir, tasks => update(tasks, input, caller)));
      case "close": return reply(await changeTasks(dir, tasks => update(tasks, { ...input, status: "closed" }, caller)));
      case "pr": return reply(await linkPR(dir, input, caller));
    }
  });

  host.on("core/tool.after", async call => {
    const branch = typeof call.input.branch === "string" ? call.input.branch.trim() : "";
    if (call.input.action !== "spawn" || !call.ok || branch.length === 0) return { action: "keep" };
    const brief = typeof call.input.brief === "string" ? call.input.brief : "";
    const name = (brief.split("\n").find(l => l.trim().length > 0) ?? branch).trim().replace(/^#+\s*/, "").slice(0, 80);
    const recorded = await changeTasks(dir, (tasks): TaskChange<null> => {
      const open = openForBranch(tasks, branch);
      if (open !== null) return { tasks: open.status === "working" ? null : tasks.map(t => t === open ? { ...t, status: "working", updated: now() } : t), result: null };
      return { tasks: [...tasks, { number: next(tasks), id: crypto.randomUUID(), name, summary: "", branch, status: "working", pr: null, dependsOn: [], created: now(), updated: now(), notes: [] }], result: null };
    });
    return recorded.ok ? { action: "keep" } : { action: "append", text: `\n(tasks: could not record the task: ${recorded.error})` };
  });

  host.command("close", async ([id]) => {
    const closed = await changeTasks(dir, (tasks): TaskChange<boolean> => {
      const task = tasks.find(t => String(t.number) === id);
      if (task === undefined || settled(task)) return { tasks: null, result: false };
      return { tasks: tasks.map(t => t === task ? { ...t, status: "closed", updated: now() } : t), result: true };
    });
    return closed.ok ? { ok: true, data: closed.data ? `closed task #${id ?? ""}` : `task #${id ?? ""} is already settled` } : closed;
  });

  host.tab("tasks", { rows: async () => outline(await all()), details: async row => details(await all(), row) });
  host.status("tasks", async () => { const tasks = await readTasks(dir); return tasks.ok ? tasks.data.filter(t => !settled(t)).length : null; });
  host.on("core/memory.collect", async () => {
    const tasks = await readTasks(dir);
    return { title: "Tasks", text: tasks.ok ? tasks.data.filter(t => !settled(t)).map(t => `- ${taskLine(t)}`).join("\n") : `(tasks unreadable: ${tasks.error})` };
  });
  host.on("core/retention.settled", async () => ({ items: (await all()).filter(settled).map(task => ({ id: String(task.number), at: task.updated, path: null })) }));
  host.on("core/retention.purge", async ({ ids }) => {
    await changeTasks(dir, (tasks): TaskChange<null> => {
      const left = tasks.filter(task => !settled(task) || !ids.includes(String(task.number)));
      return { tasks: left.length === tasks.length ? null : left, result: null };
    });
    return null;
  });
};
