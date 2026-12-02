import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fail, ok, type Result } from "../../config/result";
import { runAntigravity } from "./antigravity";

let dir: string;
const refusal = (result: Result<null>): string => result.ok ? "" : result.error;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "orca-gemini-login-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

test("sign-in and chat hand the terminal to the installed Antigravity CLI", async () => {
  const binary = join(dir, "agy");
  await writeFile(binary, "", { mode: 0o700 });
  const calls: string[][] = [];
  const handOver = async (argv: string[]) => { calls.push(argv); return ok(0); };
  expect(await runAntigravity("login", handOver, dir, null)).toEqual({ ok: true, data: null });
  expect(await runAntigravity("chat", handOver, dir, null)).toEqual({ ok: true, data: null });
  expect(calls).toEqual([[binary, "acp", "--login"], [binary]]);
});

test("a missing executable gives installation instructions before taking over the terminal", async () => {
  const calls: string[][] = [];
  const handOver = async (argv: string[]) => { calls.push(argv); return ok(0); };
  for (const path of ["", dir]) {
    expect(refusal(await runAntigravity("login", handOver, path, null))).toContain("https://antigravity.google/");
  }
  expect(calls).toEqual([]);
});

test("sign-in surfaces cancellation, CLI failure and a terminal that cannot start the CLI", async () => {
  await writeFile(join(dir, "agy"), "", { mode: 0o700 });
  expect(refusal(await runAntigravity("login", async () => ok(130), dir, null))).toContain("cancelled");
  expect(refusal(await runAntigravity("chat", async () => ok(1), dir, null))).toContain("code 1");
  expect(refusal(await runAntigravity("login", async () => { throw new Error("terminal unavailable"); }, dir, null))).toContain("terminal unavailable");
  expect(refusal(await runAntigravity("chat", async () => fail("no interactive terminal"), dir, null))).toBe("Could not start Gemini chat: no interactive terminal");
});
