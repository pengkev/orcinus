import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Result } from "../config/result";
import { antigravityModels } from "./antigravity-models";

const refusal = (result: Result<unknown>): string => result.ok ? "" : result.error;
let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "orca-agy-models-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
const fake = async (body: string) => writeFile(join(dir, "agy"), "#!/bin/sh\n" + body, { mode: 0o700 });

test("loads Google's model IDs and display labels in account order without interactive input", async () => {
  await fake(`[ "$#" = 1 ] && [ "$1" = models ] || exit 2
if read -r reply; then exit 3; fi
echo 'Fetching available models...'
printf 'future-gemini-high\\tGemini (High)\\r\\nother-model\\tAnother Model\\nfuture-gemini-high\\tGemini (High)\\n'`);
  expect(await antigravityModels(null, dir)).toEqual({ ok: true, data: [
    { id: "future-gemini-high", label: "Gemini (High)" }, { id: "other-model", label: "Another Model" },
  ] });
});

test("an unavailable, failed, empty or unreadable catalog returns an actionable error", async () => {
  expect(refusal(await antigravityModels(null, dir))).toContain("on PATH");
  await fake("echo private-diagnostic >&2; exit 3");
  expect(refusal(await antigravityModels(null, dir))).toContain("agy models");
  await fake("echo 'Fetching available models...'");
  expect(refusal(await antigravityModels(null, dir))).toContain("no models");
  await fake("printf 'valid\\tInjected\\033[2Jlabel\\n'");
  expect(refusal(await antigravityModels(null, dir))).toContain("unreadable");
});

test("model discovery can be cancelled and bounds command output", async () => {
  await fake("exec /bin/sleep 60");
  expect(refusal(await antigravityModels(AbortSignal.abort(), dir))).toContain("cancelled");
  expect(refusal(await antigravityModels(AbortSignal.timeout(50), dir))).toContain("cancelled");
  await fake("exec /usr/bin/yes model");
  expect(refusal(await antigravityModels(null, dir))).toContain("output limit");
});
