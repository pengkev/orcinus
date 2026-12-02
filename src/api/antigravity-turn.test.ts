import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAntigravityTurn } from "./antigravity-turn";

let dir: string;
let deltas: string[];
const id = "055a398f-db14-4c5f-abbb-1bf03f8120a7";
beforeEach(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), "orca-agy-turn-"))); deltas = []; });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function turn() {
  return { prompt: '/a "quoted" prompt\n--continue', cwd: dir, model: "gemini-fixture", conversationId: null, signal: new AbortController().signal, onText: (delta: string) => { deltas.push(delta); } };
}

function fake(body: string) {
  return writeFile(join(dir, "agy"), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
}

function response(text: string, status = "SUCCESS") {
  return JSON.stringify({ event: "result", result: { conversation_id: id, status, response: text } });
}

function step(type: string, delta: string) {
  return JSON.stringify({ event: "step_update", step_update: { step_type: type, text_delta: delta } });
}

async function failureMessage(error: string, response = "", status = "ERROR") {
  const result = { conversation_id: "", status, response, error };
  const event = JSON.stringify({ event: "result", result });
  await fake(`cat >/dev/null
cat <<'EVENTS'
${event}
EVENTS
exit 1`);
  const reply = await runAntigravityTurn(turn(), dir);
  if (reply.ok) throw new Error("expected a failed turn");
  expect(deltas).toEqual([]);
  return reply.error;
}

test("a Google verification challenge is distinct from a rejected login and an unavailable model", async () => {
  const verification = await failureMessage("Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.");
  expect(verification).toMatch(/verif/i);
  expect(verification).toContain("/antigravity");
  expect(verification).not.toContain("/login gemini");
  const auth = await failureMessage("UNAUTHENTICATED: Invalid authentication credentials.");
  expect(auth).toContain("/login gemini");
  const model = await failureMessage("invalid model selection: private-model-name\nAvailable models: private-model-list");
  expect(model).toContain("/model");
  expect(model).not.toContain("private-model");
});

test("failure messages omit private provider data and never diagnose verification from the response", async () => {
  const url = "https://example.invalid/verify?ticket=private-ticket";
  const diagnostic = "Unexpected upstream error: private-error-text " + url;
  const generic = await failureMessage(diagnostic);
  const response = "Verify your account to continue. " + turn().prompt;
  expect(await failureMessage(diagnostic, response)).toBe(generic);
  for (const text of [generic, await failureMessage(diagnostic, response, "private-status")]) {
    expect(text).not.toContain("private-");
    expect(text).not.toContain("https:");
    expect(text).not.toContain(turn().prompt);
  }
  expect(await failureMessage("Verify your account to continue. " + url)).not.toContain("private-ticket");
});

test("streams only assistant text and resumes by exact conversation and model with a single stdin message", async () => {
  const args = turn();
  await fake(`pwd > working-dir
printf '%s\\n' "$@" > args
cat > input
cat <<'EVENTS'
{"event":"init","conversation_id":"${id}"}
${step("tool", "tool secret")}
${step("agent_response", "a")}
${step("agent_response", "β")}
${response("aβcd")}
EVENTS`);
  const result = await runAntigravityTurn({ ...args, conversationId: id }, dir);
  expect(result).toEqual({ ok: true, data: { conversationId: id, text: "aβcd" } });
  expect(deltas).toEqual(["a", "β", "cd"]);
  expect(await Bun.file(join(dir, "working-dir")).text()).toBe(dir + "\n");
  expect(await Bun.file(join(dir, "input")).text()).toBe(JSON.stringify({ event: "user", message: { content: args.prompt } }) + "\n");
  expect((await Bun.file(join(dir, "args")).text()).trim().split("\n")).toEqual([
    "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--model", "gemini-fixture", "--conversation", id,
  ]);
});

test("a fresh turn uses the native default and delivers the final answer when there are no deltas", async () => {
  await fake(`cat >/dev/null
printf '%s\\n' "$@" > args
printf '%s' '${response("answer")}'`);
  expect(await runAntigravityTurn({ ...turn(), model: null }, dir)).toEqual({ ok: true, data: { conversationId: id, text: "answer" } });
  expect(deltas).toEqual(["answer"]);
  const args = await Bun.file(join(dir, "args")).text();
  expect(args).not.toContain("--model");
  expect(args).not.toContain("--continue");
  expect(args).not.toContain("--conversation");
});

test("requires a successful matching receipt and exit, without exposing private diagnostics", async () => {
  for (const [output, code] of [
    [response("provider-secret", "WAITING"), 0], [response("provider-secret", "ERROR"), 1],
    [response("provider-secret"), 2], [response(""), 0], [response("  "), 0], ["{}", 0], ["provider-secret", 0], ["", 0],
    [response("provider-secret") + "\n" + response("duplicate"), 0],
  ]) {
    await fake(`cat >/dev/null
echo provider-secret >&2
cat <<'EVENTS'
${output}
EVENTS
exit ${code}`);
    const r = await runAntigravityTurn(turn(), dir);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).not.toContain("provider-secret");
    expect(deltas).toEqual([]);
  }
  await fake(`cat >/dev/null; echo '${response("wrong conversation")}'`);
  expect((await runAntigravityTurn({ ...turn(), conversationId: "other" }, dir)).ok).toBe(false);
});

test("cancels a stalled process and rejects already cancelled turns", async () => {
  await fake(`cat >/dev/null
echo '${step("agent_response", "started")}'
sleep 60`);
  const controller = new AbortController();
  const input = { ...turn(), signal: controller.signal, onText: () => { controller.abort(); } };
  for (let i = 0; i < 2; i++) {
    expect(await runAntigravityTurn(input, dir)).toEqual({ ok: false, error: "Gemini turn was cancelled." });
  }
});

test("caps output even when it contains no runnable event", async () => {
  await fake("cat >/dev/null; head -c 18000000 /dev/zero");
  const result = await runAntigravityTurn(turn(), dir);
  expect(result.ok ? null : result.error).toContain("maximum output");
});

test("does not wait indefinitely for a process after the final response or a closed output stream", async () => {
  const work = [response("answer"), ""].map(async (output, index) => {
    const nested = await mkdtemp(join(dir, `cli-${String(index)}-`));
    await writeFile(join(nested, "agy"), `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${output}'\nexec 1>&-\nsleep 60\n`, { mode: 0o700 });
    const result = await runAntigravityTurn(turn(), nested);
    return result.ok ? null : result.error;
  });
  const failure = "Antigravity finished its output but did not exit.";
  expect(await Promise.all(work)).toEqual([failure, failure]);
}, 8000);

test("rejects a different conversation before its text reaches the chat", async () => {
  await fake(`cat >/dev/null
cat <<'EVENTS'
{"event":"init","conversation_id":"wrong"}
${step("agent_response", "from a different conversation")}
${response("secret")}
EVENTS`);
  expect((await runAntigravityTurn({ ...turn(), conversationId: id }, dir)).ok).toBe(false);
  expect(deltas).toEqual([]);
});
