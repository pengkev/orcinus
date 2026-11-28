import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

const SCRIPT = join(import.meta.dir, "migrate-home.ts");
const homes: string[] = [];
afterAll(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

type Fixture = { home: string; old: string; next: string; realOld: string; repo: string; worktree: string };

function env(home: string): Record<string, string> {
  return { ...process.env, HOME: home, ORCA_HOME: join(home, ".orca"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
}

function git(home: string, cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: env(home) });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

async function deadPid(): Promise<number> {
  const child = Bun.spawn(["true"]);
  await child.exited;
  return child.pid;
}

async function fixture(runPid: number | null): Promise<Fixture> {
  const home = mkdtempSync(join(tmpdir(), "orca-migrate-"));
  homes.push(home);
  const old = join(home, ".orca2"), realOld = join(realpathSync(home), ".orca2"), repo = join(home, "repo");
  const worktree = join(old, "worktrees", "c-1", "feat");
  mkdirSync(repo, { recursive: true });
  git(home, repo, "init", "-q", "-b", "main");
  write(join(repo, "a.txt"), "a\n");
  git(home, repo, "add", ".");
  git(home, repo, "commit", "-qm", "init");
  mkdirSync(dirname(worktree), { recursive: true });
  git(home, repo, "worktree", "add", "-q", "-b", "feat", worktree);
  const conversation = join(old, "conversations", "c-1");
  write(join(conversation, "meta.json"), JSON.stringify({ id: "c-1", directory: worktree, other: "/elsewhere/.orca2/plugins" }, null, 2));
  write(join(conversation, "runs", "worker-feat.json"), JSON.stringify({ agent: "worker-feat", state: "running", pid: runPid ?? await deadPid(), log: `${realOld}/conversations/c-1/logs/worker-feat.log` }, null, 2));
  write(join(conversation, "daemon", "status.json"), JSON.stringify({ pid: await deadPid(), state: "idle" }));
  write(join(conversation, "transcript", "orchestrator.jsonl"), [`{"text":"cd ${worktree} && ls"}`, `{"text":"see ${old}/conversations/c-1/logs"}`].join("\n") + "\n");
  write(join(old, "config.toml"), `notes = "${old}/skills"\n`);
  write(join(old, "plugins", "kept", "README.md"), `${old}/plugins/kept\n`);
  const db = new Database(join(old, "archive.sqlite"));
  db.run("CREATE TABLE messages (uuid TEXT PRIMARY KEY, conversation TEXT NOT NULL, agent TEXT NOT NULL, ts TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL)");
  db.run("CREATE VIRTUAL TABLE message_search USING fts5(text, uuid UNINDEXED, tokenize='unicode61')");
  const text = `zebra lives in ${worktree}/a.txt`;
  db.run("INSERT INTO messages VALUES ('u1', 'c-1', 'orchestrator', '2026-01-01', 'user', ?)", [text]);
  db.run("INSERT INTO message_search (text, uuid) VALUES (?, 'u1')", [text]);
  db.close();
  return { home, old, next: join(home, ".orca"), realOld, repo, worktree };
}

function migrate(f: Fixture, ...args: string[]): { code: number; out: string; err: string } {
  const result = Bun.spawnSync([process.execPath, SCRIPT, "--home", f.home, ...args], { env: env(f.home) });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]);
}

describe("bun run migrate-home", () => {
  test("moves ~/.orca2 to ~/.orca, rewrites the stored paths and repairs the worktrees, once", async () => {
    const f = await fixture(null);
    const dry = migrate(f, "--dry-run");
    expect(dry.err).toBe("");
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("would rewrite 5 stored paths in 4 JSON/JSONL/TOML files");
    expect(existsSync(f.old)).toBe(true);
    expect(existsSync(f.next)).toBe(false);

    const run = migrate(f);
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(existsSync(f.old)).toBe(false);

    const records = files(f.next).filter(path => /\.(json|jsonl|toml)$/.test(path));
    expect(records.filter(path => [f.old, f.realOld].some(prefix => readFileSync(path, "utf8").includes(`${prefix}/`)))).toEqual([]);
    expect(readFileSync(join(f.next, "plugins", "kept", "README.md"), "utf8")).toContain(`${f.old}/`);
    const meta = z.object({ directory: z.string(), other: z.string() }).parse(JSON.parse(readFileSync(join(f.next, "conversations", "c-1", "meta.json"), "utf8")));
    const moved = join(f.next, "worktrees", "c-1", "feat");
    expect(meta).toEqual({ directory: moved, other: "/elsewhere/.orca2/plugins" });
    expect(readFileSync(join(f.next, "conversations", "c-1", "runs", "worker-feat.json"), "utf8")).toContain(`${f.next}/conversations/c-1/logs/worker-feat.log`);

    const db = new Database(join(f.next, "archive.sqlite"), { readonly: true });
    const rows = z.array(z.object({ uuid: z.string(), text: z.string() }));
    const expected = [{ uuid: "u1", text: `zebra lives in ${moved}/a.txt` }];
    expect(rows.parse(db.query("SELECT uuid, text FROM messages").all())).toEqual(expected);
    expect(rows.parse(db.query("SELECT uuid, text FROM message_search WHERE message_search MATCH 'zebra'").all())).toEqual(expected);
    db.close();

    expect(git(f.home, f.repo, "worktree", "list", "--porcelain")).toContain(`worktree ${realpathSync(moved)}\n`);
    expect(git(f.home, moved, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat");
    write(join(moved, "b.txt"), "b\n");
    git(f.home, moved, "add", "b.txt");
    git(f.home, moved, "commit", "-qm", "from the new path");
    expect(git(f.home, f.repo, "log", "-1", "--format=%s", "feat")).toBe("from the new path");

    const again = migrate(f);
    expect(again.code).toBe(1);
    expect(again.err).toContain("already exists");
  });

  test("refuses while an agent recorded in the old home is alive", async () => {
    const f = await fixture(process.pid);
    const run = migrate(f);
    expect(run.code).toBe(1);
    expect(run.err).toContain(`worker-feat (pid ${String(process.pid)})`);
    expect(existsSync(f.old)).toBe(true);
    expect(existsSync(f.next)).toBe(false);
  });
});
