#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, relative } from "node:path";
import { z } from "zod";
import { errorMessage, fail, ok, parseJson, type Result } from "../../config";

type Options = { home: string; homeGiven: boolean; dryRun: boolean; list: boolean };
type FileRewrite = { path: string; count: number };
type ColumnRewrite = { database: string; table: string; column: string; rows: number };
type Plan = { from: string; to: string; prefixes: string[]; files: FileRewrite[]; columns: ColumnRewrite[]; worktrees: string[]; busy: string[] };

const USAGE = "usage: bun run migrate-home [--dry-run] [--list] [--home <dir>]\n  renames <home>/.orca2 to <home>/.orca, rewrites the stored paths and repairs the git worktrees\n  refuses while an agent recorded in it is alive; without --home also while any orca2 process runs\n";
const RECORD_EXTENSIONS = new Set([".json", ".jsonl", ".toml"]);
const SQLITE_EXTENSIONS = new Set([".sqlite", ".db"]);
const SKIPPED_TOP = new Set(["worktrees", "plugins", "plugin-drafts", "skills"]);
const SKIPPED_ANY = new Set(["node_modules", ".git", "artifacts", "sandbox"]);
const FIXED_NAMES = new Set(["meta.json", "bubble.json", "status.json", "config.toml", "mcp.json", "behavior.json", "spans.jsonl", "viewer.json", "input-history.json", "archived.json"]);
const LIVE_RUN = new Set(["starting", "running", "reported"]);
const LIVE_DAEMON = new Set(["idle", "turn"]);
const PidRecord = z.object({ pid: z.number().int().nullable(), state: z.string() });

function parseOptions(args: string[]): Result<Options> {
  let home = homedir(), homeGiven = false, dryRun = false, list = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--list") list = true;
    else if (arg === "--home") {
      const value = args[index + 1];
      if (value === undefined) return fail("--home needs a folder");
      home = value;
      homeGiven = true;
      index++;
    } else return fail(`unknown argument: ${arg ?? ""}`);
  }
  return ok({ home, homeGiven, dryRun, list });
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pattern = (prefixes: string[]): RegExp => new RegExp(`(?:${prefixes.map(escape).join("|")})(?=[/"'\\s\\\\]|$)`, "g");
const occurrences = (text: string, prefixes: string[]): number => text.match(pattern(prefixes))?.length ?? 0;
const replaced = (text: string, prefixes: string[], to: string): string => text.replace(pattern(prefixes), to);

function walk(root: string, dir: string, out: string[]): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const top = relative(root, path).split("/").length === 1;
    if (entry.isDirectory()) {
      if (SKIPPED_ANY.has(entry.name) || (top && SKIPPED_TOP.has(entry.name)) || relative(root, path) === join(".runtime", "app")) continue;
      walk(root, path, out);
    } else if (entry.isFile()) out.push(path);
  }
  return out;
}

function alive(pid: number): boolean {
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return errorMessage(error).includes("EPERM"); }
}

function recordPid(path: string, live: Set<string>): number | null {
  if (!existsSync(path)) return null;
  const json = parseJson(readFileSync(path, "utf8"));
  if (!json.ok) return null;
  const record = PidRecord.safeParse(json.data);
  if (!record.success || record.data.pid === null || !live.has(record.data.state)) return null;
  return alive(record.data.pid) ? record.data.pid : null;
}

function busyAgents(from: string, prefixes: string[], defaultHome: boolean): string[] {
  const busy: string[] = [];
  const conversations = join(from, "conversations");
  const ids = existsSync(conversations) ? readdirSync(conversations) : [];
  for (const id of ids) {
    const daemon = recordPid(join(conversations, id, "daemon", "status.json"), LIVE_DAEMON);
    if (daemon !== null) busy.push(`${id}: orchestrator daemon (pid ${String(daemon)})`);
    const runs = join(conversations, id, "runs");
    for (const name of existsSync(runs) ? readdirSync(runs).filter(file => file.endsWith(".json")) : []) {
      const pid = recordPid(join(runs, name), LIVE_RUN);
      if (pid !== null) busy.push(`${id}: ${basename(name, ".json")} (pid ${String(pid)})`);
    }
  }
  const ps = Bun.spawnSync(["ps", "-axo", "pid=,command="]);
  for (const line of ps.stdout.toString().split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    const pid = Number(match[1]), command = match[2] ?? "";
    if (pid === process.pid || command.includes("migrate-home")) continue;
    const program = basename(command.split(" ")[0] ?? "");
    if (prefixes.some(prefix => command.includes(`${prefix}/`)) || (defaultHome && program === "orca2")) busy.push(`pid ${String(pid)}: ${command.slice(0, 120)}`);
  }
  return busy;
}

function sqliteRewrites(path: string, prefixes: string[], display: string): ColumnRewrite[] {
  const db = new Database(path, { readonly: true });
  const slashed = prefixes.map(prefix => `${prefix}/`);
  try {
    const tables = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all();
    const rows = z.array(z.object({ name: z.string(), sql: z.string().nullable() })).parse(tables);
    const virtual = rows.filter(row => row.sql?.startsWith("CREATE VIRTUAL TABLE") === true).map(row => row.name);
    const out: ColumnRewrite[] = [];
    for (const table of rows.filter(row => !row.name.startsWith("sqlite_") && !virtual.some(name => row.name.startsWith(`${name}_`)))) {
      const columns = z.array(z.object({ name: z.string() })).parse(db.query(`SELECT name FROM pragma_table_info(?)`).all(table.name));
      for (const column of columns) {
        const where = slashed.map(() => `instr("${column.name}", ?) > 0`).join(" OR ");
        const found = z.object({ n: z.number() }).parse(db.query(`SELECT count(*) AS n FROM "${table.name}" WHERE typeof("${column.name}") = 'text' AND (${where})`).get(...slashed));
        if (found.n > 0) out.push({ database: display, table: table.name, column: column.name, rows: found.n });
      }
    }
    return out;
  } finally { db.close(); }
}

function applySqlite(path: string, rewrites: ColumnRewrite[], prefixes: string[], to: string): void {
  const db = new Database(path);
  try {
    db.transaction(() => {
      for (const rewrite of rewrites) for (const prefix of prefixes) {
        db.run(`UPDATE "${rewrite.table}" SET "${rewrite.column}" = replace("${rewrite.column}", ?, ?) WHERE typeof("${rewrite.column}") = 'text' AND instr("${rewrite.column}", ?) > 0`, [`${prefix}/`, `${to}/`, `${prefix}/`]);
      }
    })();
  } finally { db.close(); }
}

function linkedWorktrees(root: string): string[] {
  const base = join(root, "worktrees");
  if (!existsSync(base)) return [];
  return readdirSync(base).flatMap(conversation => {
    const dir = join(base, conversation);
    if (!lstatSync(dir).isDirectory()) return [];
    return readdirSync(dir).map(slug => join(dir, slug)).filter(path => existsSync(join(path, ".git")) && lstatSync(join(path, ".git")).isFile());
  });
}

function plan(options: Options): Result<Plan> {
  const from = join(options.home, ".orca2"), to = join(options.home, ".orca");
  if (existsSync(to)) return fail(`${to} already exists; nothing was changed`);
  if (!existsSync(from)) return fail(`${from} does not exist; nothing to migrate`);
  const stat = lstatSync(from);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return fail(`${from} is not a plain folder; move it by hand`);
  const prefixes = [...new Set([from, realpathSync(from)])].sort((a, b) => b.length - a.length);
  const files: FileRewrite[] = [], columns: ColumnRewrite[] = [];
  for (const path of walk(from, from, [])) {
    const extension = extname(path);
    if (RECORD_EXTENSIONS.has(extension)) {
      const count = occurrences(readFileSync(path, "utf8"), prefixes);
      if (count > 0) files.push({ path: relative(from, path), count });
    } else if (SQLITE_EXTENSIONS.has(extension)) columns.push(...sqliteRewrites(path, prefixes, relative(from, path)));
  }
  const worktrees = linkedWorktrees(from).map(path => relative(from, path));
  return ok({ from, to, prefixes, files, columns, worktrees, busy: busyAgents(from, prefixes, !options.homeGiven) });
}

function kind(path: string): string {
  const parts = path.split("/").map(part => /^([a-z]+-)?[0-9a-f]{8,}$/.test(part) ? "*" : part);
  const name = parts.at(-1) ?? "";
  if (!FIXED_NAMES.has(name)) parts[parts.length - 1] = `*${extname(name)}`;
  return parts.join("/");
}

function describe(p: Plan, options: Options): string[] {
  const verb = options.dryRun ? "would " : "";
  const lines = [`${verb}rename ${p.from} → ${p.to}`];
  const kinds = new Map<string, { files: number; paths: number }>();
  for (const file of p.files) {
    const entry = kinds.get(kind(file.path)) ?? { files: 0, paths: 0 };
    kinds.set(kind(file.path), { files: entry.files + 1, paths: entry.paths + file.count });
  }
  const total = p.files.reduce((sum, file) => sum + file.count, 0);
  lines.push(`${verb}rewrite ${String(total)} stored paths in ${String(p.files.length)} JSON/JSONL/TOML files:`);
  for (const [name, entry] of [...kinds].sort((a, b) => a[0].localeCompare(b[0]))) lines.push(`  ${name}  ${String(entry.files)} files, ${String(entry.paths)} paths`);
  if (options.list) for (const file of p.files) lines.push(`    ${file.path}  ${String(file.count)}`);
  lines.push(`${verb}rewrite SQLite text columns (${String(p.columns.length)}):`);
  for (const column of p.columns) lines.push(`  ${column.database} ${column.table}.${column.column}  ${String(column.rows)} rows`);
  lines.push(`${verb}run git worktree repair in ${String(p.worktrees.length)} worktrees under ${join(p.to, "worktrees")}`);
  if (options.list) for (const path of p.worktrees) lines.push(`    ${path}`);
  lines.push(`not rewritten (kept as written): worktrees/ contents, .runtime/app, plugins/, plugin-drafts/, skills/, artifacts/, data/sandbox/, logs, tool outputs, bubble memory and notebook text`);
  return lines;
}

function apply(p: Plan): Result<string[]> {
  renameSync(p.from, p.to);
  for (const file of p.files) {
    const path = join(p.to, file.path);
    writeFileSync(path, replaced(readFileSync(path, "utf8"), p.prefixes, p.to));
  }
  for (const database of new Set(p.columns.map(column => column.database))) {
    applySqlite(join(p.to, database), p.columns.filter(column => column.database === database), p.prefixes, p.to);
  }
  const failures: string[] = [];
  for (const path of p.worktrees) {
    const repaired = Bun.spawnSync(["git", "-C", join(p.to, path), "worktree", "repair"]);
    if (repaired.exitCode !== 0) failures.push(`${path}: ${repaired.stderr.toString().trim()}`);
  }
  return failures.length === 0 ? ok([]) : fail(`git worktree repair failed for:\n${failures.map(line => `  ${line}`).join("\n")}`);
}

const NEXT = [
  "next: build and install the orca binary from the moved checkout:",
  "  cd ~/.orca/.runtime/app && git pull --ff-only origin main && bun install --frozen-lockfile && bun run install:local",
  "then, once orca works, remove ~/.local/bin/orca2 and ~/.local/bin/.orca2-install.json by hand",
];

function main(): number {
  const options = parseOptions(process.argv.slice(2));
  if (!options.ok) { process.stderr.write(`${options.error}\n${USAGE}`); return 2; }
  const planned = plan(options.data);
  if (!planned.ok) { process.stderr.write(`migrate-home: ${planned.error}\n`); return 1; }
  const p = planned.data;
  process.stdout.write(`orca migrate-home${options.data.dryRun ? " (dry run, nothing changed)" : ""}\n${describe(p, options.data).join("\n")}\n`);
  if (p.busy.length > 0) {
    process.stderr.write(`${options.data.dryRun ? "would refuse" : "refusing"}: orca2 is still running; stop these first:\n${p.busy.map(line => `  ${line}`).join("\n")}\n`);
    return 1;
  }
  if (options.data.dryRun) return 0;
  const applied = apply(p);
  if (!applied.ok) { process.stderr.write(`migrate-home: ${applied.error}\n`); return 1; }
  process.stdout.write(`migrated ${p.from} → ${p.to}\n${NEXT.join("\n")}\n`);
  return 0;
}

if (import.meta.main) {
  try { process.exitCode = main(); } catch (error) { process.stderr.write(`migrate-home: ${errorMessage(error)}\n`); process.exitCode = 1; }
}
